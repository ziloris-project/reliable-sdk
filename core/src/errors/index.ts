// Error capture — auto-listens to window 'error' + 'unhandledrejection',
// and exposes captureException()/captureMessage() so user code can manually
// report handled failures (try/catch branches, validation errors, business
// logic failures, React error boundaries).
//
// Each error is normalized into a common shape, fingerprinted client-side
// (so the backend can group occurrences), de-duped within a 5s window to
// prevent render-loop floods, and enriched with:
//   • router_history       — last 10 route changes (from navigation module)
//   • browser_state        — cookies + localStorage (redacted, see browser-state.ts)
//   • trigger              — page_load / click / navigation / api_response / timer
//   • component_stack      — optional, set by React error boundaries
//   • severity             — heuristic (crash → critical, console.warn → low, else medium)

import type { SdkContext } from '../context';
import { getCurrentPath, getRouterHistory } from '../navigation';
import { getRecentNetwork } from '../network';
import { triggerReplayFlush } from '../replay';
import { uuid } from '../util/uuid';
import { collectBrowserState } from './browser-state';
import { nowIso } from '../util/now';

export type ErrorSource = 'js' | 'unhandled' | 'manual' | 'react' | 'console';
export type ErrorTrigger = 'page_load' | 'click' | 'navigation' | 'api_response' | 'timer' | 'unknown';
export type ErrorSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface CaptureOptions {
    severity?: ErrorSeverity;
    isCrash?: boolean;
    tags?: Record<string, string | number | boolean>;
    /** React error boundary forwards componentInfo.componentStack here. */
    componentStack?: string | null;
    /** Mark the source. Defaults to 'manual'; React boundaries pass 'react'. */
    source?: ErrorSource;
}

export interface CaptureMessageOptions {
    severity?: ErrorSeverity;
    tags?: Record<string, string | number | boolean>;
}

interface NormalizedError {
    message: string;
    stack: string | null;
    source: ErrorSource;
    filename?: string | null;
    lineno?: number | null;
    colno?: number | null;
    componentStack?: string | null;
    isCrash?: boolean;
    severity?: ErrorSeverity;
    tags?: Record<string, string | number | boolean>;
    /** False for errors that no HTTP request can have caused (WebSocket
     *  lifecycle errors): no network correlation, no api_response trigger. */
    correlateNetwork?: boolean;
}

/** SDK-internal capture options (console and WebSocket modules). */
export interface InternalCaptureOptions extends CaptureOptions {
    correlateNetwork?: boolean;
}

/** De-dup window: same fingerprint within this period is dropped. */
const DEDUP_MS = 5_000;

/** Window after a network event in which an error is considered "api_response". */
const API_TRIGGER_WINDOW_MS = 500;

/** Window after page load in which errors are considered "page_load". */
const PAGE_LOAD_WINDOW_MS = 2_000;
// A click or route change only caused an error if it came just before it.
// Clicks and navigations are recorded as breadcrumbs automatically, so
// without this window an error ten minutes after the last click would still
// be blamed on that click.
const CRUMB_TRIGGER_WINDOW_MS = 1_000;

const pageLoadedAt = typeof performance !== 'undefined' ? performance.timeOrigin + performance.now() : Date.now();

let teardown: (() => void) | null = null;

// Module-level state so captureException/captureMessage can be called from
// outside the listener closure (i.e. user code after init()).
let activeContext: SdkContext | null = null;
const recentFingerprints = new Map<string, number>();

/** Queue React error boundary data so the next window 'error' picks it up. */
let pendingComponentStack: string | null = null;

export function setPendingComponentStack(stack: string | null): void {
    pendingComponentStack = stack;
}

