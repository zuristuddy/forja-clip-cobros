# Cobros por WhatsApp con Clip.mx (además de Stripe)

Integración de **Clip.mx** como proveedor de cobro para el superpoder *Cobros por
WhatsApp* de Forja, como alternativa a Stripe.

El bot manda el link, el cliente paga con tarjeta **o en efectivo en OXXO**, y al
dueño le llega el aviso. Mismo flujo de siempre, pero con la pasarela que los
negocios mexicanos ya usan y en la que ya confían.

## Por qué

Hoy Cobros por WhatsApp funciona con Stripe. Para un negocio chico o mediano en
México, abrir Stripe es una barrera real: verificación pesada y una curva de
entrada que muchos no cruzan. El resultado es que el superpoder queda encendido
pero sin usarse.

Clip ya está en miles de negocios mexicanos. La cuenta se abre rápido, la marca
es conocida, y trae dos cosas que Stripe no resuelve igual de fácil aquí:

- **Pago en efectivo por OXXO**, que para muchos clientes es la única forma.
- **Un QR de cobro gratis** por cada link (`qr_image_url`), listo para imprimir o
  mandar por chat.

Además la integración es **más simple que la de Stripe**: Clip crea el link en
una sola llamada, mientras que Stripe necesita dos (precio inline, luego el
payment link).

## Probado con un pago real, no solo con tests

No es una propuesta en papel. Se generó un link de cobro de verdad, **se pagó
con tarjeta**, y la verificación lo detectó:

```
🔗 https://pago.clip.mx/v3/72f5e71d-b241-4b64-a044-ca2802e8fdd5

ESTADO: CHECKOUT_COMPLETED
✅ PAGADO. La verificación server-side funciona:
   el bot marcaría el cobro como pagado y avisaría al dueño.
```

También quedó comprobado que la redirección funciona: al terminar el pago, Clip
manda al cliente exactamente al `redirection_url` que le pasamos.

**47 tests en verde** y `tsc --noEmit` limpio, sin una sola regresión en los
tests de Stripe que ya existían.

## El detalle de seguridad que cambia el diseño

**Clip no firma sus webhooks.** No hay HMAC, ni secret compartido, ni header de
verificación. Stripe protege esto con `whsec` y HMAC-SHA256; Clip no da nada
equivalente. Su aviso es apenas esto:

```json
{ "id": "1960c5eb-…", "origin": "checkout-api", "event_type": "INSERT" }
```

Ni siquiera dice si el pago se completó.

Tomado a la ligera, cualquiera que conozca la URL del webhook podría mandar un
POST diciendo "ya pagó" y el dueño recibiría un cobro que nunca ocurrió.

**La solución: el webhook es solo un timbre, la verdad se pregunta.** Cuando
llega el aviso, consultamos el estado real a Clip con las llaves del dueño
(`GET /v2/checkout/{id}`) y solo confirmamos si responde `CHECKOUT_COMPLETED`.
Un webhook falsificado no logra nada, porque Clip lo desmiente. El id es un
UUID v4, así que tampoco se puede enumerar.

Hay tres tests marcados `SEGURIDAD` que lo demuestran, incluido uno que manda un
webhook falso afirmando `"status": "CHECKOUT_COMPLETED", "paid": true` mientras
Clip responde `CHECKOUT_PENDING`. El cobro se queda en `pending` y al dueño no
le llega nada.

## Dos cosas que solo se descubren probando de verdad

**1. Clip ignora la metadata.** Acepta el objeto `metadata` en el POST, pero al
consultar el checkout lo devuelve vacío (`{}`). Cualquier integración que
dependa de la metadata para reconocer el cobro va a fallar en silencio. Por eso
aquí el webhook busca por `provider_id`, no por metadata.

**2. El monto va en pesos, no en centavos.** Stripe recibe centavos; Clip recibe
la unidad mayor. Copiar el patrón de Stripe sin ver esto **cobraría 100 veces de
más**. Hay un test dedicado a eso.

## Qué trae

| Archivo | Qué hace |
|---|---|
| `src/integrations/clip.ts` | Cliente de Clip. Mismo contrato que `stripe.ts`: `createPaymentLink → {url, providerId}` |
| `src/integrations/clipWebhook.ts` | Webhook que verifica contra la API antes de confirmar |
| `test/integrations/clip.test.ts` | Contrato, auth, monto en pesos, respuesta real capturada |
| `test/integrations/clipWebhook.test.ts` | Los casos de seguridad y el camino feliz |
| `test/tools/cobrosProvider.test.ts` | Selección de proveedor y persistencia |

## Cómo se integra

Ver [INTEGRACION.md](INTEGRACION.md). Son seis puntos de cableado, todos chicos,
porque la abstracción ya existía a medias: la tabla `payment_intents` ya tiene
columna `provider`, y las interfaces `PaymentLinkInput` / `PaymentLinkOutput` ya
eran neutrales. Esto solo la termina.

**Nada cambia para quien ya cobra con Stripe.** Si solo tiene Stripe conectado,
se comporta igual que hoy. Con ambos conectados gana Stripe, salvo que el dueño
elija Clip a propósito con el setting `payments_provider`.

## Estado

**Verificado con dinero real:** creación del link, pago con tarjeta, redirección
del cliente, y la consulta de estado devolviendo `CHECKOUT_COMPLETED`. Esa
consulta es justamente de lo que depende la seguridad de todo el flujo.

Lo único que falta por ejercitar en vivo es la **recepción** del webhook, que
requiere un worker desplegado con una URL pública. En la prueba, Clip intentó
notificar a un dominio de ejemplo que no existe. No cambia el diseño: aunque el
webhook llegue, no se le cree, y la confirmación depende de la consulta que sí
está probada.

---

Hecho para la comunidad de **Horizontes IA**. Solo incluye archivos nuevos; no
redistribuye código de Forja.
