// browser_state: what document.cookie and localStorage hold when an error
// happens, made safe to send.
//
// Redaction follows the shared rules (C1) that the network scrubber and the
// ingest side apply too:
//   • a sensitive KEY (cookie name, localStorage key, or any JSON key inside a
//     JSON value) has its whole value replaced with "[redacted]";
//   • remaining strings get the value patterns: JWT → [jwt], then emails and
//     card numbers through scrubString.
// On top of C1, cookies that are session identifiers or signed payloads by
// convention (fbsr_*, connect.sid, PHPSESSID, __Host-/__Secure- …) are
// redacted by name, and a value that is one long opaque token is redacted
// whatever its key is called: that is what session ids and signed cookies
// look like, and a debugging view loses nothing by not showing them.

import { scrubString } from '../scrub';

/** C1 sensitive-key pattern (case-insensitive). Keep identical to the
 *  network scrubber and reliable-node's src/lib/redact.ts. */
export const SENSITIVE_KEY_RE =
    /pass(word|wd|phrase)?|pwd|secret|token|otp|auth|api[-_]?key|session|cookie|signature|sig$|turnstile|captcha|credential|private[-_]?key|phone|mobile|msisdn|ssn|cvv|cvc|card[-_]?number|iban|pin$/i;

/** Cookie / storage names that carry a session id or a signed payload. */
const SIGNED_NAME_RE =
    /^fbsr_|^fbs_|^__host-|^__secure-|sess(id)?$|^sid$|[._-]sid$|^jsessionid$|^phpsessid$|^asp\.net_sessionid$|csrf|xsrf|jwt|bearer/i;

const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;

/** One opaque token: 32+ chars of base64/base64url/hex/percent-encoding with
 *  letters and digits mixed (a signed cookie, a session id). UUIDs are ids,
 *  not secrets, and stay. */
const OPAQUE_RE = /^[A-Za-z0-9_\-+/=.%]{32,}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REDACTED = '[redacted]';

/** Value truncation — stops mega-tokens from bloating payloads. */
const STATE_VALUE_MAX = 200;
/** Don't parse and walk huge JSON blobs; they get truncated anyway. */
const JSON_PARSE_MAX = 64 * 1024;
const WALK_DEPTH_MAX = 8;

export interface BrowserState {
    cookies: Record<string, string>;
    localStorage: Record<string, string>;
}

function isSensitiveKey(key: string, extraKeys: readonly string[]): boolean {
    if (SENSITIVE_KEY_RE.test(key)) return true;
    if (extraKeys.length === 0) return false;
    const k = key.toLowerCase();
    return extraKeys.some((x) => x && k.includes(x.toLowerCase()));
}

function looksOpaque(value: string): boolean {
    const v = value.trim();
    if (!OPAQUE_RE.test(v) || UUID_RE.test(v)) return false;
    return /[A-Za-z]/.test(v) && /\d/.test(v);
}

/** C1 value patterns on a free string. */
export function scrubValueString(value: string): string {
    if (!value) return value;
    return scrubString(value.replace(JWT_RE, '[jwt]'));
}

function walk(node: unknown, extraKeys: readonly string[], depth: number): unknown {
    if (typeof node === 'string') {
        return looksOpaque(node) ? REDACTED : scrubValueString(node);
    }
    if (node === null || typeof node !== 'object') return node;
    if (depth >= WALK_DEPTH_MAX) return REDACTED;
    if (Array.isArray(node)) return node.map((v) => walk(v, extraKeys, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        out[k] = isSensitiveKey(k, extraKeys) ? REDACTED : walk(v, extraKeys, depth + 1);
    }
    return out;
}

function truncate(s: string): string {
    return s.length > STATE_VALUE_MAX ? s.slice(0, STATE_VALUE_MAX) + '…' : s;
}

/** Redact one cookie or localStorage entry. Exported for tests. */
export function redactStateValue(key: string, value: string, extraKeys: readonly string[] = []): string {
    if (isSensitiveKey(key, extraKeys) || SIGNED_NAME_RE.test(key)) return REDACTED;

    // JSON values (persisted stores, cached API responses): redact keys
    // inside them, not just the top-level name.
    const t = value.trim();
    if ((t.startsWith('{') || t.startsWith('[')) && t.length <= JSON_PARSE_MAX) {
        try {
            const parsed: unknown = JSON.parse(t);
            return truncate(JSON.stringify(walk(parsed, extraKeys, 0)));
        } catch { /* not JSON after all — fall through */ }
    }

    // Cookie values are often percent-encoded JSON or tokens.
    if (looksOpaque(t)) return REDACTED;
    return truncate(scrubValueString(value));
}

/** Snapshot document.cookie and localStorage, redacted. */
export function collectBrowserState(extraKeys: readonly string[] = []): BrowserState {
    const cookies: Record<string, string> = {};
    const ls: Record<string, string> = {};

    try {
        if (typeof document !== 'undefined' && document.cookie) {
            for (const pair of document.cookie.split(';')) {
                const idx = pair.indexOf('=');
                if (idx < 0) continue;
                const k = pair.slice(0, idx).trim();
                const v = pair.slice(idx + 1).trim();
                if (k) cookies[k] = redactStateValue(k, v, extraKeys);
            }
        }
    } catch { /* third-party cookies can throw access errors */ }

    try {
        if (typeof localStorage !== 'undefined') {
            for (let i = 0; i < localStorage.length; i++) {
                const k = localStorage.key(i);
                if (!k) continue;
                const v = localStorage.getItem(k) ?? '';
                ls[k] = redactStateValue(k, v, extraKeys);
            }
        }
    } catch { /* partitioned storage can throw */ }

    return { cookies, localStorage: ls };
}
