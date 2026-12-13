---
"@reliableapp/frontend-core": minor
"@reliableapp/react": minor
---

Network privacy and data-quality fixes (1.6.0).

**Redaction.** Request and response bodies, headers, query params and other free text now go through key-based redaction: any value under a sensitive key (password, pwd, secret, token, otp, auth, api key, session, cookie, signature, turnstile, captcha, credential, private key, phone, mobile, msisdn, ssn, cvv, cvc, card number, iban, pin, …) is sent as `[redacted]`, nested objects and arrays included. JSON bodies are parsed and re-serialized, form-encoded and `FormData` bodies are redacted by field name, and Engine.IO / socket.io frames (`40{"token":"…"}`, `42["event",{…}]`) have their JSON part redacted. JWTs become `[jwt]` anywhere. Card numbers are only replaced with `[cc]` when they pass the Luhn check, so 13-digit millisecond timestamps survive. Bodies are cut at 2 KB after redaction. `x-csrf-token`, `x-xsrf-token`, `x-session-token`, `x-access-token`, `x-refresh-token` and any header named like a sensitive key are redacted.

**New options.**
- `captureRequestBodies: 'failures' | 'all' | 'none'`, default `'failures'`: request bodies are attached only to failed requests (status 0 or ≥ 400). 1.5.x attached the body of every reported request. Response bodies stay failures-only.
- `ignoreUrls: Array<string | RegExp>`: matching requests are not captured at all.
- `redactKeys: string[]`: extra sensitive key names.

**URLs.** `ws://` and `wss://` URLs keep their scheme and host (they were treated as relative, losing the host and keeping the query string). `url_template` never contains a query string, and long opaque path tokens (invite links, signed ids) collapse to `:token`, `prefix_<uuid>` to `prefix_:id`.

**Network timing.** Resource timing is matched on the absolute URL, so same-origin relative requests get their breakdown. Cross-origin requests without `Timing-Allow-Origin` report `null` timings instead of a download time equal to the page's age.

**Replay.** A network failure triggers a replay upload only for status 0 or ≥ 500; 4xx responses no longer do.

**Web Vitals.** Non-finite or absurd values (time metrics over 10 minutes, CLS over 10) are dropped. CLS attribution sources carry the layout-shift score instead of a pixel distance.

**Delivery.** When the page is hidden or unloading, child events no longer wait for the `/sessions` response before being sent (the first page view of quick bounces was lost); everything is sent at once with `keepalive`, within the browser's keepalive budget.
