# @reliableapp/frontend-core

## 1.6.0

### Minor Changes

- bd4531a: Network privacy and data-quality fixes (1.6.0).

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

  **Errors and console.**

  - Console captures are sent with `source: 'console'` (was `'manual'`).
  - The warning for a second `init()` call goes through the SDK logger and is no longer captured as an app error. The React provider reuses an existing client.
  - Crash detection also covers Turbopack chunk-load failures (`Failed to load chunk`, `Loading CSS chunk`), `Hydration failed`, and Minified React errors #418, #423 and #425.
  - `network_event_uuid` is set only when the correlated request failed, and never on WebSocket errors.
  - `browser_state` (cookies and `localStorage`) is redacted with the same sensitive-key and value rules, signed cookies included.

  **WebSocket.**

  - Close codes 1000, 1001 and 1005 are clean closes: no error event, and `had_error` is false.
  - `reconnect_count` counts opens of the same URL template within 5 minutes, so slow reconnect loops show up.
  - URLs keep `wss://` and the host, and templates have no query string.
  - Duplicate WebSocket error events across tabs are removed (Web Locks).

  **Replay.**

  - A JS error always gets an upload, even inside the 10 s gap.
  - 4xx responses no longer trigger uploads.
  - The 10 s post-error extension is tracked per chunk, so a second flush no longer cancels the first chunk's extension.
  - An upload rejected with "Unknown session" is retried after the session is created.

## 1.5.1

### Patch Changes

- 4140f3b: Session replays are always playable, and the masking attributes from the docs work.

  - **Replays now always start from a full-page snapshot.** Up to 1.5.0 rrweb took one only at page load and the SDK kept the last ~70 seconds, so an error more than a minute into a visit uploaded page changes with nothing to apply them to (about 60% of production replays played as a blank frame). The recorder now takes a fresh snapshot every 30 seconds while the page changes, and when the tab becomes visible again. Each upload starts at the last snapshot before the 60-second window, so recordings are 60 to 90 seconds long. On a page that has not changed in a while, a snapshot is taken at the time of the error.
  - **Oversized recordings are trimmed at a snapshot,** so they still replay. A single event over 5 MB is skipped instead of looping.
  - **`data-rr-block` and `data-rr-mask` now work** alongside `data-rl-block` and `data-rl-mask`. The dashboard docs told people to use the `data-rr-` names, which the SDK ignored, so content meant to be hidden was recorded.

## 1.5.0

### Minor Changes

- a97c12f: Count visits, page views and frustration clicks the way people actually use the site:

  - **One session per visit, across tabs.** The session moves from sessionStorage (per tab) to localStorage, so opening a link in a new tab no longer starts a second visit. It still ends after 30 minutes without activity. A session left in sessionStorage by an older SDK is adopted on upgrade, so live visits are not split.
  - **Only user activity starts or extends a visit.** Page views, custom events, `identify()`, clicks, and pointer, key, touch and scroll input count. Background network, WebSocket, error and vitals events attach to the current session without extending it, so a tab left open with polling neither stays "active" all day nor opens a new visit every 30 minutes.
  - **Page views on pathname changes only.** Rewriting just the query string (search boxes, filters, pagination) is no longer a page view.
  - **Nothing is sent from prerendered pages** until they are actually shown.
  - **Bot flag.** Sessions carry `is_bot` for crawler user agents and WebDriver-controlled browsers, so the backend can leave them out of business metrics.
  - **Honest session metadata.** `initial_referrer` is only sent for external referrers on the page load that starts the visit, and sessions report the real SDK version instead of `0.0.0`.
  - **Dead and rage clicks.** Only buttons and links are judged, a response anywhere on the page (DOM change, URL change, scroll, focus change, request start) within 1s cancels it, and 3+ unanswered rapid clicks become one rage click. Clicking into text fields, checkboxes, selects and iframes is no longer a dead click.
  - **Privacy.** Every page path the SDK reports is scrubbed: sensitive query params redacted and emails removed (including percent-encoded ones). Before, `getCurrentPath()`, navigation paths and the session's entry path were sent raw. Click events no longer carry the element's text, and selectors are scrubbed.
  - **Breadcrumbs.** Clicks and route changes are recorded as breadcrumbs automatically (never with element text), as the docs always described, and an error is only attributed to a click or route change from the last second.
  - **Replay per tab.** Replay events are stored per tab, so two open tabs no longer mix into one recording. Sampled-out sessions upload no replays.
  - **Project sample rate.** The dashboard's per-project sample rate now applies: the backend samples sessions out and the SDK goes dark for them after the first request.
  - **Local development.** Sessions on localhost, 127.x, ::1, `*.localhost` and `file:` are sent as `environment: "development"`, so production projects can leave them out of business metrics.

## 1.4.0

### Minor Changes

- 895908e: Capture the signals that make the "business" metrics real instead of hollow:

  - **Anonymous visitor id** — a persistent, first-party, anonymous UUID
    (localStorage) sent as `anonymous_id` on the session event. The session
    itself lives in sessionStorage (per-tab), so without this every tab and
    revisit looked like a new person; unique-visitor and returning cohorts are
    now real for anonymous traffic, not just `identify()`-ed users.
  - **Negotiated WebSocket subprotocol** — the SDK now captures `ws.protocol`
    (what the server accepted) in addition to the requested `protocols`.
  - **WebSocket unload flush** — connections still open at page unload are now
    flushed on `pagehide` (previously they were only recorded on `close`, so
    long-lived sockets that outlived the page were invisible — survivorship
    bias toward mid-session closes).

## 1.3.0

### Minor Changes

- b56c8b9: Correlate JS errors with the network request that caused them. When an error
  is triggered by a recently-finished request (api_response trigger), the SDK
  now attaches that request's event UUID (`network_event_uuid`) to the error
  payload, so the dashboard can link a JS error to its failing API call and show
  the request/response inline. Previously the recent-network buffer was used only
  to classify the trigger and the correlation was dropped.

## 1.2.0

### Minor Changes

- a405ed8: WebSocket L2 + L3 anomaly engine SDK side.

  `window.WebSocket` is now instrumented for structural fingerprinting:
  every message contributes to a bounded-memory `SessionAggregator` that
  tracks per-fingerprint counts, payload-size and inter-message-delay
  sketches, and the from→to adjacency graph. On close, one sketch
  envelope is emitted to the backend's new `/ingest/websocket/sketch`
  endpoint alongside the existing L1 lifecycle event.

  Payloads are never captured. Fingerprints are FNV-1a 64-bit hashes of
  shape (sorted JSON keys + discriminator value, binary header bytes, or
  digit-stripped text), so two messages with the same structure cluster
  even when their values differ. Memory ceiling per connection: ~4–8KB
  regardless of message volume.

  Behind the existing `captureWebSockets` flag — already on by default
  since `1.1.0`, no new config knob.
