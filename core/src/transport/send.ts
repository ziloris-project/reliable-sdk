// Single-event delivery. Called in parallel by the transport on flush.
//
// We use `fetch` with `keepalive: true` on unload instead of `sendBeacon`
// because keepalive survives unload, accepts real headers (so we can send
// `x-reliable-key`), and avoids sendBeacon's 64KB-per-blob budget ambiguity.
// Browsers that lack keepalive fall back to a best-effort fetch that may or
// may not survive — better than silently dropping.
//
// Browsers cap the bodies of in-flight keepalive requests at 64 KB per
// page and reject a keepalive fetch past that. We track what we have in
// flight and send a request without keepalive when it wouldn't fit, rather
// than lose it.
//
// Retries: a single 500ms-delayed retry on network error or 5xx. We don't
// retry 4xx — if the payload is malformed, a retry won't fix it.

import type { ResolvedConfig } from '../config';
import type { OutboundEvent } from './queue';

export interface SendOptions {
    /** Page is unloading — use keepalive and accept best-effort. */
    unloading?: boolean;
}

// Below the browsers' 64 KB, leaving room for anything else on the page
// that uses keepalive (analytics beacons).
const KEEPALIVE_BUDGET_BYTES = 48 * 1024;
let keepaliveInFlight = 0;

/** Resolves to the final response (null on a network error or unserialisable payload). */
export async function sendEvent(
    config: ResolvedConfig,
    event: OutboundEvent,
    opts: SendOptions = {},
): Promise<Response | null> {
    const url = `${config.endpoint}${event.path}`;
    const body = safeStringify(event.payload);
    if (body === null) return null;

    const size = byteLength(body);

    const attempt = async (): Promise<Response | null> => {
        const keepalive = Boolean(opts.unloading)
            && keepaliveInFlight + size <= KEEPALIVE_BUDGET_BYTES;
        if (keepalive) keepaliveInFlight += size;
        try {
            return await fetch(url, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-reliable-key': config.publicKey,
                },
                body,
                keepalive,
                credentials: 'omit',
                mode: 'cors',
            });
        } catch {
            return null;
        } finally {
            if (keepalive) keepaliveInFlight -= size;
        }
    };

    let res = await attempt();
    if (shouldRetry(res) && !opts.unloading) {
        await delay(500);
        res = await attempt();
    }
    return res;
}

function shouldRetry(res: Response | null): boolean {
    if (res === null) return true;
    return res.status >= 500 && res.status < 600;
}

function byteLength(s: string): number {
    try { return new TextEncoder().encode(s).length; } catch { return s.length; }
}

function delay(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
}

function safeStringify(value: unknown): string | null {
    try {
        return JSON.stringify(value);
    } catch {
        return null;
    }
}
