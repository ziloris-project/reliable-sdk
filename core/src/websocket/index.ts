// WebSocket capture — monkey-patch `window.WebSocket` to observe
// connection lifecycle, errors, and aggregate volume stats.
//
// Phase L1 — post-upgrade only. The HTTP handshake before the upgrade
// (101 Switching Protocols / 4xx-5xx) is already captured by the
// `network` module via fetch/XHR instrumentation. Once the socket is
// upgraded, those captures stop and this module takes over.
//
// One captured row per connection — not per message. The SDK accumulates
// counters in memory while the socket is alive and emits a single record
// on close (or page unload). A chat app pushing 100 msg/s would otherwise
// flood the ingest endpoint.
//
// What we report:
//   • `/websocket` — lifecycle + volume summary on close
//   • `captureException` — abnormal close, post-open `error` events,
//      sending on a CLOSING/CLOSED socket. Errors are NOT duplicated
//      onto the `/websocket` summary's error_count above 1 if the same
//      close already counted. These errors are never correlated with an
//      HTTP request (no network_event_uuid, no api_response trigger).
//
// Clean closes: 1000 (normal), 1001 (going away) and 1005 (no status: what
// a client-side `ws.close()` with no code produces, e.g. socket.io's
// `disconnect()`) are not errors: had_error is false and nothing is reported.
//
// URLs: `url` keeps scheme and host (ws:// / wss://) with sensitive query
// params redacted; `url_template` is scheme + host + normalised path and
// never contains the query string.
//
// reconnect_count: how many times this tab opened a connection to the same
// url_template in the RECONNECT_WINDOW_MS (5 minutes) before this one. 0 is
// the first connection. A connection with reconnect_count >= 4 is the fifth
// open within 5 minutes: a reconnect storm, including slow loops such as a
// socket dying and reconnecting once a minute.
//
// Cross-tab: tabs of one browser share a session, and a network drop or
// server restart kills every tab's socket in the same instant. The error for
// one URL + reason is reported by one tab only (Web Locks), so a session does
// not get N identical errors from N tabs. Each tab still emits its own
// `/websocket` lifecycle row.

import type { SdkContext } from '../context';
import { captureException, type InternalCaptureOptions } from '../errors';
import { getCurrentPath } from '../navigation';
import { scrubUrl } from '../scrub';
import { nowIso } from '../util/now';
import { uuid } from '../util/uuid';
import { SessionAggregator } from './sketches';

/** Sliding window for reconnect storm detection — same template within it. */
const RECONNECT_WINDOW_MS = 5 * 60_000;

/** Trim ring buffer of recent opens once it exceeds this. */
const RECONNECT_HISTORY_MAX = 200;

/** Clean close codes — 1000 normal, 1001 going away (navigation),
 *  1005 no status code (client-side close() without a code). */
const CLEAN_CLOSE_CODES = new Set([1000, 1001, 1005]);

/** Same window the errors module de-dups in; one tab reports per window. */
const CROSS_TAB_DEDUP_MS = 5_000;

let teardown: (() => void) | null = null;

interface RecentOpen { template: string; at: number }

