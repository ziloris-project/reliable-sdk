// Config resolution. User-facing `ReliableConfig` is loose and forgiving;
// `ResolvedConfig` is the strict, fully-populated shape the rest of the SDK
// consumes. Validation happens once at init() — we want to fail loud if the
// integrator forgot the public key, not silently send events to nowhere.

import type { CaptureRequestBodies, ReliableConfig } from '../types';
import { setExtraRedactKeys } from '../scrub';

export interface ResolvedConfig {
    publicKey: string;
    endpoint: string;
    sampleRate: number;
    debug: boolean;
    beforeSend: (event: Record<string, unknown>) => Record<string, unknown> | null;
    captureVitals: boolean;
    captureErrors: boolean;
    captureNetwork: boolean;
    captureClicks: boolean;
    captureNavigation: boolean;
    captureAllRequests: boolean;
    captureReplay: boolean;
    captureConsole: boolean;
    captureWebSockets: boolean;
    captureRequestBodies: CaptureRequestBodies;
    ignoreUrls: ReadonlyArray<string | RegExp>;
    redactKeys: readonly string[];
    release: string | null;
}

const DEFAULT_ENDPOINT = 'https://reliablebackend.ziloris.com/api/v1/ingest';

export function resolveConfig(input: ReliableConfig): ResolvedConfig {
    if (!input || typeof input !== 'object') {
        throw new Error('[reliable] init() requires a config object.');
    }
    if (typeof input.publicKey !== 'string' || input.publicKey.length === 0) {
        throw new Error('[reliable] init() requires a non-empty publicKey.');
    }
    if (!input.publicKey.startsWith('pk_')) {
        throw new Error('[reliable] publicKey must start with "pk_". Copy it from your project settings.');
    }

    const sampleRate =
        typeof input.sampleRate === 'number' && Number.isFinite(input.sampleRate)
            ? clamp(input.sampleRate, 0, 100)
            : 100;

    const endpoint = (input.endpoint ?? DEFAULT_ENDPOINT).replace(/\/+$/, '');

    const captureRequestBodies: CaptureRequestBodies =
        input.captureRequestBodies === 'all' || input.captureRequestBodies === 'none'
            ? input.captureRequestBodies
            : 'failures';

    const ignoreUrls = Array.isArray(input.ignoreUrls)
        ? input.ignoreUrls.filter((p): p is string | RegExp =>
            (typeof p === 'string' && p.length > 0) || p instanceof RegExp)
        : [];

    const redactKeys = Array.isArray(input.redactKeys)
        ? input.redactKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        : [];
    // Redaction is module-level (scrub is used from many places), so the
    // extra keys are installed here, once, when the config is resolved.
    setExtraRedactKeys(redactKeys);

    return Object.freeze<ResolvedConfig>({
        publicKey:          input.publicKey,
        endpoint,
        sampleRate,
        debug:              input.debug ?? false,
        beforeSend:         input.beforeSend ?? ((e) => e),
        captureVitals:      input.captureVitals ?? true,
        captureErrors:      input.captureErrors ?? true,
        captureNetwork:     input.captureNetwork ?? true,
        captureClicks:      input.captureClicks ?? true,
        captureNavigation:  input.captureNavigation ?? true,
        captureAllRequests: input.captureAllRequests ?? true,
        captureReplay:      input.captureReplay ?? true,
        captureConsole:     input.captureConsole ?? true,
        captureWebSockets:  input.captureWebSockets ?? true,
        captureRequestBodies,
        ignoreUrls:         Object.freeze(ignoreUrls),
        redactKeys:         Object.freeze(redactKeys),
        release:            input.release?.trim() || null,
    });
}

/**
 * True when a request URL matches one of the `ignoreUrls` patterns. A
 * string matches as a substring of the URL (as written, or resolved
 * against the page); a RegExp is tested against both forms.
 */
export function isIgnoredUrl(config: Pick<ResolvedConfig, 'ignoreUrls'>, url: string): boolean {
    if (config.ignoreUrls.length === 0) return false;
    let absolute = url;
    try {
        if (typeof location !== 'undefined') absolute = new URL(url, location.href).href;
    } catch { /* keep the raw form */ }
    for (const pattern of config.ignoreUrls) {
        if (typeof pattern === 'string') {
            if (url.includes(pattern) || absolute.includes(pattern)) return true;
        } else {
            // A /g or /y RegExp keeps state between test() calls.
            pattern.lastIndex = 0;
            if (pattern.test(url)) return true;
            pattern.lastIndex = 0;
            if (absolute !== url && pattern.test(absolute)) return true;
        }
    }
    return false;
}

function clamp(n: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, n));
}
