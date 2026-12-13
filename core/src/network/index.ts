// Network capture — monkey-patch fetch and XMLHttpRequest.
//
// Every request is reported by default (`captureAllRequests: true`); set it
// to false to report failures only (status >= 400 or network error).
//
// Self-ignore: requests to the ingest endpoint are always skipped to
// prevent infinite loops (SDK reporting its own reporting). Requests
// matching `ignoreUrls` are skipped the same way.
//
// Each captured event carries:
//   • timing breakdown (dns/connect/ttfb/download) from PerformanceResourceTiming,
//     or nulls when the browser hides it (cross-origin without Timing-Allow-Origin)
//   • request + response headers (sensitive header values redacted)
//   • request body, per `captureRequestBodies` (default: failed requests only),
//     redacted (see scrub) and capped at 2 KB
//   • response body (only for failed requests), redacted and capped
//   • url_template — the path with ids/tokens collapsed and no query string

import type { SdkContext } from '../context';
import { markNetworkStart } from '../activity';
import { getCurrentPath } from '../navigation';
import { triggerReplayFlush } from '../replay';
import { isIgnoredUrl } from '../config';
import { scrubUrl, scrubHeaders, scrubBody, urlTemplate } from '../scrub';
import { uuid } from '../util/uuid';

// Raw bodies larger than this aren't kept for redaction (only their size
// is reported); redaction parses the body, which costs main-thread time.
const RAW_BODY_MAX_CHARS = 512 * 1024;

let teardown: (() => void) | null = null;

/** Ring buffer of recent network events — errors module reads this to
 *  classify `api_response` triggers. Kept tiny (last 10). */
const recentNetwork: { url: string; status: number; finishedAt: number; eventUuid: string }[] = [];
const NETWORK_RECENT_MAX = 10;

export function getRecentNetwork(): readonly { url: string; status: number; finishedAt: number; eventUuid: string }[] {
    return recentNetwork;
}

