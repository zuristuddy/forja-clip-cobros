# Cómo integrar Clip en Forja

Seis puntos de cableado. Ninguno es grande, porque la abstracción de proveedores
ya estaba a medio construir en el código: la tabla `payment_intents` ya tenía la
columna `provider` (con `DEFAULT 'stripe'`), y las interfaces `PaymentLinkInput`
y `PaymentLinkOutput` ya eran neutrales, sin nada específico de Stripe. Esto solo
la termina.

> Este documento describe los cambios en palabras y solo muestra las líneas
> nuevas. No reproduce el código de Forja+, que es de uso exclusivo de los
> miembros de Horizontes IA.

## 1. Copiar los dos archivos nuevos

```
src/integrations/clip.ts
src/integrations/clipWebhook.ts
```

`clip.ts` importa los tipos `PaymentLinkInput` y `PaymentLinkOutput` desde
`./stripe`, para que quede explícito que ambos proveedores cumplen el mismo
contrato.

## 2. `src/env.ts` — declarar las llaves

Clip usa **dos** llaves, que van juntas en un `Basic base64(API_KEY:SECRET_KEY)`:

```ts
CLIP_API_KEY?: string;
CLIP_SECRET_KEY?: string;
CLIP_REDIRECT_URL?: string;  // opcional: a dónde regresa el cliente tras pagar
```

No hay `CLIP_WEBHOOK_SECRET` porque Clip no firma sus webhooks (ver README).

## 3. `src/db/settings.ts` — un setting nuevo

```ts
paymentsProvider: "payments_provider",  // "stripe" | "clip"; vacío = automático
```

Solo hace falta cuando el dueño conectó los dos proveedores.

## 4. `src/tools/cobros.ts` — elegir proveedor

Se agregan dos helpers exportados:

- `paymentsConfigured(env)` — hay algún proveedor conectado (Stripe **o** Clip).
- `resolveProvider(env, preferencia)` — cuál se usa.

La regla de `resolveProvider`, pensada para no romperle nada a quien ya cobra:

1. Si el dueño eligió uno explícitamente y está conectado, ese manda.
2. Si no, gana Stripe si está conectado.
3. Si no, Clip.
4. Si no hay ninguno, `null`.

Dentro de la tool cambian tres cosas:

- El guard deja de preguntar solo por Stripe y usa `paymentsConfigured(env)`.
- Se elige la función de creación del link según el proveedor resuelto.
- El `INSERT` en `payment_intents` deja de escribir el literal `'stripe'` en la
  columna `provider` y escribe el proveedor real.

Ese literal era el único punto donde Stripe estaba realmente clavado.

La descripción de la tool también pierde la palabra "Stripe", para que el modelo
no le prometa al cliente una pasarela concreta.

## 5. `src/tools/index.ts` — registrar la tool

El registro pasa de preguntar por `stripeConfigured(ctx.env)` a preguntar por
`paymentsConfigured(ctx.env)`, para que la tool también aparezca cuando el dueño
conectó únicamente Clip.

## 6. `src/index.ts` — la ruta del webhook

```ts
app.post("/webhooks/clip", async (c) => {
  const { handleClipWebhook } = await import("./integrations/clipWebhook");
  return handleClipWebhook(c.req.raw, c.env);
});
```

## Opcional pero recomendado: extraer la confirmación

El webhook de Stripe hace tres cosas al final que no dependen del proveedor:
marcar el intent como pagado, ser idempotente, y avisarle al dueño. Conviene
sacarlas a `src/integrations/paymentConfirm.ts` con una función:

```ts
confirmPaymentIntent(env, reqUrl, intentId): Promise<"paid" | "already_paid" | "unknown_intent">
```

Así Clip reusa esa lógica en vez de duplicarla, y el aviso "💰 ¡Te pagaron!" sale
idéntico para ambos. En mi rama esto quitó unas 35 líneas repetidas del webhook
de Stripe sin cambiar su comportamiento: sus tests siguieron pasando sin tocarlos.

Ese archivo no se incluye aquí porque es una refactorización de código existente
de Forja+, no código nuevo.

## Configuración del dueño

```bash
wrangler secret put CLIP_API_KEY
wrangler secret put CLIP_SECRET_KEY
```

Y si tiene los dos proveedores y quiere Clip:

```sql
INSERT OR REPLACE INTO settings (key, value, updated_at)
VALUES ('payments_provider', 'clip', <ahora_ms>);
```

El webhook se registra solo: `createPaymentLink` manda el `webhook_url`
apuntando a `<DASHBOARD_BASE_URL>/webhooks/clip` en cada link que crea, así que
no hay que configurar nada en el panel de Clip.

## Correr los tests

