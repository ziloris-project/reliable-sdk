import { eq, ok, run, test } from '../test-support/harness';
import {
    isSensitiveKey,
    luhnValid,
    scrubBody,
    scrubHeaders,
    scrubString,
    scrubUrl,
    setExtraRedactKeys,
    urlTemplate,
} from './index';

const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';

function parsed(body: string | null): unknown {
    return JSON.parse(body ?? 'null');
}

// ── keys ────────────────────────────────────────────────────────────────

test('sensitive key rule', () => {
    for (const k of ['password', 'Password', 'new_passwd', 'passphrase', 'pwd', 'client_secret',
        'accessToken', 'otp', 'Authorization', 'api_key', 'apiKey', 'x-api-key', 'sessionId',
        'cookie', 'signature', 'sig', 'cf-turnstile-response', 'captcha', 'credentials',
        'private_key', 'phone', 'phoneNumbers', 'mobile', 'msisdn', 'ssn', 'cvv', 'cvc',
        'cardNumber', 'card_number', 'iban', 'pin']) {
        ok(isSensitiveKey(k), `${k} should be sensitive`);
    }
    for (const k of ['email', 'name', 'id', 'page', 'pinned', 'design', 'status', 'campaign_id']) {
        ok(!isSensitiveKey(k), `${k} should not be sensitive`);
    }
});

// ── bodies ──────────────────────────────────────────────────────────────

test('JSON login body: password and turnstile redacted, email scrubbed', () => {
    const body = JSON.stringify({
        email: 'jane@example.com',
        password: 'hunter2',
        'cf-turnstile-response': '0.abcDEF123',
        remember: true,
    });
    eq(parsed(scrubBody(body)), {
        email: '[email]',
        password: '[redacted]',
        'cf-turnstile-response': '[redacted]',
        remember: true,
    });
});

test('nested keys: objects and arrays under a sensitive key are redacted whole', () => {
    const body = JSON.stringify({
        user: { profile: { name: 'Ann', credentials: { user: 'a', pass: 'b' } } },
        phones: ['+919876543210', '+919876543211'],
        contacts: [{ name: 'B', phone: '+15550001111' }, { name: 'C', mobile: 123 }],
        auth: null,
    });
    eq(parsed(scrubBody(body)), {
        user: { profile: { name: 'Ann', credentials: '[redacted]' } },
        phones: '[redacted]',
        contacts: [{ name: 'B', phone: '[redacted]' }, { name: 'C', mobile: '[redacted]' }],
        auth: '[redacted]',
    });
});

test('JWT in a non-sensitive field becomes [jwt]', () => {
    eq(parsed(scrubBody(JSON.stringify({ note: `Bearer ${JWT}` }))), { note: 'Bearer [jwt]' });
    eq(scrubString(`x ${JWT} y`), 'x [jwt] y');
});

test('socket.io connect frame with a token', () => {
    eq(scrubBody(`40{"token":"${JWT}"}`), '40{"token":"[redacted]"}');
});

test('socket.io event frames, namespace and ack id', () => {
    eq(scrubBody('42["login",{"password":"hunter2","room":"a"}]'),
        '42["login",{"password":"[redacted]","room":"a"}]');
    eq(scrubBody('42/chat,17["auth",{"sessionToken":"abc"}]'),
        '42/chat,17["auth",{"sessionToken":"[redacted]"}]');
    // Engine.IO v4 long-poll payload: packets joined by \x1e.
    eq(scrubBody(`40{"token":"t1"}\x1e42["m",{"otp":"123456"}]`),
        `40{"token":"[redacted]"}\x1e42["m",{"otp":"[redacted]"}]`);
    // Frames without a JSON part are left alone.
    eq(scrubBody('2'), '2');
    eq(scrubBody('3probe'), '3probe');
});

test('form-encoded body', () => {
    eq(scrubBody('username=ann&password=hunter%202&otp=123456&next=%2Fhome'),
        'username=ann&password=[redacted]&otp=[redacted]&next=%2Fhome');
    eq(scrubBody('email=jane%40example.com&phone=%2B15550001111'),
        'email=[email]&phone=[redacted]');
});

test('JSON that does not parse (cut off) still has key/value pairs redacted', () => {
    const cut = '{"email":"a@b.co","password":"hunter2","items":[1,2,3';
    const out = scrubBody(cut) ?? '';
    ok(!out.includes('hunter2'), 'password leaked from unparsable JSON');
    ok(out.includes('"password":"[redacted]"'), 'password placeholder missing');
});

test('truncation happens after redaction and on a character boundary', () => {
    const body = JSON.stringify({ blob: 'é'.repeat(3000), password: 'hunter2' });
    const out = scrubBody(body) ?? '';
    ok(!out.includes('hunter2'), 'password leaked');
    ok(out.endsWith('…[truncated]'), 'missing truncation marker');
    const head = out.slice(0, -'…[truncated]'.length);
    ok(new TextEncoder().encode(head).length <= 2048, 'over 2048 bytes');
    ok(!head.includes('�'), 'split a multi-byte character');
});

test('plain text body gets value patterns only', () => {
    eq(scrubBody('hello jane@example.com'), 'hello [email]');
    eq(scrubBody(null), null);
});