export function initNetwork(ctx: SdkContext): void {
    if (teardown) return;
    if (typeof window === 'undefined') return;

    const { config, capture, logger } = ctx;
    const endpointHost = safeHost(config.endpoint);

    function isSelf(url: string): boolean {
        if (!endpointHost) return false;
        return safeHost(url) === endpointHost;
    }

    function skip(url: string): boolean {
        return isSelf(url) || isIgnoredUrl(config, url);
    }

    function shouldReport(failed: boolean): boolean {
        return config.captureAllRequests || failed;
    }

    function attachRequestBody(failed: boolean): boolean {
        if (config.captureRequestBodies === 'all') return true;
        if (config.captureRequestBodies === 'none') return false;
        return failed;
    }

    function noteNetwork(url: string, status: number, eventUuid: string): void {
        recentNetwork.push({ url, status, finishedAt: Date.now(), eventUuid });
        if (recentNetwork.length > NETWORK_RECENT_MAX) recentNetwork.shift();
    }

    function send(
        method: string,
        rawUrl: string,
        status: number,
        durationMs: number,
        startedAt: number,
        timing: RequestTiming | null,
        requestHeaders: Record<string, string>,
        responseHeaders: Record<string, string>,
        rawRequestBody: string | null,
        responseBody: string | null,
        requestSize: number | null,
        responseSize: number | null,
    ): void {
        const failed = status === 0 || status >= 400;
        if (!shouldReport(failed)) return;

        // Only requests that are actually sent are offered to the errors
        // module for correlation, so an error never points at a network
        // event uuid the backend doesn't have.
        const eventUuid = uuid();
        noteNetwork(rawUrl, status, eventUuid);

        const path = getCurrentPath() || location.pathname;
        const safeUrl = scrubUrl(rawUrl);

        capture('/network', {
            uuid: eventUuid,
            method: method.toUpperCase(),
            url: safeUrl,
            url_template: urlTemplate(safeUrl),
            status_code: status,
            duration_ms: Math.round(durationMs),
            dns_ms: timing?.dns ?? null,
            connect_ms: timing?.connect ?? null,
            ttfb_ms: timing?.ttfb ?? null,
            download_ms: timing?.download ?? null,
            request_headers: requestHeaders,
            response_headers: responseHeaders,
            request_body: attachRequestBody(failed) ? scrubBody(rawRequestBody) : null,
            response_body: failed ? scrubBody(responseBody) : null,
            request_size: requestSize,
            response_size: responseSize,
            path,
            occurred_at: new Date(startedAt).toISOString(),
        });

        // Replay upload on network failures that point at a real problem:
        // no response at all (status 0) or a server error. 4xx responses
        // (expired auth, validation) are routine and would use up the
        // replay budget that errors need.
        if (status === 0 || status >= 500) {
            triggerReplayFlush(ctx, eventUuid);
        }

        logger.debug('network', method, status, Math.round(durationMs) + 'ms', rawUrl);
    }

    // ── fetch patch ─────────────────────────────────────────────────────

    const origFetch = window.fetch;

    window.fetch = async function patchedFetch(
        input: RequestInfo | URL,
        init?: RequestInit,
    ): Promise<Response> {
        const url = typeof input === 'string'
            ? input
            : input instanceof URL
                ? input.href
                : input.url;
        const method = (init?.method ?? (typeof input === 'object' && 'method' in input ? (input as Request).method : null) ?? 'GET');

        if (skip(url)) return origFetch.call(window, input, init);
        markNetworkStart();

        const reqHeaders = scrubHeaders(readHeaders(init?.headers));
        const reqSize = bodySize(init?.body);
        const reqBody = config.captureRequestBodies === 'none' ? null : readBody(init?.body);

        const startPerf = performance.now();
        const startWall = Date.now();
        try {
            const res = await origFetch.call(window, input, init);
            const duration = performance.now() - startPerf;

            const respHeaders = scrubHeaders(headersToObject(res.headers));
            const respSize = parseContentLength(res.headers);

            // Only read response body on failures — cloning is cheap but reading
            // the stream can compete with the caller's consumer on the real Response.
            const failed = res.status === 0 || res.status >= 400;
            let respBody: string | null = null;
            if (failed) {
                try {
                    respBody = capRaw(await res.clone().text());
                } catch { /* body may have been locked or errored; skip. */ }
            }

            const timing = resolveResourceTiming(url, startPerf, performance.now());
            send(method, url, res.status, duration, startWall, timing,
                 reqHeaders, respHeaders, reqBody, respBody, reqSize, respSize);
            return res;
        } catch (err) {
            const duration = performance.now() - startPerf;
            const timing = resolveResourceTiming(url, startPerf, performance.now());
            send(method, url, 0, duration, startWall, timing,
                 reqHeaders, {}, reqBody, null, reqSize, null);
            throw err;
        }
    };

    // ── XHR patch ───────────────────────────────────────────────────────

    const OrigXHR = window.XMLHttpRequest;
    const origOpen = OrigXHR.prototype.open;
    const origSend = OrigXHR.prototype.send;
    const origSetHeader = OrigXHR.prototype.setRequestHeader;

    OrigXHR.prototype.open = function patchedOpen(
        method: string,
        url: string | URL,
        ...rest: unknown[]
    ): void {
        (this as XHRMeta).__rl_method = method;
        (this as XHRMeta).__rl_url = typeof url === 'string' ? url : url.href;
        (this as XHRMeta).__rl_reqHeaders = {};
        return origOpen.apply(this, [method, url, ...rest] as Parameters<typeof origOpen>);
    };

    OrigXHR.prototype.setRequestHeader = function patchedSet(name: string, value: string): void {
        const meta = this as XHRMeta;
        if (meta.__rl_reqHeaders) meta.__rl_reqHeaders[name] = value;
        return origSetHeader.call(this, name, value);
    };

    OrigXHR.prototype.send = function patchedSend(body?: Document | XMLHttpRequestBodyInit | null): void {
        const meta = this as XHRMeta;
        const url = meta.__rl_url ?? '';
        const method = meta.__rl_method ?? 'GET';

        if (skip(url)) return origSend.call(this, body);
        markNetworkStart();

        const reqHeaders = scrubHeaders(meta.__rl_reqHeaders ?? {});
        const reqSize = bodySize(body as BodyInit | null | undefined);
        const reqBody = config.captureRequestBodies === 'none'
            ? null
            : readBody(body as BodyInit | null | undefined);

        const startPerf = performance.now();
        const startWall = Date.now();

        this.addEventListener('loadend', function onLoadEnd() {
            const duration = performance.now() - startPerf;
            const failed = meta.status === 0 || meta.status >= 400;
            const respHeaders = scrubHeaders(parseRawResponseHeaders(meta.getAllResponseHeaders()));
            const respSize = parseXHRContentLength(meta);

            let respBody: string | null = null;
            if (failed) {
                try {
                    const text = typeof meta.responseText === 'string' ? meta.responseText : null;
                    respBody = capRaw(text);
                } catch { /* accessing responseText on non-text responseType throws. */ }
            }

            const timing = resolveResourceTiming(url, startPerf, performance.now());
            send(method, url, meta.status, duration, startWall, timing,
                 reqHeaders, respHeaders, reqBody, respBody, reqSize, respSize);
        });

        return origSend.call(this, body);
    };

    // ── teardown ────────────────────────────────────────────────────────

    teardown = () => {
        window.fetch = origFetch;
        OrigXHR.prototype.open = origOpen;
        OrigXHR.prototype.send = origSend;
        OrigXHR.prototype.setRequestHeader = origSetHeader;
        teardown = null;
    };

    logger.debug('network instrumentation installed');
}

export function destroyNetwork(): void {
    teardown?.();
}

// ── helpers ─────────────────────────────────────────────────────────────

interface XHRMeta extends XMLHttpRequest {
    __rl_method?: string;
    __rl_url?: string;
    __rl_reqHeaders?: Record<string, string>;
}

interface RequestTiming {
    dns: number;
    connect: number;
    ttfb: number;
    download: number;
}

