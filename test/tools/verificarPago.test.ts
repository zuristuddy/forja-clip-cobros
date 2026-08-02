/**
 * Tool "ya pagué" — verificación bajo demanda.
 *
 * Cuando el cliente avisa que ya pagó, el bot no tenía forma de saberlo: solo
 * podía prometer que alguien revisaría. Ahora consulta al proveedor en ese
 * momento y responde con certeza. Funciona igual con Stripe y con Clip.
 */
import { it, expect, vi, beforeEach, afterEach } from "vitest";

const sendOutboundMock = vi.fn();
vi.mock("../../src/followup/send", () => ({
  sendOutbound: (...a: unknown[]) => sendOutboundMock(...a),
}));
const messageOwnerMock = vi.fn();
vi.mock("../../src/tools/handoffHuman", () => ({
  messageOwner: (...a: unknown[]) => messageOwnerMock(...a),
}));

import { createTestMiniflare } from "../helpers/miniflareSetup";
import { Db } from "../../src/db/client";
import { verificarPagoTool } from "../../src/tools/cobros";
import type { Env } from "../../src/env";

const CLIP = { CLIP_API_KEY: "api", CLIP_SECRET_KEY: "secret" };
let db: Db;
let d1: any;

function env(extra: Record<string, unknown> = {}): Env {
  return { ...CLIP, DB: d1, DASHBOARD_BASE_URL: "https://panel.test", BOT_LANGUAGE: "es-419", ...extra } as unknown as Env;
}

function tool(e: Env = env()) {
  return verificarPagoTool(e, () => "conv-1") as any;
}

/** Respuesta del GET de estado de Clip. */
function stubClip(status: string) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ status }), { status: 200 })));
}

async function seedCobro(status = "pending", provider = "clip") {
  await db.run(
    `INSERT INTO payment_intents (id, conversation_id, amount, currency, description, provider, provider_id, status, created_at)
     VALUES ('intent-1','conv-1',25000,'mxn','Corte',?,'prov-1',?,?)`,
    [provider, status, Date.now()],
  );
}

beforeEach(async () => {
  const mf = await createTestMiniflare();
  d1 = (await mf.getD1Database("DB")) as any;
  db = new Db(d1);
  await db.run(
    "INSERT INTO conversations (id, channel, channel_user_id, started_at, last_message_at) VALUES ('conv-1','whatsapp','u1',?,?)",
    [Date.now(), Date.now()],
  );
  sendOutboundMock.mockReset().mockResolvedValue(undefined);
  messageOwnerMock.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

it("dice 'pagado' y confirma cuando el proveedor ya lo tiene", async () => {
  await seedCobro();
  stubClip("CHECKOUT_COMPLETED");

  const out = await tool().execute({});
  expect(out.estado).toBe("pagado");
  expect(out.monto).toBe("250.00");
  expect(out.yaConfirmado).toBe(false); // lo confirmó esta llamada

  const row = await db.first<{ status: string }>(
    "SELECT status FROM payment_intents WHERE id = 'intent-1'",
    [],
  );
  expect(row?.status).toBe("paid");
  expect(messageOwnerMock).toHaveBeenCalledTimes(1); // al dueño sí le avisa
  expect(sendOutboundMock).not.toHaveBeenCalled(); // al cliente le contesta el bot
});

it("dice 'pendiente' si el proveedor aún no lo tiene", async () => {
  await seedCobro();
  stubClip("CHECKOUT_PENDING");

  const out = await tool().execute({});
  expect(out.estado).toBe("pendiente");

  const row = await db.first<{ status: string }>(
    "SELECT status FROM payment_intents WHERE id = 'intent-1'",
    [],
  );
  expect(row?.status).toBe("pending"); // no se marca nada a la ligera
  expect(messageOwnerMock).not.toHaveBeenCalled();
});

it("si ya estaba confirmado, lo dice sin volver a avisar", async () => {
  await seedCobro("paid");
  const out = await tool().execute({});
  expect(out.estado).toBe("pagado");
  expect(out.yaConfirmado).toBe(true);
  expect(messageOwnerMock).not.toHaveBeenCalled();
});

it("avisa que no pudo verificar si el proveedor no responde", async () => {
  await seedCobro();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));

  const out = await tool().execute({});
  expect(out.estado).toBe("no_verificable"); // nunca inventa que se pagó
});

it("dice que no hay cobros si nunca se le mandó uno", async () => {
  const out = await tool().execute({});
  expect(out.estado).toBe("sin_cobros");
});

it("funciona igual con Stripe", async () => {
  await seedCobro("pending", "stripe");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ payment_status: "paid" }] }), { status: 200 }),
    ),
  );

  const out = await tool(env({ STRIPE_SECRET_KEY: "sk_test" })).execute({});
  expect(out.estado).toBe("pagado");
});

it("sin proveedor conectado avisa 'no conectado'", async () => {
  const out = await tool({ DB: d1 } as Env).execute({});
  expect(out).toEqual({ error: "payments_not_connected" });
});