export function initWebSocket(ctx: SdkContext): void {
    if (teardown) return;
    if (typeof window === 'undefined') return;
    if (typeof window.WebSocket !== 'function') return;

    const { capture, logger } = ctx;
    const OrigWS = window.WebSocket;

    // Per-template ring buffer of recent open timestamps. A connection's
    // reconnect_count = number of earlier opens to the same template within
    // the 5-minute window. >= 4 (5 opens) is a storm.
    const recentOpens: RecentOpen[] = [];

    function recordOpen(template: string): number {
        const now = Date.now();
        // Prune anything older than the window before counting.
        while (recentOpens.length && now - recentOpens[0]!.at > RECONNECT_WINDOW_MS) {
            recentOpens.shift();
        }
        let count = 0;
        for (const o of recentOpens) if (o.template === template) count++;
        recentOpens.push({ template, at: now });
        if (recentOpens.length > RECONNECT_HISTORY_MAX) recentOpens.shift();
        return count; // count BEFORE this open — so 0 = first, 1 = first reconnect, etc.
    }

    // Connections still open at page-unload. A long-lived socket often never
    // fires 'close' before the page dies, so without flushing it here the
    // dataset skews toward connections that happened to close mid-session and
    // the always-on connection (the one you most want to watch) is invisible.
    const liveConnections = new Set<() => void>();
    let unloadHooked = false;
    function hookUnloadFlush(): void {
        if (unloadHooked) return;
        unloadHooked = true;
        window.addEventListener('pagehide', () => {
            for (const flush of Array.from(liveConnections)) {
                try { flush(); } catch { /* one bad flush can't block the rest */ }
            }
            liveConnections.clear();
        });
    }

    const PatchedWS = function PatchedWebSocket(
        this: WebSocket,
        url: string | URL,
        protocols?: string | string[],
    ): WebSocket {
        const rawUrl = typeof url === 'string' ? url : url.href;
        const safeUrl = scrubWsUrl(rawUrl);
        const template = urlTemplate(safeUrl);
        const protocolsArr: string[] = protocols == null
            ? []
            : Array.isArray(protocols) ? protocols : [protocols];

        const connUuid = uuid();
        const startWall = Date.now();
        const path = getCurrentPath() || (typeof location !== 'undefined' ? location.pathname : '');

        const meta = {
            uuid: connUuid,
            url: safeUrl,
            url_template: template,
            protocols: protocolsArr,
            openedAt: nowIso(),
            startWall,
            path,
            reconnectCount: recordOpen(template),

            messagesSent: 0,
            messagesReceived: 0,
            bytesSent: 0,
            bytesReceived: 0,
            errorCount: 0,
            flushed: false,
            // Negotiated subprotocol (ws.protocol, readable after open) — the
            // one the SERVER accepted, vs `protocols` which is what we asked
            // for. Empty string means none negotiated.
            negotiatedProtocol: null as string | null,
        };

        // L2/L3 anomaly aggregator — accumulates fingerprint counters,
        // size & inter-message-delay sketches, and the from→to adjacency
        // graph. Bounded-memory (~4-8KB worst case). Payload contents
        // never leave this object; only structural hashes do. Emitted to
        // /websocket/sketch on close alongside the existing L1 capture.
        const aggregator = new SessionAggregator();

        // Construct the real socket. WebSocket throws synchronously on bad
        // URLs (mixed-content, malformed) — let that bubble to user code.
        const ws = protocols == null
            ? new OrigWS(rawUrl)
            : new OrigWS(rawUrl, protocols);

        // ── lifecycle listeners (added via addEventListener so we don't
        //    clobber whatever the user assigns to onopen/onerror/onclose).

        ws.addEventListener('open', () => {
            meta.negotiatedProtocol = ws.protocol || null;
            hookUnloadFlush();
        });

        ws.addEventListener('message', (ev: MessageEvent) => {
            const size = sizeOfMessage(ev.data);
            meta.messagesReceived++;
            meta.bytesReceived += size;
            aggregator.observeIncoming(ev.data, size, Date.now());
        });

        // Register a flush for page-unload. Removed on normal close.
        const unloadFlush = () => {
            if (meta.flushed) return;
            meta.flushed = true;
            emitLifecycle(null, null, false); // still open at unload
        };
        liveConnections.add(unloadFlush);

        // Shared lifecycle emit — used by both the normal 'close' handler and
        // the unload flush. closeCode null = still open when the page unloaded.
        function emitLifecycle(closeCode: number | null, closeReason: string | null, hadError: boolean): void {
            const closedAtMs = Date.now();
            capture('/websocket', {
                uuid: connUuid,
                url: safeUrl,
                url_template: template,
                protocols: protocolsArr,
                subprotocol: meta.negotiatedProtocol,

                opened_at: meta.openedAt,
                closed_at: closeCode === null ? null : new Date(closedAtMs).toISOString(),
                duration_ms: Math.max(0, closedAtMs - startWall),
                unloaded: closeCode === null, // still open when the page unloaded

                close_code: closeCode,
                close_reason: closeReason,
                had_error: hadError,
                error_count: meta.errorCount,

                messages_sent: meta.messagesSent,
                messages_received: meta.messagesReceived,
                bytes_sent: meta.bytesSent,
                bytes_received: meta.bytesReceived,

                reconnect_count: meta.reconnectCount,

                path,
                occurred_at: nowIso(),
            });

            if (meta.messagesSent > 0 || meta.messagesReceived > 0) {
                capture('/websocket/sketch', {
                    ws_uuid: connUuid,
                    url: safeUrl,
                    url_template: template,
                    path,
                    occurred_at: nowIso(),
                    ...aggregator.toEnvelope(),
                });
            }
        }

        ws.addEventListener('error', () => {
            meta.errorCount++;
            // We only know "something errored" — the WebSocket spec hides
            // the underlying network detail. Report with the URL so the
            // backend can group by endpoint.
            reportWsError(`WebSocket error: ${safeUrl}`, {
                severity: 'medium',
                tags: { source: 'websocket', ws_url: safeUrl, ws_uuid: connUuid },
            });
        });

        ws.addEventListener('close', (ev: CloseEvent) => {
            liveConnections.delete(unloadFlush);
            if (meta.flushed) return;
            meta.flushed = true;

            const closeCode = typeof ev.code === 'number' ? ev.code : null;
            const cleanClose = closeCode != null && CLEAN_CLOSE_CODES.has(closeCode);
            // If we never saw an explicit `error` event but the close code
            // is dirty (1006 abnormal, 1011-1014 server-side), surface it
            // as an error too. The connection died unexpectedly — that's
            // exactly what on-call needs to know.
            const hadError = meta.errorCount > 0 || (closeCode != null && !cleanClose);

            if (closeCode != null && !cleanClose && meta.errorCount === 0) {
                reportWsError(
                    `WebSocket closed abnormally (code ${closeCode}${ev.reason ? `: ${ev.reason}` : ''}): ${safeUrl}`,
                {
                    severity: 'medium',
                    tags: { source: 'websocket', ws_url: safeUrl, ws_uuid: connUuid, close_code: closeCode },
                });
            }

            emitLifecycle(closeCode, ev.reason || null, hadError);
            logger.debug('websocket close', closeCode, safeUrl, `${meta.messagesSent}↑/${meta.messagesReceived}↓`);
        });

        // ── send() wrapper — count outbound messages, catch send-on-closed.

        const origSend = ws.send.bind(ws);
        ws.send = function patchedSend(data: string | ArrayBufferLike | Blob | ArrayBufferView): void {
            if (ws.readyState === OrigWS.CLOSING || ws.readyState === OrigWS.CLOSED) {
                meta.errorCount++;
                reportWsError(`WebSocket.send() on closed connection: ${safeUrl}`, {
                    severity: 'low',
                    tags: { source: 'websocket', ws_url: safeUrl, ws_uuid: connUuid, ready_state: ws.readyState },
                });
                // Let the native call throw — same behavior the user would
                // have seen without us; we just observed it.
            }
            const size = sizeOfMessage(data);
            meta.messagesSent++;
            meta.bytesSent += size;
            aggregator.observeOutgoing(data, size, Date.now());
            // Cast to BodyInit — the platform send accepts what the SDK
            // accepts; the TS narrowing here is a libdom quirk over
            // SharedArrayBuffer that we sidestep at the call site.
            return origSend(data as Parameters<WebSocket['send']>[0]);
        };

        return ws;
    } as unknown as typeof WebSocket;

    // Preserve constants + prototype so `instanceof` checks and
    // `WebSocket.OPEN` constant references still work.
    PatchedWS.prototype = OrigWS.prototype;
    (PatchedWS as unknown as { CONNECTING: number }).CONNECTING = OrigWS.CONNECTING;
    (PatchedWS as unknown as { OPEN: number }).OPEN = OrigWS.OPEN;
    (PatchedWS as unknown as { CLOSING: number }).CLOSING = OrigWS.CLOSING;
    (PatchedWS as unknown as { CLOSED: number }).CLOSED = OrigWS.CLOSED;

    window.WebSocket = PatchedWS;

    teardown = () => {
        window.WebSocket = OrigWS;
        teardown = null;
    };

    logger.debug('websocket instrumentation installed');
}