function safeHost(url: string): string | null {
    try {
        return new URL(url, 'http://_/').host;
    } catch {
        return null;
    }
}

function parseContentLength(headers: Headers): number | null {
    const cl = headers.get('content-length');
    if (!cl) return null;
    const n = parseInt(cl, 10);
    return Number.isFinite(n) ? n : null;
}

function parseXHRContentLength(xhr: XMLHttpRequest): number | null {
    try {
        const cl = xhr.getResponseHeader('content-length');
        if (!cl) return null;
        const n = parseInt(cl, 10);
        return Number.isFinite(n) ? n : null;
    } catch {
        return null;
    }
}

function headersToObject(h: Headers): Record<string, string> {
    const out: Record<string, string> = {};
    try { h.forEach((v, k) => { out[k] = v; }); } catch { /* headers may be opaque */ }
    return out;
}

function readHeaders(
    h: HeadersInit | undefined,
): Record<string, string> {
    if (!h) return {};
    const out: Record<string, string> = {};
    try {
        if (h instanceof Headers) {
            h.forEach((v, k) => { out[k] = v; });
        } else if (Array.isArray(h)) {
            for (const [k, v] of h) out[k] = v;
        } else {
            for (const [k, v] of Object.entries(h as Record<string, string>)) out[k] = v;
        }
    } catch { /* headers shape unknown; skip */ }
    return out;
}

/** Raw request body as text, unredacted: redaction (scrubBody) happens
 *  only if the body is attached to an event. */
function readBody(body: BodyInit | null | undefined): string | null {
    if (body == null) return null;
    try {
        if (typeof body === 'string') return capRaw(body);
        if (body instanceof URLSearchParams) return capRaw(body.toString());
        if (body instanceof FormData) {
            // FormData is multipart — summarize entries as a form-encoded
            // string (files as [file]) so field-name redaction applies.
            const parts: string[] = [];
            body.forEach((v, k) => {
                const value = typeof v === 'string' ? encodeURIComponent(v) : '[file]';
                parts.push(`${encodeURIComponent(k)}=${value}`);
            });
            return capRaw(parts.join('&'));
        }
        if (body instanceof Blob) return `[blob ${body.size}B]`;
        if (body instanceof ArrayBuffer) return `[binary ${body.byteLength}B]`;
        if (ArrayBuffer.isView(body)) return `[binary ${body.byteLength}B]`;
    } catch { /* unreadable */ }
    return null;
}

/** Drop bodies too large to redact cheaply. */
function capRaw(s: string | null | undefined): string | null {
    if (s == null) return null;
    return s.length > RAW_BODY_MAX_CHARS ? `[body ${s.length} chars, not captured]` : s;
}

/** Request size in bytes, from the raw body (before any redaction). */
function bodySize(body: BodyInit | null | undefined): number | null {
    if (body == null) return null;
    try {
        if (typeof body === 'string') return byteLength(body);
        if (body instanceof URLSearchParams) return byteLength(body.toString());
        if (body instanceof Blob) return body.size;
        if (body instanceof ArrayBuffer) return body.byteLength;
        if (ArrayBuffer.isView(body)) return body.byteLength;
    } catch { /* unreadable */ }
    return null;
}

function byteLength(s: string): number {
    try { return new TextEncoder().encode(s).length; } catch { return s.length; }
}

function parseRawResponseHeaders(raw: string): Record<string, string> {
    const out: Record<string, string> = {};
    if (!raw) return out;
    for (const line of raw.trim().split(/\r?\n/)) {
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        const k = line.slice(0, idx).trim().toLowerCase();
        const v = line.slice(idx + 1).trim();
        if (k) out[k] = v;
    }
    return out;
}

function resolveResourceTiming(
    url: string,
    startedAtPerf: number,
    finishedAtPerf: number,
): RequestTiming | null {
    try {
        // Resource Timing entries are named by the absolute URL; the app
        // usually calls fetch('/api/x').
        const absolute = new URL(url, location.href).href;
        const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[];
        // Walk newest-to-oldest; first match that overlaps our window wins.
        for (let i = entries.length - 1; i >= 0; i--) {
            const e = entries[i]!;
            if (e.name !== absolute) continue;
            if (e.startTime < startedAtPerf - 50) continue;
            if (e.responseEnd > finishedAtPerf + 50) continue;
            // Cross-origin without Timing-Allow-Origin: the detailed fields
            // are zeroed, and responseEnd - 0 would read as the page's age.
            if (!(e.responseStart > 0) || !(e.requestStart > 0)) return null;
            return {
                dns:      Math.max(0, Math.round(e.domainLookupEnd - e.domainLookupStart)),
                connect:  Math.max(0, Math.round(e.connectEnd      - e.connectStart)),
                ttfb:     Math.max(0, Math.round(e.responseStart   - e.requestStart)),
                download: Math.max(0, Math.round(e.responseEnd     - e.responseStart)),
            };
        }
    } catch { /* Resource Timing API not available */ }
    return null;
}
