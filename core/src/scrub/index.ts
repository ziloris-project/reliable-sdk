// PII and secrets redaction. Applied to anything that could carry user data
// on its way out: URLs, headers, request/response bodies, free-form strings
// inside payloads. The rules here are a shared contract with the backend's
// ingest-side redaction (reliable-node `src/lib/redact.ts`), which applies
// the same rules again for older SDKs. Keep the two in step.
//
//   • Sensitive KEY (JSON keys, form keys, query params, header names):
//     the value is replaced by "[redacted]", whatever its type.
//   • VALUE patterns, in any remaining string: JWTs → [jwt], emails →
//     [email], card numbers → [cc] (only when the digits pass Luhn, so
//     13-digit millisecond timestamps and long ids are left alone).
//
// False positives are better than leaking credentials.

// ── keys ────────────────────────────────────────────────────────────────

const SENSITIVE_KEY_SOURCE =
    'pass(word|wd|phrase)?|pwd|secret|token|otp|auth|api[-_]?key|session|cookie|signature|sig$'
    + '|turnstile|captcha|credential|private[-_]?key|phone|mobile|msisdn|ssn|cvv|cvc'
    + '|card[-_]?number|iban|pin$';

/**
 * The built-in C1 sensitive-key rule (case-insensitive, unanchored except
 * `sig$` and `pin$`). Does not include `redactKeys`; use `isSensitiveKey`
 * to honour those too.
 */
export const SENSITIVE_KEY_RE = new RegExp(SENSITIVE_KEY_SOURCE, 'i');

let sensitiveKeyRe = SENSITIVE_KEY_RE;

/**
 * Add integrator-supplied sensitive keys (`redactKeys` option) to the
 * built-in list. Each key matches case-insensitively anywhere in a key
 * name, like the built-ins. Called once from config resolution.
 */
export function setExtraRedactKeys(keys: readonly string[]): void {
    const extra = keys
        .filter((k) => typeof k === 'string' && k.trim().length > 0)
        .map((k) => k.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    sensitiveKeyRe = new RegExp(
        extra.length > 0 ? `${SENSITIVE_KEY_SOURCE}|${extra.join('|')}` : SENSITIVE_KEY_SOURCE,
        'i',
    );
}

/** True when a JSON key, form field, query param or header name is sensitive. */
export function isSensitiveKey(key: string): boolean {
    return sensitiveKeyRe.test(key);
}

export const REDACTED = '[redacted]';

// ── value patterns ──────────────────────────────────────────────────────

/** C1 JWT value pattern. Global flag: use with `replace`, or reset
 *  `lastIndex` before `test`/`exec`. */
export const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g;

// Also matches the percent-encoded form (jane%40example.com), which is how
// an email usually appears in a URL's query string.
const EMAIL_RE = /[a-zA-Z0-9._%+-]+(?:@|%40)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/gi;

// 13-19 digit runs with optional single spaces/dashes between digits.
// Candidates only: a run is redacted when its digits pass the Luhn check.
const CC_CANDIDATE_RE = /\b\d(?:[ -]?\d){12,18}\b/g;

/** Luhn checksum over a digits-only string. */
export function luhnValid(digits: string): boolean {
    let sum = 0;
    let double = false;
    for (let i = digits.length - 1; i >= 0; i--) {
        let d = digits.charCodeAt(i) - 48;
        if (d < 0 || d > 9) return false;
        if (double) {
            d *= 2;
            if (d > 9) d -= 9;
        }
        sum += d;
        double = !double;
    }
    return sum % 10 === 0;
}

/** Apply the value patterns (JWT, email, Luhn-valid card numbers) to free text. */
export function scrubString(input: string): string {
    if (!input) return input;
    return input
        .replace(JWT_RE, '[jwt]')
        .replace(EMAIL_RE, '[email]')
        .replace(CC_CANDIDATE_RE, (m) => {
            const digits = m.replace(/[ -]/g, '');
            return digits.length >= 13 && digits.length <= 19 && luhnValid(digits) ? '[cc]' : m;
        });
}

// ── structured values ───────────────────────────────────────────────────

const MAX_DEPTH = 32;

/**
 * Walk a parsed JSON value: values under sensitive keys become
 * "[redacted]" (objects and arrays included), remaining strings get the
 * value patterns. Returns a new value; the input is not mutated.
 */
export function redactValue(value: unknown, depth = 0): unknown {
    if (typeof value === 'string') return scrubString(value);
    if (value === null || typeof value !== 'object') return value;
    if (depth >= MAX_DEPTH) return REDACTED;
    if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = isSensitiveKey(k) ? REDACTED : redactValue(v, depth + 1);
    }
    return out;
}

// ── bodies ──────────────────────────────────────────────────────────────

export const BODY_MAX_BYTES = 2048;

// Above this size a body isn't parsed (cost on the main thread); it goes
// through the raw-text fallback instead, then gets truncated.
const MAX_PARSE_CHARS = 512 * 1024;