export function initErrors(ctx: SdkContext): void {
    if (activeContext) return;
    activeContext = ctx;

    // Window listeners only attach when auto-capture is on; the manual API
    // (captureException/captureMessage) works either way as long as init()
    // ran, so users who disable auto-capture can still report by hand.
    if (!ctx.config.captureErrors || typeof window === 'undefined') {
        ctx.logger.debug('error auto-capture disabled; manual capture remains available');
        return;
    }

    const onError = (event: ErrorEvent): void => {
        // Ignore non-Error events (e.g. script load failures with no message).
        if (!event.error && !event.message) return;

        // Defense-in-depth: drop anything originating inside rrweb so a
        // recording bug can't trigger an error → replay → recording loop.
        // The actual fix lives in the rrweb upgrade; this is a safety net.
        const stack = event.error?.stack ?? '';
        if (/(^|\W)rrweb(\W|$)/i.test(stack)) return;

        const e = event.error;
        captureNormalizedError({
            message: e?.message ?? event.message ?? 'Unknown error',
            stack: e?.stack ?? null,
            source: 'js',
            filename: event.filename ?? null,
            lineno: event.lineno ?? null,
            colno: event.colno ?? null,
        });
    };

    const onUnhandled = (event: PromiseRejectionEvent): void => {
        const reason = event.reason;
        let message: string;
        let stack: string | null = null;

        if (reason instanceof Error) {
            message = reason.message;
            stack = reason.stack ?? null;
        } else if (typeof reason === 'string') {
            message = reason;
        } else {
            message = 'Unhandled promise rejection';
            try { message += ': ' + JSON.stringify(reason); } catch {}
        }

        captureNormalizedError({
            message,
            stack,
            source: 'unhandled',
        });
    };

    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onUnhandled);

    teardown = () => {
        window.removeEventListener('error', onError);
        window.removeEventListener('unhandledrejection', onUnhandled);
        teardown = null;
    };

    ctx.logger.debug('error instrumentation installed');
}

export function destroyErrors(): void {
    teardown?.();
    activeContext = null;
    recentFingerprints.clear();
}

// ── Public manual capture API ─────────────────────────────────────────────

/**
 * Manually report a caught error or arbitrary thrown value.
 * Returns the event UUID, or `null` if the SDK isn't initialized or the
 * error was de-duped.
 */
export function captureException(error: unknown, options: InternalCaptureOptions = {}): string | null {
    if (!activeContext) return null;

    let message: string;
    let stack: string | null;

    if (error instanceof Error) {
        message = error.message || error.name || 'Error';
        stack = error.stack ?? null;
    } else if (typeof error === 'string') {
        message = error;
        // Synthesize a stack so fingerprinting/grouping has something to work with.
        stack = new Error(error).stack ?? null;
    } else {
        try { message = JSON.stringify(error); } catch { message = String(error); }
        stack = new Error(message).stack ?? null;
    }

    return captureNormalizedError({
        message,
        stack,
        source: options.source ?? 'manual',
        componentStack: options.componentStack,
        isCrash: options.isCrash,
        severity: options.severity,
        tags: options.tags,
        correlateNetwork: options.correlateNetwork,
    });
}

/**
 * Report an arbitrary message (no Error required). Useful for soft failures
 * — e.g. "payment retry succeeded after 3 attempts" at severity 'low'.
 */
export function captureMessage(message: string, options: CaptureMessageOptions = {}): string | null {
    return captureMessageFrom('manual', message, options);
}

/**
 * Internal: a message captured from console.error / console.warn. Sent with
 * `source: 'console'` so the backend can tell console noise from messages
 * the app reported on purpose.
 */
export function captureConsoleMessage(message: string, severity: ErrorSeverity): string | null {
    return captureMessageFrom('console', message, { severity });
}

function captureMessageFrom(
    source: ErrorSource,
    message: string,
    options: CaptureMessageOptions,
): string | null {
    if (!activeContext) return null;

    return captureNormalizedError({
        message,
        stack: new Error(message).stack ?? null,
        source,
        severity: options.severity ?? 'medium',
        tags: options.tags,
    });
}

// ── Core capture pipeline ─────────────────────────────────────────────────

function isDuplicate(fp: string): boolean {
    const now = Date.now();
    const last = recentFingerprints.get(fp);
    if (last && now - last < DEDUP_MS) return true;
    recentFingerprints.set(fp, now);
    if (recentFingerprints.size > 50) {
        for (const [key, ts] of recentFingerprints) {
            if (now - ts > DEDUP_MS) recentFingerprints.delete(key);
        }
    }
    return false;
}

