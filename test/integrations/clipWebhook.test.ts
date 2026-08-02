/**
 * Tests del webhook de Clip (handleClipWebhook).
 *
 * Clip NO firma sus webhooks, así que la defensa no es una firma: es NO creerle
 * al payload y preguntarle el estado real a Clip antes de confirmar. Los casos
 * de seguridad de esta suite son el corazón de la integración — si alguno se
 * cae, cualquiera podría marcar un cobro como pagado con un simple POST.
 */
import { it, expect, vi, beforeEach } from "vitest";

const messageOwnerMock = vi.fn();
vi.mock("../../src/tools/handoffHuman", () => ({
  messageOwner: (...a: unknown[]) => messageOwnerMock(...a),
}));

import { createTestMiniflare } from "../helpers/miniflareSetup";
import { Db } from "../../src/db/client";
import { handleClipWebhook } from "../../src/integrations/clipWebhook";
import type { Env } from "../../src/env";

const CHECKOUT_ID = "1960c5eb-d9ed-4a55-8d65-a377b5";
let env: Env;
let db: Db;

/** Lo que Clip manda de verdad: un timbre, sin el estado del pago. */
function req(body: unknown = { id: CHECKOUT_ID, origin: "checkout-api", event_type: "UPDATE" }): Request {
  return new Request("https://bot.test/webhooks/clip", {
    method: "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
}

/** Simula la respuesta de GET /v2/checkout/{id}. */
function stubClipStatus(status: string) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ status }), { status: 200 })));
}

async function seedIntent(status = "pending") {
  await db.run(
    `INSERT INTO payment_intents (id, conversation_id, amount, currency, description, provider, provider_id, status, created_at)
     VALUES ('intent-1', NULL, 25000, 'mxn', 'Corte', 'clip', ?, ?, ?)`,
    [CHECKOUT_ID, status, Date.now()],
  );
}

async function statusOf(id = "intent-1") {
  return db.first<{ status: string }>("SELECT status FROM payment_intents WHERE id = ?", [id]);
}

beforeEach(async () => {
  const mf = await createTestMiniflare();
  const d1 = (await mf.getD1Database("DB")) as any;
  env = {
    DB: d1,
    BUSINESS_NAME: "Horizontes IA",
    DASHBOARD_BASE_URL: "https://panel.test",
    CLIP_API_KEY: "api-key-test",
    CLIP_SECRET_KEY: "secret-key-test",
  } as unknown as Env;
  db = new Db(d1);
  messageOwnerMock.mockReset().mockResolvedValue(undefined);
  vi.restoreAllMocks();
});

it("503 si Clip no está conectado", async () => {
  const res = await handleClipWebhook(req(), { ...env, CLIP_API_KEY: undefined } as Env);
  expect(res.status).toBe(503);
});

// ── SEGURIDAD ──────────────────────────────────────────────────────────────
// Clip no firma; la única defensa es consultar el estado real.

it("SEGURIDAD: un webhook falso NO marca el cobro como pagado", async () => {
  await seedIntent();
  // El atacante manda un payload que asegura que ya se pagó…
  stubClipStatus("CHECKOUT_PENDING"); // …pero Clip dice que no.
  const res = await handleClipWebhook(
    req({ id: CHECKOUT_ID, event_type: "UPDATE", status: "CHECKOUT_COMPLETED", paid: true }),
    env,
  );
  expect(res.status).toBe(200);
  expect((await statusOf())?.status).toBe("pending");
  expect(messageOwnerMock).not.toHaveBeenCalled();
});

it("SEGURIDAD: no confirma un pago expirado ni cancelado", async () => {
  for (const estado of ["CHECKOUT_EXPIRED", "CHECKOUT_CANCELLED", "CHECKOUT_CREATED"]) {
    await createFresh();
    stubClipStatus(estado);
    await handleClipWebhook(req(), env);
    expect((await statusOf())?.status).toBe("pending");
  }
  expect(messageOwnerMock).not.toHaveBeenCalled();
});

it("SEGURIDAD: si no podemos verificar con Clip, responde 502 y no confirma", async () => {
  await seedIntent();
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
  const res = await handleClipWebhook(req(), env);
  expect(res.status).toBe(502); // 502 = Clip reintenta el aviso
  expect((await statusOf())?.status).toBe("pending");
});

// ── Camino feliz ───────────────────────────────────────────────────────────

it("confirma y avisa al dueño cuando Clip dice CHECKOUT_COMPLETED", async () => {
  await seedIntent();
  stubClipStatus("CHECKOUT_COMPLETED");
  const res = await handleClipWebhook(req(), env);
  expect(res.status).toBe(200);
  expect((await statusOf())?.status).toBe("paid");
  expect(messageOwnerMock).toHaveBeenCalledTimes(1);
});

it("es idempotente: no reavisa si ya estaba pagado", async () => {
  await seedIntent("paid");
  stubClipStatus("CHECKOUT_COMPLETED");
  const res = await handleClipWebhook(req(), env);
  expect(res.status).toBe(200);
  expect(messageOwnerMock).not.toHaveBeenCalled();
});

it("acepta payment_request_id además de id", async () => {
  await seedIntent();
  stubClipStatus("CHECKOUT_COMPLETED");
  const res = await handleClipWebhook(req({ payment_request_id: CHECKOUT_ID }), env);
  expect(res.status).toBe(200);
  expect((await statusOf())?.status).toBe("paid");
});

it("ignora un aviso sin id", async () => {
  const res = await handleClipWebhook(req({ origin: "checkout-api" }), env);
  expect(res.status).toBe(200);
  expect(messageOwnerMock).not.toHaveBeenCalled();
});

/** Rehace la fila en pending para reusar dentro de un loop. */
async function createFresh() {
  await db.run("DELETE FROM payment_intents WHERE id = 'intent-1'", []);
  await seedIntent();
}