export function destroyWebSocket(): void {
    teardown?.();
}

// ── helpers ─────────────────────────────────────────────────────────────

interface LockManagerLike {
    request(
        name: string,
        options: { ifAvailable: boolean },
        callback: (lock: unknown) => Promise<void> | void,
    ): Promise<unknown>;
}

function lockManager(): LockManagerLike | null {
    if (typeof navigator === 'undefined') return null;
    const locks = (navigator as Navigator & { locks?: LockManagerLike }).locks;
    return locks && typeof locks.request === 'function' ? locks : null;
}

/**
 * Report a WebSocket error, once per browser for the same message within
 * CROSS_TAB_DEDUP_MS. The error is created here (synchronously) so its stack
 * and fingerprint match whichever tab wins. Without Web Locks support every
 * tab reports, as before.
 */
function reportWsError(message: string, options: InternalCaptureOptions): void {
    const error = new Error(message);
    const opts: InternalCaptureOptions = { ...options, correlateNetwork: false };
    const locks = lockManager();
    if (!locks) {
        captureException(error, opts);
        return;
    }
    try {
        void locks.request(`reliable:ws-error:${message}`, { ifAvailable: true }, (lock) => {
            if (!lock) return; // another tab is reporting this one
            captureException(error, opts);
            // Hold the lock for the de-dup window so tabs that fire a few ms
            // later see it taken.
            return new Promise<void>((resolve) => setTimeout(resolve, CROSS_TAB_DEDUP_MS));
        }).catch(() => captureException(error, opts));
    } catch {
        captureException(error, opts);
    }
}