function captureNormalizedError(err: NormalizedError): string | null {
    const ctx = activeContext;
    if (!ctx) return null;

    const fp = fingerprint(err.message, err.stack);
    if (isDuplicate(fp)) {
        ctx.logger.debug('error de-duped', fp);
        return null;
    }

    const path = getCurrentPath() || (typeof location !== 'undefined' ? location.pathname : '/');
    const snap = ctx.scope.snapshot();
    const eventUuid = uuid();

    const crumbs = ctx.breadcrumbs.list();
    const correlate = err.correlateNetwork !== false;
    const trigger = classifyTrigger(crumbs, correlate);
    const isCrash = err.isCrash ?? detectCrash(err);
    const severity = err.severity ?? classifySeverity(err, isCrash);

    // Per-call tags override scope tags on key conflict.
    const mergedTags = err.tags ? { ...snap.tags, ...err.tags } : snap.tags;

    ctx.capture('/errors', {
        uuid: eventUuid,
        source: err.source,
        message: err.message,
        fingerprint: fp,
        stack_trace: err.stack,
        component_stack: err.componentStack ?? pendingComponentStack,
        trigger,
        is_crash: isCrash,
        // crash_reason is sent only when we KNOW the reason. The DB enum has
        // exactly 3 values (error_boundary, crash_loop, quick_unload); a
        // "manual_crash" fallback caused 500s when manually-captured crashes
        // hit the unknown enum value. Omit when we don't know — is_crash=true
        // alone still tells the backend this was unrecoverable.
        crash_reason: isCrash && (err.source === 'react' || err.componentStack)
            ? 'error_boundary'
            : undefined,
        severity,
        path,
        router_history: getRouterHistory().slice(),
        browser_state: collectBrowserState(extraRedactKeys(ctx)),
        breadcrumbs: crumbs,
        tags: mergedTags,
        // UUID of the failed request that plausibly caused this error, so the
        // backend can link the error to it (the Network tab). Only failed
        // requests: a 200 that finished just before an unrelated error is
        // not its cause. Never for WebSocket errors.
        network_event_uuid: correlate ? correlatedNetworkUuid() : null,
        occurred_at: nowIso(),
    });

    pendingComponentStack = null;
    // Replay priority: errors the app actually threw or reported get an
    // upload even right after a network/click upload. Console warnings get
    // none; console.error and WebSocket errors are ordinary triggers.
    if (!(err.source === 'console' && severity === 'low')) {
        const priority = err.source === 'console' || !correlate ? 'signal' : 'error';
        triggerReplayFlush(ctx, eventUuid, priority);
    }
    ctx.logger.debug('error captured', err.source, err.message);
    return eventUuid;
}

// ── fingerprint ─────────────────────────────────────────────────────────
// Cheap hash of (message + first stack frame) so the backend can group
// duplicate errors. Not cryptographic — just stable grouping.

function fingerprint(message: string, stack: string | null): string {
    const topFrame = stack ? firstFrame(stack) : '';
    const input = message + '\n' + topFrame;
    return simpleHash(input);
}

function firstFrame(stack: string): string {
    const lines = stack.split('\n');
    // Skip the first line (usually the error message itself).
    for (let i = 1; i < lines.length; i++) {
        const line = lines[i]!.trim();
        if (line.length > 0 && line.startsWith('at ')) return line;
    }
    return lines[1]?.trim() ?? '';
}

// FNV-1a 64-bit, computed as two 32-bit halves with BigInt to avoid the
// JS-number 53-bit precision ceiling. Outputs 16 hex chars (64-bit space
// = birthday collision at ~4 billion items, vs the old 32-bit hash's
// ~65K). Synchronous, no crypto dependency, ~5x slower than the prior
// 32-bit hash for typical inputs (a few hundred chars) — negligible
// next to a network round-trip.
function fnv1a64(str: string): string {
    let hash = 0xcbf29ce484222325n;
    const FNV_PRIME = 0x100000001b3n;
    const MASK_64   = 0xffffffffffffffffn;
    for (let i = 0; i < str.length; i++) {
        hash ^= BigInt(str.charCodeAt(i) & 0xff);
        hash = (hash * FNV_PRIME) & MASK_64;
    }
    return hash.toString(16).padStart(16, '0');
}

