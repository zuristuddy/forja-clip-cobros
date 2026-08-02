/**
 * Tests de la integración Clip (superpoder Cobros por WhatsApp, alternativa
 * mexicana a Stripe): detección de configuración, creación del link de pago
 * (fetch mockeado) y consulta de estado.
 *
 * Lo que más cuida esta suite es el contrato: Clip debe verse EXACTAMENTE igual
 * que Stripe hacia afuera (createPaymentLink → {url, providerId}), y el monto
 * debe ir en pesos, no en centavos — mandarlo en centavos cobraría 100x.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { clipConfigured, createPaymentLink, getCheckoutStatus } from "../../src/integrations/clip";
import type { Env } from "../../src/env";

const env = {
  CLIP_API_KEY: "api-key-test",
  CLIP_SECRET_KEY: "secret-key-test",
  DASHBOARD_BASE_URL: "https://bot.test",
} as unknown as Env;

afterEach(() => vi.restoreAllMocks());

describe("clipConfigured", () => {
  it("necesita las DOS llaves", () => {
    expect(clipConfigured(env)).toBe(true);
    expect(clipConfigured({ CLIP_API_KEY: "solo-una" } as Env)).toBe(false);
    expect(clipConfigured({ CLIP_SECRET_KEY: "solo-una" } as Env)).toBe(false);
    expect(clipConfigured({} as Env)).toBe(false);
  });
});

describe("createPaymentLink", () => {
  // Los parámetros van tipados a propósito: así `calls[0][1]` es un RequestInit
  // de verdad y podemos inspeccionar el body y los headers que mandamos.
  function stubOk() {
    const spy = vi.fn(async (_url: string, _init: RequestInit) =>
      new Response(
        JSON.stringify({
          payment_request_id: "1960c5eb-d9ed-4a55-8d65-a377b5",
          payment_request_url: "https://pay.clip.mx/abc123",
        }),
        { status: 200 },
      ),
    );
    vi.stubGlobal("fetch", spy);
    return spy;
  }

  it("devuelve el mismo contrato que Stripe: {url, providerId}", async () => {
    stubOk();
    const out = await createPaymentLink(env, {
      amount: 250,
      currency: "mxn",
      description: "Corte + barba",
      intentId: "intent-1",
      conversationId: "conv-1",
    });
    expect(out).toEqual({
      url: "https://pay.clip.mx/abc123",
      providerId: "1960c5eb-d9ed-4a55-8d65-a377b5",
    });
  });

  it("manda el monto en PESOS (no centavos) y la moneda en mayúsculas", async () => {
    const spy = stubOk();
    await createPaymentLink(env, {
      amount: 250.5,
      currency: "mxn",
      description: "Corte",
      intentId: "intent-1",
    });
    const body = JSON.parse(spy.mock.calls[0][1].body as string);
    expect(body.amount).toBe(250.5); // NO 25050
    expect(body.currency).toBe("MXN");
  });

  it("autentica con Basic base64(api:secret), no con Bearer", async () => {
    const spy = stubOk();
    await createPaymentLink(env, {
      amount: 10,
      currency: "mxn",
      description: "x",
      intentId: "intent-1",
    });
    const headers = spy.mock.calls[0][1].headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Basic ${btoa("api-key-test:secret-key-test")}`);
  });

  it("manda el intentId en metadata y apunta el webhook al worker", async () => {
    const spy = stubOk();
    await createPaymentLink(env, {
      amount: 10,
      currency: "mxn",
      description: "x",
      intentId: "intent-42",
      conversationId: "conv-9",
    });
    const body = JSON.parse(spy.mock.calls[0][1].body as string);
    expect(body.metadata.intent_id).toBe("intent-42");
    expect(body.metadata.conversation_id).toBe("conv-9");
    expect(body.webhook_url).toBe("https://bot.test/webhooks/clip");
    expect(body.redirection_url.success).toBe("https://bot.test");
  });

  it("recorta la descripción al máximo de Clip (250)", async () => {
    const spy = stubOk();
    await createPaymentLink(env, {
      amount: 10,
      currency: "mxn",
      description: "x".repeat(400),
      intentId: "intent-1",
    });
    const body = JSON.parse(spy.mock.calls[0][1].body as string);
    expect(body.purchase_description).toHaveLength(250);
  });

  it("truena si Clip responde error", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ message: "unauthorized" }), { status: 401 })),
    );
    await expect(
      createPaymentLink(env, { amount: 10, currency: "mxn", description: "x", intentId: "i" }),
    ).rejects.toThrow(/401/);
  });

  it("truena si la respuesta viene sin link (no inventa un cobro)", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({}), { status: 200 })));
    await expect(
      createPaymentLink(env, { amount: 10, currency: "mxn", description: "x", intentId: "i" }),
    ).rejects.toThrow(/sin link/);
  });
});

describe("respuesta REAL de la API de Clip", () => {
  // Capturada de una llamada de verdad a api.payclip.com el 2026-08-02.
  // Sirve de red de seguridad: si Clip cambia el formato, estos tests avisan.
  const RESPUESTA_REAL_POST = {
    payment_request_id: "72f5e71d-b241-4b64-a044-ca2802e8fdd5",
    object_type: "payment_link",
    status: "CHECKOUT_CREATED",
    last_status_message: "Payment Request created successfully",
    created_at: "2026-08-02T21:01:05Z",
    payment_request_url: "https://pago.clip.mx/v3/72f5e71d-b241-4b64-a044-ca2802e8fdd5",
    expires_at: "2026-08-05T21:01:05Z",
    qr_image_url: "https://qr.payclip.com/72f5e71d-b241-4b64-a044-ca2802e8fdd5?version=v3",
    api_version: "2",
  };

  it("parsea la respuesta real del POST /v2/checkout", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify(RESPUESTA_REAL_POST), { status: 200 })),
    );
    const out = await createPaymentLink(env, {
      amount: 1,
      currency: "MXN",
      description: "Prueba",
      intentId: "intent-1",
    });
    expect(out.url).toBe("https://pago.clip.mx/v3/72f5e71d-b241-4b64-a044-ca2802e8fdd5");
    expect(out.providerId).toBe("72f5e71d-b241-4b64-a044-ca2802e8fdd5");
  });

  it("detecta un pago REAL completado (respuesta capturada tras pagar $1)", async () => {
    // Respuesta literal de Clip después de pagar el link de verdad con tarjeta.
    // Esta es LA pieza que sostiene la seguridad: si esto deja de funcionar,
    // un webhook falso podría colarse.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ...RESPUESTA_REAL_POST,
            status: "CHECKOUT_COMPLETED",
            last_status_message: "The checkout link is completed successfully",
            modified_at: "2026-08-02T21:10:23Z",
            receipt_no: "PUtKxto4",
            payment_id: "e65c8fe0-99b5-4abd-ab03-d009587a256f",
            metadata: {},
          }),
          { status: 200 },
        ),
      ),
    );
    const out = await getCheckoutStatus(env, "72f5e71d-b241-4b64-a044-ca2802e8fdd5");
    expect(out).toEqual({ ok: true, status: "CHECKOUT_COMPLETED", intentId: undefined });
  });

  it("Clip NO devuelve la metadata que mandamos: por eso no dependemos de ella", async () => {
    // Esto es lo que responde de verdad el GET: metadata vacía aunque el POST
    // la haya incluido. Si algún día la persisten, este test lo cachará.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ ...RESPUESTA_REAL_POST, metadata: {} }),
          { status: 200 },
        ),
      ),
    );
    const out = await getCheckoutStatus(env, "72f5e71d-b241-4b64-a044-ca2802e8fdd5");
    expect(out).toEqual({ ok: true, status: "CHECKOUT_CREATED", intentId: undefined });
  });
});

describe("getCheckoutStatus", () => {
  it("devuelve el estado que reporta Clip", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ status: "CHECKOUT_COMPLETED" }), { status: 200 })),
    );
    const out = await getCheckoutStatus(env, "req-1");
    expect(out).toEqual({ ok: true, status: "CHECKOUT_COMPLETED", intentId: undefined });
  });

  it("no consulta si Clip no está configurado", async () => {
    const out = await getCheckoutStatus({} as Env, "req-1");
    expect(out).toEqual({ ok: false, reason: "not_configured" });
  });

  it("reporta falla transitoria si la API truena", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 500 })));
    const out = await getCheckoutStatus(env, "req-1");
    expect(out.ok).toBe(false);
  });
});
