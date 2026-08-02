/**
 * Aviso al cliente cuando su pago se confirma.
 *
 * Antes, al confirmarse un cobro solo se enteraba el dueño y quien pagó se
 * quedaba sin saber si su dinero llegó. Esto vive en paymentConfirm, que es
 * común a Stripe y a Clip, así que la mejora aplica a los dos proveedores.
 */
import { it, expect, vi, beforeEach } from "vitest";

const messageOwnerMock = vi.fn();
vi.mock("../../src/tools/handoffHuman", () => ({
  messageOwner: (...a: unknown[]) => messageOwnerMock(...a),
}));

const sendOutboundMock = vi.fn();
vi.mock("../../src/followup/send", () => ({
  sendOutbound: (...a: unknown[]) => sendOutboundMock(...a),
}));

import { createTestMiniflare } from "../helpers/miniflareSetup";
import { Db } from "../../src/db/client";
import { confirmPaymentIntent } from "../../src/integrations/paymentConfirm";
import type { Env } from "../../src/env";

let env: Env;
let db: Db;

const HORA = 60 * 60 * 1000;

async function seed(opts: { lastMessageHaceMs: number; provider?: string; status?: string }) {
  const now = Date.now();
  await db.run(
    "INSERT INTO conversations (id, channel, channel_user_id, display_name, started_at, last_message_at) VALUES ('conv-1','whatsapp','5219611234567','Ana',?,?)",
    [now - 48 * HORA, now - opts.lastMessageHaceMs],
  );
  await db.run(
    `INSERT INTO payment_intents (id, conversation_id, amount, currency, description, provider, provider_id, status, created_at)
     VALUES ('intent-1','conv-1',25000,'mxn','Corte',?,'prov-1',?,?)`,
    [opts.provider ?? "clip", opts.status ?? "pending", now],
  );
}

beforeEach(async () => {
  const mf = await createTestMiniflare();
  const d1 = (await mf.getD1Database("DB")) as any;
  env = {
    DB: d1,
    BUSINESS_NAME: "Horizontes IA",
    DASHBOARD_BASE_URL: "https://panel.test",
    BOT_LANGUAGE: "es-419",
  } as unknown as Env;
  db = new Db(d1);
  messageOwnerMock.mockReset().mockResolvedValue(undefined);
  sendOutboundMock.mockReset().mockResolvedValue(undefined);
});

it("al confirmar, le avisa al dueño Y al cliente", async () => {
  await seed({ lastMessageHaceMs: 5 * 60 * 1000 }); // escribió hace 5 min
  const out = await confirmPaymentIntent(env, "https://bot.test/webhooks/clip", "intent-1");

  expect(out).toBe("paid");
  expect(messageOwnerMock).toHaveBeenCalledTimes(1);
  expect(sendOutboundMock).toHaveBeenCalledTimes(1);

  const enviado = sendOutboundMock.mock.calls[0][1];
  expect(enviado.conversationId).toBe("conv-1");
  expect(enviado.channel).toBe("whatsapp");
  expect(enviado.channelUserId).toBe("5219611234567");
  expect(enviado.text).toContain("250.00");
  expect(enviado.text).toContain("MXN");
});

it("NO le escribe al cliente fuera de la ventana de 24 h (WhatsApp lo rechazaría)", async () => {
  await seed({ lastMessageHaceMs: 30 * HORA });
  const out = await confirmPaymentIntent(env, "https://bot.test/webhooks/clip", "intent-1");

  expect(out).toBe("paid");
  expect(messageOwnerMock).toHaveBeenCalledTimes(1); // al dueño sí, siempre
  expect(sendOutboundMock).not.toHaveBeenCalled();
});

it("no le manda el aviso dos veces cuando fue el cliente quien preguntó", async () => {
  // Caso real: el cliente vuelve al día siguiente y escribe "ya pagué". Su
  // mensaje reabre la ventana, pero el bot ya le va a contestar en ese turno:
  // el aviso automático sobraría.
  await seed({ lastMessageHaceMs: 1000 });
  const out = await confirmPaymentIntent(env, "https://panel.test", "intent-1", false);

  expect(out).toBe("paid");
  expect(messageOwnerMock).toHaveBeenCalledTimes(1);
  expect(sendOutboundMock).not.toHaveBeenCalled();
});

it("si el aviso al cliente falla, el cobro queda confirmado igual", async () => {
  await seed({ lastMessageHaceMs: 1000 });
  sendOutboundMock.mockRejectedValue(new Error("canal caido"));

  const out = await confirmPaymentIntent(env, "https://bot.test/webhooks/clip", "intent-1");
  expect(out).toBe("paid");

  const row = await db.first<{ status: string }>(
    "SELECT status FROM payment_intents WHERE id = 'intent-1'",
    [],
  );
  expect(row?.status).toBe("paid"); // el dinero ya entró: nunca se pierde el registro
});

it("es idempotente: si ya estaba pagado no reavisa a nadie", async () => {
  await seed({ lastMessageHaceMs: 1000, status: "paid" });
  const out = await confirmPaymentIntent(env, "https://bot.test/webhooks/clip", "intent-1");

  expect(out).toBe("already_paid");
  expect(messageOwnerMock).not.toHaveBeenCalled();
  expect(sendOutboundMock).not.toHaveBeenCalled();
});
