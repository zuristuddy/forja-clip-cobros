/**
 * Integración Clip (clip.mx) para el superpoder "Cobros por WhatsApp".
 *
 * Alternativa mexicana a Stripe: abrir cuenta es mucho más rápido para un
 * negocio chico/mediano en México, la marca ya es conocida, y soporta pago en
 * efectivo vía OXXO. Expone el MISMO contrato que src/integrations/stripe.ts
 * (createPaymentLink → {url, providerId}), así que la tool de cobros no sabe
 * ni le importa cuál proveedor está detrás.
 *
 * Diferencias con Stripe que valen la pena saber:
 *  - Un solo llamado (/v2/checkout) en vez de dos (precio inline → payment link).
 *  - El monto va en la unidad mayor (pesos), NO en centavos.
 *  - Auth es Basic base64(API_KEY:SECRET_KEY), no Bearer.
 *
 * SEGURIDAD — Clip NO firma sus webhooks (no hay HMAC ni secret compartido) y
 * su notificación tampoco dice si el pago se completó: solo trae un id. Por eso
 * nunca confiamos en el webhook. Cuando suena, preguntamos el estado real con
 * getCheckoutStatus() usando nuestras llaves. Un webhook falsificado no puede
 * marcar nada como pagado. Ver src/integrations/clipWebhook.ts.
 *
 * Docs: https://developer.clip.mx/reference/createnewpaymentlink
 */
import type { Env } from "../env";
import type { PaymentLinkInput, PaymentLinkOutput } from "./stripe";

const CLIP_API = "https://api.payclip.com/v2";

/** Estados que devuelve Clip al consultar un checkout. */
export type ClipStatus =
  | "CHECKOUT_CREATED"
  | "CHECKOUT_PENDING"
  | "CHECKOUT_CANCELLED"
  | "CHECKOUT_EXPIRED"
  | "CHECKOUT_COMPLETED";

/** ¿El dueño ya conectó Clip? Necesita las DOS llaves (api + secret). */
export function clipConfigured(env: Env): boolean {
  return Boolean(env.CLIP_API_KEY && env.CLIP_SECRET_KEY);
}

/** Basic base64(API_KEY:SECRET_KEY) — el esquema de auth de Clip. */
function authHeader(env: Env): string {
  return `Basic ${btoa(`${env.CLIP_API_KEY}:${env.CLIP_SECRET_KEY}`)}`;
}

async function clipFetch(env: Env, path: string, init: RequestInit = {}): Promise<any> {
  const res = await fetch(`${CLIP_API}${path}`, {
    ...init,
    headers: {
      Authorization: authHeader(env),
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
  const body = (await res.json().catch(() => ({}))) as any;
  if (!res.ok) {
    throw new Error(`clip ${path} ${res.status}: ${body?.message ?? body?.error ?? "error"}`);
  }
  return body;
}

/**
 * A dónde regresa el cliente tras pagar. Clip lo exige; Stripe no lo necesita.
 * Usamos el panel del bot como destino por defecto para no mandar al cliente a
 * una página en blanco. CLIP_REDIRECT_URL lo sobrescribe (ej. la página de
 * "gracias" del negocio).
 */
function redirectionUrl(env: Env): { success: string; error: string; default: string } {
  const base = (env.CLIP_REDIRECT_URL || env.DASHBOARD_BASE_URL || "https://clip.mx").replace(/\/$/, "");
  return { success: base, error: base, default: base };
}

/**
 * Crea un link de pago en Clip. Mismo contrato que la versión de Stripe.
 *
 * OJO (verificado contra la API real, 2026-08-02): Clip acepta el objeto
 * `metadata` en el POST pero NO lo persiste — al consultar el checkout vuelve
 * como `{}`. Por eso el webhook encuentra nuestro cobro por `provider_id` (el
 * payment_request_id), nunca por la metadata. Lo seguimos mandando por si Clip
 * lo habilita, pero no dependemos de él.
 */
export async function createPaymentLink(
  env: Env,
  input: PaymentLinkInput,
): Promise<PaymentLinkOutput> {
  // Clip recibe el monto en la unidad mayor (pesos) con hasta 2 decimales,
  // a diferencia de Stripe que lo quiere en centavos.
  const amount = Math.round(input.amount * 100) / 100;

  const body: Record<string, unknown> = {
    amount,
    currency: input.currency.toUpperCase(),
    purchase_description: (input.description || "Cobro").slice(0, 250),
    redirection_url: redirectionUrl(env),
    metadata: {
      intent_id: input.intentId,
      ...(input.conversationId ? { conversation_id: input.conversationId } : {}),
    },
  };

  // Sin URL pública no hay a dónde mandar el aviso: el pago se confirma igual,
  // pero por consulta manual en vez de webhook.
  const base = (env.DASHBOARD_BASE_URL || "").replace(/\/$/, "");
  if (base) body.webhook_url = `${base}/webhooks/clip`;

  const out = await clipFetch(env, "/checkout", { method: "POST", body: JSON.stringify(body) });

  const url = out?.payment_request_url as string | undefined;
  const providerId = out?.payment_request_id as string | undefined;
  if (!url || !providerId) throw new Error("clip /checkout: respuesta sin link o sin id");

  return { url, providerId };
}

/**
 * Consulta el estado REAL de un checkout. Esta es la fuente de verdad del
 * cobro: el webhook de Clip solo avisa que algo pasó, no si se pagó.
 *
 * `intentId` sale de la metadata, que hoy Clip devuelve vacía (ver nota en
 * createPaymentLink): trátalo como un extra, no como algo con lo que contar.
 */
export async function getCheckoutStatus(
  env: Env,
  paymentRequestId: string,
): Promise<{ ok: true; status: ClipStatus; intentId?: string } | { ok: false; reason: string }> {
  if (!clipConfigured(env)) return { ok: false, reason: "not_configured" };
  try {
    const out = await clipFetch(env, `/checkout/${encodeURIComponent(paymentRequestId)}`, {
      method: "GET",
    });
    const status = (out?.status ?? out?.payment_status) as ClipStatus | undefined;
    if (!status) return { ok: false, reason: "no_status" };
    return { ok: true, status, intentId: out?.metadata?.intent_id };
  } catch (e: any) {
    return { ok: false, reason: `transient:${String(e?.message ?? e)}` };
  }
}
