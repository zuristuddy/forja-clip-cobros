/**
 * Webhook de Clip — confirma cobros del superpoder "Cobros por WhatsApp".
 *
 * Clip NO firma sus webhooks: no hay HMAC, ni secret compartido, ni header de
 * seguridad. Su notificación es apenas un timbre:
 *   { "id": "1960c5eb-…", "origin": "checkout-api", "event_type": "INSERT" }
 * Ni siquiera dice si el pago se completó.
 *
 * Por eso NUNCA le creemos al payload. Al recibirlo, le preguntamos a Clip el
 * estado real con nuestras llaves (GET /v2/checkout/{id}) y solo confirmamos si
 * responde CHECKOUT_COMPLETED. Resultado: alguien que falsifique un webhook
 * diciendo "ya pagó" no logra nada — Clip lo desmiente y no se marca nada.
 * El id es un UUID v4, así que tampoco es enumerable.
 *
 * Montado en POST /webhooks/clip.
 */
import type { Env } from "../env";
import { clipConfigured, getCheckoutStatus } from "./clip";
import { confirmPaymentIntent } from "./paymentConfirm";
import { Db } from "../db/client";

export async function handleClipWebhook(req: Request, env: Env): Promise<Response> {
  if (!clipConfigured(env)) {
    // Sin llaves no podemos verificar nada — no procesamos.
    return json({ ok: false, error: "not_configured" }, 503);
  }

  let event: any;
  try {
    event = await req.json();
  } catch {
    return json({ ok: false, error: "bad_json" }, 400);
  }

  // El id del checkout llega como `id` (webhook de checkout-api) o como
  // `payment_request_id` (postback). Aceptamos ambos.
  const paymentRequestId = (event?.payment_request_id ?? event?.id) as string | undefined;
  if (!paymentRequestId) return json({ ok: true, no_id: true }, 200);

  // LA verificación: la verdad la tiene Clip, no el payload.
  const status = await getCheckoutStatus(env, paymentRequestId);
  if (!status.ok) {
    // Falla transitoria: 502 para que Clip reintente el aviso.
    return json({ ok: false, error: status.reason }, 502);
  }
  if (status.status !== "CHECKOUT_COMPLETED") {
    return json({ ok: true, ignored: status.status }, 200);
  }

  // Pago real. Lo buscamos por provider_id (el payment_request_id de Clip):
  // esa es LA vía, porque Clip no persiste la metadata que mandamos al crear el
  // link (comprobado contra la API real — vuelve como {}). El intentId de la
  // metadata queda solo como respaldo por si algún día la habilitan.
  const db = new Db(env.DB);
  const row = await db.first<{ id: string }>(
    "SELECT id FROM payment_intents WHERE provider = 'clip' AND provider_id = ?",
    [paymentRequestId],
  );
  const intentId = row?.id ?? status.intentId;
  if (!intentId) return json({ ok: true, unknown_intent: true }, 200);

  const outcome = await confirmPaymentIntent(env, req.url, intentId);
  if (outcome === "unknown_intent") return json({ ok: true, unknown_intent: true }, 200);
  if (outcome === "already_paid") return json({ ok: true, already_paid: true }, 200);
  return json({ ok: true, paid: intentId }, 200);
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
