/**
 * Selección de proveedor de cobro (Stripe / Clip) en la tool sendPaymentLink.
 *
 * La regla que protege a quien ya venía cobrando: si solo hay Stripe, nada
 * cambia. Clip entra cuando es el único conectado, o cuando el dueño lo elige
 * a propósito con el setting payments_provider.
 */
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { createTestMiniflare } from "../helpers/miniflareSetup";
import { Db } from "../../src/db/client";
import { SettingsRepo, SETTING_KEYS } from "../../src/db/settings";
import { sendPaymentLinkTool, resolveProvider, paymentsConfigured } from "../../src/tools/cobros";
import type { Env } from "../../src/env";

const STRIPE = { STRIPE_SECRET_KEY: "sk_test" } as unknown as Env;
const CLIP = { CLIP_API_KEY: "api", CLIP_SECRET_KEY: "secret" } as unknown as Env;
const AMBOS = { ...STRIPE, ...CLIP } as Env;

let db: Db;
let d1: any;

beforeEach(async () => {
  const mf = await createTestMiniflare();
  d1 = (await mf.getD1Database("DB")) as any;
  db = new Db(d1);
  await db.run(
    "INSERT INTO conversations (id, channel, channel_user_id, started_at, last_message_at) VALUES ('conv-1','whatsapp','u1',?,?)",
    [Date.now(), Date.now()],
  );
});
afterEach(() => vi.restoreAllMocks());

it("paymentsConfigured: basta con UN proveedor", () => {
  expect(paymentsConfigured({} as Env)).toBe(false);
  expect(paymentsConfigured(STRIPE)).toBe(true);
  expect(paymentsConfigured(CLIP)).toBe(true);
});

it("resolveProvider: usa el único que esté conectado", () => {
  expect(resolveProvider(STRIPE)).toBe("stripe");
  expect(resolveProvider(CLIP)).toBe("clip");
  expect(resolveProvider({} as Env)).toBe(null);
});

it("resolveProvider: con ambos conectados y sin preferencia, gana Stripe (no le cambia el proveedor a quien ya cobraba)", () => {
  expect(resolveProvider(AMBOS)).toBe("stripe");
});

it("resolveProvider: la preferencia del dueño manda", () => {
  expect(resolveProvider(AMBOS, "clip")).toBe("clip");
  expect(resolveProvider(AMBOS, "stripe")).toBe("stripe");
});

it("resolveProvider: ignora una preferencia que no está conectada", () => {
  expect(resolveProvider(STRIPE, "clip")).toBe("stripe");
});

it("cobra con Clip y lo guarda como provider cuando es el único conectado", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(
        JSON.stringify({ payment_request_id: "clip-req-1", payment_request_url: "https://pay.clip.mx/x" }),
        { status: 200 },
      ),
    ),
  );
  const env = { ...CLIP, DB: d1, DASHBOARD_BASE_URL: "https://bot.test" } as unknown as Env;
  const tool = sendPaymentLinkTool(env, () => "conv-1") as any;
  const out = await tool.execute({ amount: 250, currency: "MXN", description: "Corte" });

  expect(out.url).toBe("https://pay.clip.mx/x");
  const row = await db.first<{ provider: string; provider_id: string; amount: number; status: string }>(
    "SELECT provider, provider_id, amount, status FROM payment_intents WHERE conversation_id = 'conv-1'",
    [],
  );
  expect(row?.provider).toBe("clip"); // ya no el literal 'stripe'
  expect(row?.provider_id).toBe("clip-req-1");
  expect(row?.amount).toBe(25000); // la tabla sigue guardando centavos
  expect(row?.status).toBe("pending");
});

it("respeta el setting payments_provider = clip con ambos conectados", async () => {
  await new SettingsRepo(db).set(SETTING_KEYS.paymentsProvider, "clip");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      new Response(
        JSON.stringify({ payment_request_id: "clip-req-2", payment_request_url: "https://pay.clip.mx/y" }),
        { status: 200 },
      ),
    ),
  );
  const env = { ...AMBOS, DB: d1, DASHBOARD_BASE_URL: "https://bot.test" } as unknown as Env;
  const tool = sendPaymentLinkTool(env, () => "conv-1") as any;
  await tool.execute({ amount: 100, currency: "MXN", description: "Anticipo" });

  const row = await db.first<{ provider: string }>(
    "SELECT provider FROM payment_intents WHERE conversation_id = 'conv-1'",
    [],
  );
  expect(row?.provider).toBe("clip");
});

it("sin ningún proveedor conectado avisa 'no conectado'", async () => {
  const tool = sendPaymentLinkTool({ DB: d1 } as Env, () => "conv-1") as any;
  const out = await tool.execute({ amount: 10, currency: "mxn", description: "x" });
  expect(out).toEqual({ error: "payments_not_connected" });
});