// Thin alias so the call site in `fingerprint` doesn't need to change.
function simpleHash(str: string): string {
    return fnv1a64(str);
}

// ── context collectors ─────────────────────────────────────────────────

/** Decide what *caused* the error. Heuristics, in priority order:
 *   1. within PAGE_LOAD_WINDOW_MS of timeOrigin → page_load
 *   2. a network event finished within API_TRIGGER_WINDOW_MS → api_response
 *   3. a route change breadcrumb within CRUMB_TRIGGER_WINDOW_MS → navigation
 *   4. a click breadcrumb within CRUMB_TRIGGER_WINDOW_MS → click
 *   5. otherwise → timer (setTimeout / setInterval leftovers) or unknown
 */
function classifyTrigger(
    crumbs: { category: string; timestamp: string }[],
    considerNetwork: boolean,
): ErrorTrigger {
    const nowMs = Date.now();
    if (nowMs - pageLoadedAt < PAGE_LOAD_WINDOW_MS) return 'page_load';

    if (considerNetwork && recentNetworkWithinWindow(nowMs)) return 'api_response';

    for (let i = crumbs.length - 1; i >= 0; i--) {
        const c = crumbs[i]!;
        const at = Date.parse(c.timestamp);
        if (Number.isFinite(at) && nowMs - at > CRUMB_TRIGGER_WINDOW_MS) break;
        if (c.category === 'navigation') return 'navigation';
        if (c.category === 'click')      return 'click';
    }

    return 'unknown';
}

/** The most recent captured network event, if one finished within the
 *  api-trigger window — i.e. the request that plausibly caused this error. */
function recentNetworkWithinWindow(nowMs: number): { eventUuid: string } | null {
    const net = getRecentNetwork();
    if (!net.length) return null;
    const last = net[net.length - 1]!;
    return nowMs - last.finishedAt < API_TRIGGER_WINDOW_MS ? last : null;
}

/** UUID of the failed network event (status 0 or >= 400) that finished most
 *  recently within the trigger window, for the backend to link
 *  error_events.network_event_id → the failing request. Null when no request
 *  failed in the window. */
function correlatedNetworkUuid(): string | null {
    const nowMs = Date.now();
    const net = getRecentNetwork();
    for (let i = net.length - 1; i >= 0; i--) {
        const n = net[i]!;
        if (nowMs - n.finishedAt >= API_TRIGGER_WINDOW_MS) break;
        if (n.status === 0 || n.status >= 400) return n.eventUuid;
    }
    return null;
}

/** Extra sensitive keys from the `redactKeys` option (SDK 1.6.0, C2). Read
 *  defensively: the option is resolved by the config module. */
function extraRedactKeys(ctx: SdkContext): readonly string[] {
    const keys = (ctx.config as { redactKeys?: unknown }).redactKeys;
    return Array.isArray(keys) ? keys.filter((k): k is string => typeof k === 'string') : [];
}
function detectCrash(err: NormalizedError): boolean {
    // React error boundaries forward a componentStack — treat as crash.
    if (err.componentStack ?? pendingComponentStack) return true;
    if (err.source === 'react') return true;
    // Chunk load failures kill the page: webpack ("ChunkLoadError",
    // "Loading chunk 12 failed", "Loading CSS chunk 3 failed") and
    // Turbopack / Next.js ("Failed to load chunk /_next/static/…").
    if (/ChunkLoadError|Loading (CSS )?chunk|Failed to load chunk/i.test(err.message)) return true;
    // Hydration mismatch aborts rendering. Production React builds only say
    // "Minified React error #418/#423/#425" (text/hydration mismatches).
    if (/Hydration failed|Minified React error #(418|423|425)\b/i.test(err.message)) return true;
    return false;
}

function classifySeverity(err: NormalizedError, isCrash: boolean): ErrorSeverity {
    if (isCrash) return 'critical';
    if (err.source === 'unhandled') return 'high';
    return 'medium';
}
