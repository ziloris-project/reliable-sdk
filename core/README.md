# @reliableapp/frontend-core

[![npm version](https://img.shields.io/npm/v/@reliableapp/frontend-core?style=flat&color=blue)](https://www.npmjs.com/package/@reliableapp/frontend-core)
[![npm downloads](https://img.shields.io/npm/dm/@reliableapp/frontend-core?style=flat&color=blue)](https://www.npmjs.com/package/@reliableapp/frontend-core)
[![bundle size](https://img.shields.io/bundlephobia/minzip/@reliableapp/frontend-core?style=flat&color=green)](https://bundlephobia.com/package/@reliableapp/frontend-core)
[![types](https://img.shields.io/npm/types/@reliableapp/frontend-core?style=flat)](https://www.npmjs.com/package/@reliableapp/frontend-core)
[![license](https://img.shields.io/badge/license-Apache%202.0-blue?style=flat)](./LICENSE)

Framework-agnostic browser SDK for [Reliable](https://reliable.ziloris.com).
Captures errors, web vitals, network failures, user interactions,
session replays, and WebSocket health from any JavaScript application —
React, Vue, Svelte, plain JS, doesn't matter.

> Looking for the React-specific bindings? See
> [`@reliableapp/react`](https://www.npmjs.com/package/@reliableapp/react).

## Install

```bash
# pnpm
pnpm add @reliableapp/frontend-core

# npm
npm install @reliableapp/frontend-core

# yarn
yarn add @reliableapp/frontend-core
```

## Quick start

```ts
import { init } from '@reliableapp/frontend-core';

init({
    publicKey: 'pk_live_rl_xxxxxxxxxxxxxxxx',
});
```

That's it. The SDK now:

- Listens for `window.error` and `unhandledrejection` and forwards every
  crash with stack, breadcrumbs, browser state, and the last 60 seconds
  of that tab's session replay.
- Reports [Core Web Vitals](https://web.dev/vitals/) (LCP, INP, CLS,
  TTFB, FCP) every page load.
- Captures every `fetch` and `XMLHttpRequest` (successful ones too, unless
  you set `captureAllRequests: false`) with timing breakdown and headers,
  and, for failures, the redacted request and response bodies.
- Records click and navigation breadcrumbs (scrubbed selectors and
  paths, never element text), dead and rage clicks, and WebSocket
  connection lifecycles.
- Buffers everything through a low-priority queue that survives
  page-hide via `fetch` with `keepalive`.

Open your project at [reliable.ziloris.com](https://reliable.ziloris.com)
and the events will start landing within seconds.

## What gets captured

| Module | Default | What it does |
|---|---|---|
| `errors` | ✅ on | `window.error`, `unhandledrejection`, manual `captureException`. Stack normalisation + fingerprinting + de-dup. |
| `vitals` | ✅ on | LCP / INP / CLS / TTFB / FCP via [`web-vitals`](https://github.com/GoogleChrome/web-vitals). Reported once per page load. |
| `network` | ✅ on | `fetch` + `XHR` monkey-patch. Every request by default, with headers; failed requests (status 0 or ≥ 400) also carry the request and response bodies, redacted. Set `captureAllRequests: false` to report failures only, `captureRequestBodies` to change which requests carry a request body, and `ignoreUrls` to skip requests entirely. |
| `clicks` | ✅ on | Every click becomes a breadcrumb. Dead and rage clicks on buttons and links are also sent as events. Both carry a scrubbed CSS-path-style selector and coordinates, never the element's text. Clicks that get a response (DOM change, navigation, scroll, focus change, request) are not dead. |
| `navigation` | ✅ on | History and `popstate` listening; a page view per pathname change, and a breadcrumb per route change. Exposes `getCurrentPath()` (scrubbed) that other modules read. |
| `replay` | ✅ on | rrweb session recording, kept separately per tab. Uploads the last 60 s before an error (from the full-page snapshot before them, so 60 to 90 s) and extends it with the 10 s after. Inputs are masked; `data-rl-mask` masks text and `data-rl-block` leaves an element out. Sampled-out sessions upload nothing. |
| `console` | ✅ on | `console.error` and `console.warn` surfaced as soft errors. The SDK's own logs are excluded. |
| `websocket` | ✅ on | One row per WebSocket connection: open / close / reconnect storms / message and byte counts. Post-open errors flow into the errors pipeline. |
| `breadcrumbs` | — | Ring buffer of the last 30 breadcrumbs (clicks, route changes and your own `addBreadcrumb` calls), attached to every error. |
| `session` | — | One session per visit: shared by every tab, ended by 30 minutes without user activity. Background requests never start or extend a visit. |

Anything you don't want, toggle off:

```ts
init({
    publicKey: 'pk_live_rl_...',
    captureReplay: false,
    captureConsole: false,
});
```

## Privacy

Read this before you ship: by default the SDK sends the headers of every
`fetch`/XHR it reports, the request and response bodies of **failed**
requests, and the cookies and `localStorage` of the page with every
error. Everything goes through the redaction rules below first. Use
`captureRequestBodies`, `ignoreUrls`, `redactKeys` and `beforeSend` to
send less. Specifically:

- **Redaction rules** (from 1.6.0), applied to bodies, headers, query
  params and other free text:
  - A value under a **sensitive key** becomes `[redacted]`, whatever its
    type (nested objects and arrays included). A key is sensitive when its
    name contains (case-insensitive) `password`/`passwd`/`passphrase`/`pass`,
    `pwd`, `secret`, `token`, `otp`, `auth`, `apikey`/`api_key`, `session`,
    `cookie`, `signature`, `turnstile`, `captcha`, `credential`,
    `private_key`, `phone`, `mobile`, `msisdn`, `ssn`, `cvv`, `cvc`,
    `card_number`, `iban`, or ends in `sig` or `pin`. Add your own with
    `redactKeys`.
  - In any remaining string: JWTs become `[jwt]`, email addresses
    `[email]`, and card numbers `[cc]` (13–19 digits that pass the Luhn
    check, so millisecond timestamps and long ids are left alone).
- **Request and response bodies**: JSON is parsed, redacted by key and
  re-serialized; `application/x-www-form-urlencoded` and `FormData`
  fields are redacted by name (files are sent as `[file]`); Engine.IO /
  socket.io frames such as `40{"token":"…"}` or `42["event",{…}]` keep
  their prefix and have the JSON part redacted. Bodies are cut at 2 KB
  after redaction. Request bodies are attached only to failed requests
  (status 0 or ≥ 400) unless you set `captureRequestBodies: 'all'`
  (or `'none'` to never send them); response bodies are only ever sent
  for failures. SDK 1.5.x sent the request body of every reported
  request and scrubbed only emails and card-shaped numbers.
- **HTTP headers**: `authorization`, `cookie`, `set-cookie`,
  `proxy-authorization`, `x-api-key`, `x-auth-token`, `x-csrf-token`,
  `x-xsrf-token`, `x-session-token`, `x-access-token`,
  `x-refresh-token`, Reliable's own ingest key, and any header whose
  name is a sensitive key are sent as `[redacted]`.
- **URLs**: the query params `token`, `access_token`, `id_token`,
  `refresh_token`, `auth`, `password`, `pwd`, `secret`, `api_key`,
  `apikey`, `sid`, `session`, `code`, `state`, and any sensitive key, are
  replaced with `[redacted]` in every captured URL and every page path the
  SDK reports; user info (`user:pass@`) is removed; emails, JWTs and card
  numbers anywhere in the URL are replaced. `ws://`/`wss://` URLs keep
  their scheme and host. The `url_template` used for grouping never has a
  query string, and ids, UUIDs and long opaque tokens in the path become
  `:id`, `:uuid`, `:hex` or `:token`.
- **Clicks**: a selector (emails removed, ids and long numbers
  collapsed) and coordinates only. The element's text is never sent.
- **Browser state on errors**: every error carries the page's cookies and
  `localStorage`. Token-named keys are redacted; other values are
  scrubbed and truncated.
- **Error messages and manual breadcrumbs** are sent as you or the
  browser wrote them, without scrubbing.
- **WebSocket frame contents** are NEVER captured. The SDK observes
  fingerprints (a hash of structural shape) and byte counts only.
- **Session replay**: every input value (password fields included) is
  masked. Add `data-rl-mask` (or `data-rr-mask`, from 1.5.1) to mask an
  element's text and `data-rl-block` (or `data-rr-block`) to leave it out;
  rrweb's `rr-block`, `rr-mask` and `rr-ignore` classes also work.

`beforeSend` is the escape hatch for everything else. It gets the event
payload only (no route name), and `path` is the page path the event
happened on. It is not wrapped in `try`/`catch`: if it throws, the error
reaches your code, so keep it simple.

```ts
init({
    publicKey: 'pk_live_rl_...',
    beforeSend(event) {
        if (typeof event.path === 'string' && event.path.startsWith('/admin')) {
            return null;                                          // drop entirely
        }
        delete event.request_body;                                // redact a field
        delete event.response_body;
        return event;
    },
});
```

## Configuration reference

```ts
init({
    /** REQUIRED. Public key from your project's Settings page. Starts with `pk_live_rl_` or `pk_test_rl_`. */
    publicKey: 'pk_live_rl_...',

    /** Custom ingest endpoint. Leave unset to use Reliable's hosted endpoint. */
    endpoint: 'https://reliablebackend.ziloris.com/api/v1/ingest',

    /** 0–100. Per-session sample dice roll. Losers go fully dark for the whole session, which is useful for cost control on high-traffic sites. The project's sample rate in the dashboard also applies, server-side: a session it samples out goes dark after its first request. */
    sampleRate: 100,

    /** Log SDK internals to console. Off in production; turn on while integrating. */
    debug: false,

    /** Return `null` to drop, or a mutated copy to rewrite. Runs synchronously and must not throw. */
    beforeSend(event) { return event; },

    /** Build identifier (commit SHA, version tag, build ID). Required for sourcemap resolution. */
    release: process.env.NEXT_PUBLIC_GIT_SHA,

    // ── Feature toggles (every flag defaults to `true` unless noted)
    captureErrors:      true,
    captureVitals:      true,
    captureNetwork:     true,
    captureClicks:      true,
    captureNavigation:  true,
    captureReplay:      true,
    captureConsole:     true,
    captureWebSockets:  true,
    /** If true (the default), network capture reports successful requests too. Set false for failures only. */
    captureAllRequests: true,

    // ── Network privacy (1.6.0 and later)
    /** Which requests carry their (redacted) request body: 'failures' (default; status 0 or >= 400), 'all', or 'none'. */
    captureRequestBodies: 'failures',
    /** Requests whose URL matches are not captured at all. Strings match as a substring; RegExps are tested. */
    ignoreUrls: ['/api/inbox/poll', /\/cdn-cgi\//],
    /** Extra sensitive key names (case-insensitive, substring), on top of the built-in list. */
    redactKeys: ['customerRef'],
});
```

The full reference, with type signatures and edge-case notes, lives at
[reliable.ziloris.com/docs/configuration](https://reliable.ziloris.com/docs/configuration).

## Manual API

For caught errors, custom events, identity, and tags:

```ts
import {
    captureException, captureMessage, identify,
    setTag, setTags, addBreadcrumb, flush,
} from '@reliableapp/frontend-core';

// Caught error
try { riskyThing(); }
catch (err) {
    captureException(err, { severity: 'high', tags: { feature: 'checkout' } });
}

// Soft failure that didn't throw
captureMessage('Payment retry succeeded after 3 attempts', { severity: 'low' });

// User identity (attached to the session; the anonymous visitor ID is kept)
identify({ externalId: 'user_123', email: 'alex@example.com' });

// Tags (attached to subsequent errors) + a manual breadcrumb
setTag('plan', 'enterprise');
addBreadcrumb({ category: 'cart', message: 'Added item', data: { sku: 'X-42' } });

// Force-flush before navigation
await flush();
```

## Framework integrations

| Framework | Package |
|---|---|
| React | [`@reliableapp/react`](https://www.npmjs.com/package/@reliableapp/react) — Provider + ErrorBoundary + hooks + router adapters |
| Next.js | Use `@reliableapp/react` from a `'use client'` providers component rendered by your root layout. See [docs](https://reliable.ziloris.com/docs/react). |
| Vue / Svelte / Solid | Use this package directly. `init()` once at app entry. |

## Sourcemaps

For de-minified stacks, upload your `.map` files alongside each release:

```bash
npx @reliableapp/frontend-cli sourcemaps upload \
    --release "$GIT_SHA" \
    --dist ./dist \
    --url-prefix "https://your-app.com/assets/"
```

Then set `release` in `init()` to the same value. See the
[Sourcemaps guide](https://reliable.ziloris.com/docs/advanced/sourcemaps).

## Contributing

Issues, discussions, and PRs welcome on the
[`reliable-sdk`](https://github.com/ziloris-project/reliable-sdk) repo.
Releases are driven by [Changesets](https://github.com/changesets/changesets):

```bash
# After making a change
pnpm changeset
# Pick the affected packages and the semver impact; commit the
# generated .changeset/*.md alongside your code.
```

CI opens a "Version Packages" PR aggregating pending changesets;
merging it publishes to npm with sigstore provenance attestation.

## License

[Apache 2.0](./LICENSE) © [Ziloris](https://ziloris.com)