// Engine.IO / socket.io frame: packet type digits, optional "/namespace,",
// optional ack id, then the JSON part. e.g. `40{"token":"…"}`,
// `42["event",{…}]`, `42/chat,7["event",{…}]`.
const EIO_FRAME_RE = /^(\d+(?:\/[^,[{]*,)?\d*)([[{][\s\S]*)$/;
// Engine.IO v4 long-polling joins packets with the record separator.
const EIO_RECORD_SEP = '\x1e';

// Loose x-www-form-urlencoded shape: key=value pairs joined by '&', no
// whitespace.
const FORM_RE = /^[^=&\s]+=[^&\s]*(?:&[^=&\s]+=[^&\s]*)*$/;

// Raw-text fallback for JSON that couldn't be parsed (too large, cut off,
// slightly malformed): `"key": <string | scalar>` pairs.
const RAW_JSON_PAIR_RE = /"((?:[^"\\]|\\.){1,200})"(\s*:\s*)("(?:[^"\\]|\\.)*"|[^\s,}\]]+)/g;

function tryParseJson(s: string): { ok: true; value: unknown } | { ok: false } {
    try {
        return { ok: true, value: JSON.parse(s) };
    } catch {
        return { ok: false };
    }
}

function redactJsonText(text: string): string | null {
    if (text.length > MAX_PARSE_CHARS) return null;
    const parsed = tryParseJson(text);
    if (!parsed.ok) return null;
    return JSON.stringify(redactValue(parsed.value));
}

function redactEngineIo(text: string): string | null {
    if (!/^\d/.test(text)) return null;
    const packets = text.split(EIO_RECORD_SEP);
    let changed = false;
    const out = packets.map((packet) => {
        const m = EIO_FRAME_RE.exec(packet);
        if (!m) return packet;
        const json = redactJsonText(m[2]!);
        if (json === null) return packet;
        changed = true;
        return m[1]! + json;
    });
    return changed ? out.join(EIO_RECORD_SEP) : null;
}

function encodeFormPart(s: string): string {
    // Keep our placeholders readable: [redacted] rather than %5Bredacted%5D.
    return encodeURIComponent(s).replace(/%5B/g, '[').replace(/%5D/g, ']');
}

function redactForm(text: string): string | null {
    if (!FORM_RE.test(text)) return null;
    let params: URLSearchParams;
    try {
        params = new URLSearchParams(text);
    } catch {
        return null;
    }
    const parts: string[] = [];
    params.forEach((v, k) => {
        const value = isSensitiveKey(k) ? REDACTED : scrubString(v);
        parts.push(`${encodeFormPart(k)}=${encodeFormPart(value)}`);
    });
    return parts.join('&');
}

function redactRawJsonPairs(text: string): string {
    return text.replace(RAW_JSON_PAIR_RE, (whole, key: string, sep: string) =>
        isSensitiveKey(key) ? `"${key}"${sep}"${REDACTED}"` : whole,
    );
}

/** Cut a string to at most `maxBytes` UTF-8 bytes, on a character boundary. */
export function truncateUtf8(s: string, maxBytes: number): { text: string; truncated: boolean } {
    const bytes = new TextEncoder().encode(s);
    if (bytes.length <= maxBytes) return { text: s, truncated: false };
    let end = maxBytes;
    // Step back off UTF-8 continuation bytes (10xxxxxx).
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
    return { text: new TextDecoder().decode(bytes.subarray(0, end)), truncated: true };
}

/**
 * Redact a request or response body, then cap it at 2 KB.
 *
 * JSON is parsed, walked and re-serialized. Engine.IO / socket.io frames
 * keep their packet prefix and have their JSON part redacted. Form-encoded
 * bodies have sensitive fields redacted. Anything else gets the value
 * patterns (plus a `"key": value` pass for JSON that didn't parse).
 * Truncation happens after redaction, so a cut can never expose a value
 * the parser would have hidden.
 */
export function scrubBody(body: string | null | undefined, maxBytes = BODY_MAX_BYTES): string | null {
    if (body == null) return null;
    const trimmed = body.trim();
    let redacted: string | null = null;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) redacted = redactJsonText(trimmed);
    if (redacted === null) redacted = redactEngineIo(trimmed);
    if (redacted === null) redacted = redactForm(trimmed);
    if (redacted === null) redacted = scrubString(body.includes('":') ? redactRawJsonPairs(body) : body);

    const { text, truncated } = truncateUtf8(redacted, maxBytes);
    return truncated ? `${text}…[truncated]` : text;
}

/** Alias of `scrubBody`, for callers that think of it as body redaction. */
export const redactBody = scrubBody;

// ── URLs, paths, selectors ──────────────────────────────────────────────

// Query params whose *value* we replace with [redacted], on top of every
// param whose name matches the sensitive-key rule.
const SENSITIVE_PARAMS = new Set([
    'token', 'access_token', 'id_token', 'refresh_token',
    'auth', 'authorization', 'password', 'pwd', 'secret',
    'api_key', 'apikey', 'sid', 'session', 'code', 'state',
]);

