# Webhooks

An admin adds a webhook under Admin, Webhooks. The panel sends each picked event as a `POST` with JSON:

```json
{ "id": "3f0c...", "event": "server.created", "at": "2026-12-21T16:00:00.000Z", "data": { "server": "a1b2c3d4", "name": "Survival" } }
```

Headers: `Imperium-Event`, `Imperium-Delivery` (the same as `id`) and `Imperium-Signature`.

## Check the signature

`Imperium-Signature` looks like `t=1766332800,v1=5257a8...`. `v1` is the HMAC-SHA256, in hex, of the time, a dot and the exact body, made with the secret shown when the webhook was added.

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

function fromPanel(header, body, secret) {
  const { t, v1 } = Object.fromEntries(header.split(',').map((p) => p.split('=')))
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false
  const want = createHmac('sha256', secret).update(`${t}.${body}`).digest()
  const got = Buffer.from(v1, 'hex')
  return got.length === want.length && timingSafeEqual(got, want)
}
```

## Delivery

- Answer with any 2xx within 10 seconds. Redirects count as a failure.
- A failed message is sent again after 1, 5 and 30 minutes, then 2, 6 and 12 hours. Then the panel gives up.
- A message can arrive twice, and messages can arrive out of order. Use `id` to spot repeats and `at` to order them.
- A webhook that fails for 7 days is turned off, and admins get a notification.
- Only public https addresses work. The address is checked again each time something is sent.