// ── Luhn vs timestamps ──────────────────────────────────────────────────

test('Luhn check', () => {
    ok(luhnValid('4111111111111111'), 'visa test number');
    ok(luhnValid('378282246310005'), 'amex test number');
    ok(!luhnValid('4111111111111112'), 'bad check digit');
});

test('card numbers redacted only when Luhn-valid', () => {
    eq(scrubString('card 4111 1111 1111 1111 ok'), 'card [cc] ok');
    eq(scrubString('card 4111-1111-1111-1111'), 'card [cc]');
    eq(scrubString('ref 4111111111111112'), 'ref 4111111111111112');
});

test('13-digit millisecond timestamps survive', () => {
    // Real timestamps from Dec 2026 that fail Luhn are kept as-is.
    const ts = ['1765623456789', '1765623456780', '1765623456781'].filter((t) => !luhnValid(t));
    ok(ts.length > 0, 'fixture needs a non-Luhn timestamp');
    for (const t of ts) {
        eq(scrubString(`at=${t}`), `at=${t}`);
        eq(parsed(scrubBody(JSON.stringify({ ts: Number(t), at: t }))), { ts: Number(t), at: t });
    }
});

// ── headers / urls ──────────────────────────────────────────────────────

test('headers', () => {
    eq(scrubHeaders({
        Authorization: 'Bearer x', 'X-CSRF-Token': 'a', 'x-xsrf-token': 'b', 'x-session-token': 'c',
        'x-access-token': 'd', 'x-refresh-token': 'e', 'x-reliable-key': 'pk', 'x-custom-auth': 'f',
        'content-type': 'application/json', 'x-debug': JWT,
    }), {
        Authorization: '[redacted]', 'X-CSRF-Token': '[redacted]', 'x-xsrf-token': '[redacted]',
        'x-session-token': '[redacted]', 'x-access-token': '[redacted]', 'x-refresh-token': '[redacted]',
        'x-reliable-key': '[redacted]', 'x-custom-auth': '[redacted]',
        'content-type': 'application/json', 'x-debug': '[jwt]',
    });
});

test('scrubUrl keeps ws(s) scheme and host', () => {
    eq(scrubUrl('wss://rt.example.com/socket.io/?EIO=4&transport=websocket&token=abc'),
        'wss://rt.example.com/socket.io/?EIO=4&transport=websocket&token=%5Bredacted%5D');
    eq(scrubUrl('/api/x?access_token=1&page=2'), '/api/x?access_token=%5Bredacted%5D&page=2');
    eq(scrubUrl('https://u:p@example.com/a?otp=1'), 'https://example.com/a?otp=%5Bredacted%5D');
});

test('extra redactKeys', () => {
    setExtraRedactKeys(['internalRef', 'x.y']);
    try {
        ok(isSensitiveKey('INTERNALREF_v2'), 'extra key, case-insensitive substring');
        ok(isSensitiveKey('a.x.y'), 'extra key, regex chars escaped');
        ok(!isSensitiveKey('xzy'), 'escaped dot must not match any char');
        eq(parsed(scrubBody('{"internalRef":"v"}')), { internalRef: '[redacted]' });
    } finally {
        setExtraRedactKeys([]);
    }
    ok(!isSensitiveKey('internalRef'), 'reset');
});

// ── urlTemplate ─────────────────────────────────────────────────────────

test('urlTemplate: ids, uuids, hex, prefixed uuids', () => {
    eq(urlTemplate('/users/42/orders/9'), '/users/:id/orders/:id');
    eq(urlTemplate('https://api.example.com/c/550e8400-e29b-41d4-a716-446655440000'), '/c/:uuid');
    eq(urlTemplate('/obj/507f1f77bcf86cd799439011'), '/obj/:hex');
    eq(urlTemplate('/orgs/org_550e8400-e29b-41d4-a716-446655440000/x'), '/orgs/org_:id/x');
});

test('urlTemplate: long tokens collapse, slugs stay', () => {
    eq(urlTemplate('/invite/Xk3pQ9vL2mN8bR4tY7wZ1aC5dE6fG0hJ-K_LmNoPqRs'), '/invite/:token');
    eq(urlTemplate('/reset/a1b2c3d4e5f6g7h8i9j0'), '/reset/:token');
    eq(urlTemplate('/blog/summer-sale-2024-edition'), '/blog/summer-sale-2024-edition');
    eq(urlTemplate('/docs/getting-started-with-reliable'), '/docs/getting-started-with-reliable');
    eq(urlTemplate('/api/v2/notifications'), '/api/v2/notifications');
});

test('urlTemplate: never a query string or fragment', () => {
    eq(urlTemplate('/console/campaigns?_rsc=1x2y3'), '/console/campaigns');
    eq(urlTemplate('https://a.example.com/p/1?q=2#frag'), '/p/:id');
});

test('urlTemplate: ws(s) keeps scheme and host', () => {
    eq(urlTemplate('wss://rt.example.com/socket.io/?EIO=4&transport=websocket'),
        'wss://rt.example.com/socket.io/');
    eq(urlTemplate('ws://localhost:3001/live/42'), 'ws://localhost:3001/live/:id');
});

await run();