const ABSOLUTE_URL_RE = /^(?:https?|wss?):\/\//i;

function isSensitiveParam(key: string): boolean {
    return SENSITIVE_PARAMS.has(key.toLowerCase()) || isSensitiveKey(key);
}

/**
 * A page path (pathname + query) safe to send: sensitive query params
 * redacted, and emails or card-shaped numbers anywhere in it replaced. Every
 * path the SDK reports goes through this (see navigation's getCurrentPath).
 */
export function scrubPath(path: string): string {
    if (!path) return path;
    // Scrub before and after: scrubUrl re-encodes the query string, so an
    // email must be caught in whichever form it is in at each step.
    return scrubString(scrubUrl(scrubString(path)));
}

/**
 * A CSS-path-style selector safe to send and to group by: emails and card
 * numbers removed, and UUIDs and long digit runs (user or record ids baked
 * into element ids and classes) collapsed, so `button#delete-8231` and
 * `button#delete-9912` are one element, not two.
 */
export function scrubSelector(selector: string): string {
    if (!selector) return selector;
    return scrubString(selector)
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, ':id')
        .replace(/\d{4,}/g, ':n');
}

/**
 * Sanitize a URL: strip userinfo, redact sensitive query params, apply the
 * value patterns. Input may be absolute (http, https, ws, wss) or relative;
 * output preserves that shape, so a `wss://` URL keeps its scheme and host.
 */
export function scrubUrl(url: string): string {
    try {
        const isRelative = !ABSOLUTE_URL_RE.test(url);
        const u = new URL(url, isRelative ? 'http://_placeholder_/' : undefined);

        u.username = '';
        u.password = '';

        for (const key of Array.from(new Set(u.searchParams.keys()))) {
            if (isSensitiveParam(key)) {
                u.searchParams.set(key, REDACTED);
            }
        }

        const out = isRelative ? `${u.pathname}${u.search}${u.hash}` : u.toString();
        return scrubString(out);
    } catch {
        // Malformed URL — still redact obvious tokens in the raw string as a fallback.
        return scrubString(
            url.replace(/([?&](?:token|access_token|api_key|secret|password|session)=)[^&#]+/gi, `$1${REDACTED}`),
        );
    }
}

const UUID_SEG_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIXED_UUID_SEG_RE = /^(.+?[_-])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Long opaque tokens (invite links, signed ids, base64url blobs). Needs at
 * least 16 url-safe characters and a run of 8+ characters mixing letters
 * and digits, so readable slugs like `summer-sale-2024-edition` stay.
 */
function isTokenSegment(seg: string): boolean {
    if (seg.length < 16 || !/^[A-Za-z0-9_-]+$/.test(seg)) return false;
    return seg.split(/[-_]/).some((part) =>
        part.length >= 8 && /[A-Za-z]/.test(part) && /\d/.test(part),
    );
}

function templateSegment(seg: string): string {
    if (!seg) return seg;
    if (/^\d+$/.test(seg)) return ':id';
    if (UUID_SEG_RE.test(seg)) return ':uuid';
    const prefixed = PREFIXED_UUID_SEG_RE.exec(seg);
    if (prefixed) return `${prefixed[1]}:id`;
    if (/^[0-9a-f]{24,}$/i.test(seg)) return ':hex';
    if (isTokenSegment(seg)) return ':token';
    return seg;
}

/**
 * Group-by key for a request URL. Numeric, UUID, long hex and long token
 * path segments collapse (`/users/42` and `/users/99` → `/users/:id`), the
 * query string and fragment are dropped. http(s) and relative URLs give the
 * path only; ws(s) URLs keep scheme and host (`wss://host/socket.io/`).
 */
export function urlTemplate(url: string): string {
    try {
        const isRelative = !ABSOLUTE_URL_RE.test(url);
        const u = new URL(url, isRelative ? 'http://_placeholder_/' : undefined);
        const path = u.pathname.split('/').map(templateSegment).join('/');
        if (u.protocol === 'ws:' || u.protocol === 'wss:') {
            return `${u.protocol}//${u.host}${path}`;
        }
        return path;
    } catch {
        return url.split(/[?#]/)[0] ?? url;
    }
}

// ── headers ─────────────────────────────────────────────────────────────

const SENSITIVE_HEADERS = new Set([
    'authorization',
    'cookie',
    'set-cookie',
    'proxy-authorization',
    'x-api-key',
    'x-auth-token',
    'x-reliable-key',
    'x-csrf-token',
    'x-xsrf-token',
    'x-session-token',
    'x-access-token',
    'x-refresh-token',
    'x-file-name',
]);

/**
 * Redact values of sensitive headers (deny-list, or a name matching the
 * sensitive-key rule; case-insensitive). Other values get the value patterns.
 */
export function scrubHeaders(headers: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        out[k] = SENSITIVE_HEADERS.has(k.toLowerCase()) || isSensitiveKey(k)
            ? REDACTED
            : scrubString(String(v));
    }
    return out;
}