/**
 * Scrub a WebSocket URL keeping scheme and host. The shared scrubUrl() only
 * treats http(s) as absolute, so map ws → http and wss → https around it.
 * Like `new WebSocket()` itself, a relative URL resolves against the page
 * and an http(s) URL means ws(s).
 */
export function scrubWsUrl(raw: string): string {
    let abs: URL;
    try {
        abs = new URL(raw, typeof location !== 'undefined' ? location.href : undefined);
    } catch {
        return scrubUrl(raw);
    }
    const p = abs.protocol;
    if (p !== 'ws:' && p !== 'wss:' && p !== 'http:' && p !== 'https:') return scrubUrl(raw);
    const secure = p === 'wss:' || p === 'https:';
    abs.protocol = secure ? 'https:' : 'http:';
    return scrubUrl(abs.href).replace(/^https?:/i, secure ? 'wss:' : 'ws:');
}

function sizeOfMessage(data: unknown): number {
    if (data == null) return 0;
    try {
        if (typeof data === 'string') return new Blob([data]).size;
        if (data instanceof Blob) return data.size;
        if (data instanceof ArrayBuffer) return data.byteLength;
        if (ArrayBuffer.isView(data)) return data.byteLength;
    } catch { /* sizing failed — count as 0 rather than throw */ }
    return 0;
}

const UUID_SEG = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIXED_UUID_SEG = /^([A-Za-z][A-Za-z0-9]*_)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A long opaque segment: 16+ chars mixing letters and digits, or base64url. */
function isTokenSegment(seg: string): boolean {
    if (seg.length < 16 || !/^[A-Za-z0-9_\-]+$/.test(seg)) return false;
    return /[A-Za-z]/.test(seg) && /\d/.test(seg);
}

/**
 * Template for a ws:// / wss:// URL: scheme + host + path with ids
 * collapsed. Never contains the query string or fragment. Mirrors the
 * network module's urlTemplate rules.
 */
export function urlTemplate(url: string): string {
    try {
        const u = new URL(url);
        const segs = u.pathname.split('/').map((seg) => {
            if (!seg) return seg;
            if (/^\d+$/.test(seg)) return ':id';
            if (UUID_SEG.test(seg)) return ':uuid';
            const prefixed = PREFIXED_UUID_SEG.exec(seg);
            if (prefixed) return `${prefixed[1]}:id`;
            if (/^[0-9a-f]{24,}$/i.test(seg)) return ':hex';
            if (isTokenSegment(seg)) return ':token';
            return seg;
        });
        return `${u.protocol}//${u.host}${segs.join('/')}`;
    } catch {
        // Not parseable: at least never keep the query string or fragment.
        return url.split(/[?#]/)[0] ?? url;
    }
}