```bash
pnpm test -- test/integrations/clip.test.ts test/integrations/clipWebhook.test.ts test/tools/cobrosProvider.test.ts --no-file-parallelism
```

Nota: la suite completa es inestable si corre en paralelo, porque varias pruebas
levantan Miniflare y se pelean por puertos locales (`EADDRNOTAVAIL`). Con
`--no-file-parallelism` pasan las 829. Vale la pena revisarlo en el CI.

---

# Parte 2: avisarle al cliente cuando su pago se confirma

Va en `src/integrations/paymentConfirm.ts`, el helper común, para que aplique a
Stripe y a Clip al mismo tiempo. Código nuevo:

```ts
/** Ventana de 24 h de WhatsApp: fuera de ella el free-form se rechaza. */
const VENTANA_24H_MS = 24 * 60 * 60 * 1000;

function textoPagoRecibido(idioma: string, monto: string, moneda: string): string {
  const m = `$${monto} ${moneda}`;
  if (idioma === "en") return `✅ Payment received: ${m}. Thank you! We're getting started on your order.`;
  if (idioma === "pt-BR") return `✅ Pagamento recebido: ${m}. Obrigado! Já vamos começar com o seu pedido.`;
  if (idioma === "es-ES") return `✅ ¡Pago recibido! Ya nos ha llegado tu pago de ${m}. Gracias, empezamos con tu pedido.`;
  return `✅ ¡Listo! Ya nos llegó tu pago de ${m}. Gracias, empezamos con tu pedido.`;
}

async function avisarAlCliente(env, conv, monto, moneda): Promise<void> {
  try {
    if (Date.now() - conv.last_message_at > VENTANA_24H_MS) return;
    const idioma = await idiomaEfectivo(env);
    await sendOutbound(env, {
      conversationId: conv.id,
      channel: conv.channel,
      channelUserId: conv.channel_user_id,
      text: textoPagoRecibido(idioma, monto, moneda.toUpperCase()),
    });
  } catch (e) {
    console.error("[paymentConfirm] customer notify failed:", e);
  }
}
```

`confirmPaymentIntent` gana un cuarto parámetro `notificarCliente = true` y llama
a `avisarAlCliente` solo si viene en `true`. Reusa `sendOutbound` de
`src/followup/send.ts` (el mismo que usa `/campana`) y `idiomaEfectivo` de
`src/idioma.ts`, así el mensaje sale en el idioma del bot.

# Parte 3: la tool "ya pagué"

Necesita poder consultar estado en los dos proveedores. Clip ya lo tiene con
`getCheckoutStatus`; para Stripe se agrega en `src/integrations/stripe.ts`:

```ts
export async function getPaymentStatus(
  env: Env,
  paymentLinkId: string,
): Promise<{ ok: true; paid: boolean } | { ok: false; reason: string }> {
  if (!env.STRIPE_SECRET_KEY) return { ok: false, reason: "not_configured" };
  try {
    const res = await fetch(
      `${STRIPE_API}/checkout/sessions?payment_link=${encodeURIComponent(paymentLinkId)}&limit=1`,
      { headers: { Authorization: `Bearer ${env.STRIPE_SECRET_KEY}` } },
    );
    if (!res.ok) return { ok: false, reason: `http_${res.status}` };
    const body = (await res.json()) as { data?: Array<{ payment_status?: string }> };
    return { ok: true, paid: body.data?.[0]?.payment_status === "paid" };
  } catch (e: any) {
    return { ok: false, reason: `transient:${String(e?.message ?? e)}` };
  }
}
```

Y en `src/tools/cobros.ts`, un unificador y la tool:

```ts
export async function consultarPago(env, provider, providerId) {
  if (provider === "clip") {
    const r = await getClipStatus(env, providerId);
    return r.ok ? { ok: true, paid: r.status === "CHECKOUT_COMPLETED" } : r;
  }
  return getStripePaymentStatus(env, providerId);
}
```

La tool `verificarPagoTool` (sin argumentos) busca el cobro más reciente de la
conversación, y:

- si ya está `paid` → responde `{estado:"pagado", yaConfirmado:true}`
- si no, consulta al proveedor
- si el proveedor dice pagado → llama `confirmPaymentIntent(..., false)` y
  responde `{estado:"pagado", yaConfirmado:false}`
- si no → `{estado:"pendiente"}`
- si el proveedor no responde → `{estado:"no_verificable"}`, nunca inventa un pago

El `false` del final es el que evita el mensaje duplicado: fue el cliente quien
preguntó, así que el bot le contesta en ese turno y el aviso automático sobra.

Se registra junto a `sendPaymentLink`, con el mismo guard `paymentsConfigured`.
