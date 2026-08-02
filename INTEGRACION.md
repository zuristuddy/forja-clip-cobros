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
