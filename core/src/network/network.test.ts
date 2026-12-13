import { eq, ok, run, test } from '../test-support/harness';
import { resolveConfig } from '../config';
import type { ReliableConfig } from '../types';
import type { SdkContext } from '../context';

// Minimal browser globals: fetch is patched on `window`, timing read from
// `performance` (whose clock is frozen at 1000), paths from `location`.
const g = globalThis as Record<string, unknown>;
const resources: Array<Partial<PerformanceResourceTiming>> = [];
let nextStatus = 200;
g.location = new URL('https://app.example.com/console');
g.window = g;
g.XMLHttpRequest = class { };
g.performance = {
    now: () => 1000,
    getEntriesByType: () => resources,
};
g.fetch = async () => new Response(nextStatus >= 400 ? '{"error":"bad","token":"t"}' : 'ok', { status: nextStatus });

const { initNetwork, destroyNetwork } = await import('./index');

const sent: Array<Record<string, unknown>> = [];
function start(extra: Partial<ReliableConfig> = {}): void {
    destroyNetwork();
    sent.length = 0;
    const config = resolveConfig({ publicKey: 'pk_test', captureReplay: false, ...extra });
    const ctx = {
        config,
        logger: { debug() {}, warn() {}, error() {} },
        capture: (_path: string, payload: Record<string, unknown>) => { sent.push(payload); },
    } as unknown as SdkContext;
    initNetwork(ctx);
}

const LOGIN = JSON.stringify({ email: 'a@b.co', password: 'hunter2' });

test('default: request body only on failures, redacted', async () => {
    start();
    nextStatus = 200;
    await fetch('/api/login', { method: 'POST', body: LOGIN });
    nextStatus = 401;
    await fetch('/api/login', { method: 'POST', body: LOGIN });
    eq(sent.length, 2);
    eq(sent[0]!.request_body, null, 'success: no body');
    eq(sent[0]!.request_size, LOGIN.length, 'size still reported');
    eq(JSON.parse(sent[1]!.request_body as string), { email: '[email]', password: '[redacted]' });
    eq(JSON.parse(sent[1]!.response_body as string), { error: 'bad', token: '[redacted]' });
});

test("captureRequestBodies: 'all' and 'none'", async () => {
    start({ captureRequestBodies: 'all' });
    nextStatus = 200;
    await fetch('/api/login', { method: 'POST', body: LOGIN });
    eq(JSON.parse(sent[0]!.request_body as string).password, '[redacted]');
    start({ captureRequestBodies: 'none' });
    nextStatus = 500;
    await fetch('/api/login', { method: 'POST', body: LOGIN });
    eq(sent[0]!.request_body, null);
    ok(sent[0]!.response_body !== null, 'response body of a failure still sent');
});

test('ignoreUrls: not captured at all', async () => {
    start({ ignoreUrls: ['/api/poll', /cdn-cgi/] });
    nextStatus = 500;
    await fetch('/api/poll?x=1');
    await fetch('https://app.example.com/cdn-cgi/rum');
    await fetch('/api/other');
    eq(sent.map((e) => e.url_template), ['/api/other']);
});

test('timing: matched on the absolute URL; nulls without Timing-Allow-Origin', async () => {
    start();
    nextStatus = 200;
    resources.length = 0;
    resources.push({
        name: 'https://app.example.com/api/a', startTime: 1000, requestStart: 1005, responseStart: 1020,
        responseEnd: 1040, domainLookupStart: 1000, domainLookupEnd: 1000, connectStart: 1000, connectEnd: 1000,
    });
    await fetch('/api/a');
    eq([sent[0]!.ttfb_ms, sent[0]!.download_ms], [15, 20]);
    resources.length = 0;
    resources.push({
        name: 'https://api.other.com/b', startTime: 1000, requestStart: 0, responseStart: 0,
        responseEnd: 1040, domainLookupStart: 0, domainLookupEnd: 0, connectStart: 0, connectEnd: 0,
    });
    await fetch('https://api.other.com/b');
    eq([sent[1]!.dns_ms, sent[1]!.connect_ms, sent[1]!.ttfb_ms, sent[1]!.download_ms], [null, null, null, null]);
});

test('url_template has no query and collapses tokens', async () => {
    start();
    nextStatus = 200;
    await fetch('/invite/Xk3pQ9vL2mN8bR4tY7wZ1aC5dE6fG0hJ-K_LmNoPqRs?ref=mail');
    eq(sent[0]!.url_template, '/invite/:token');
});

await run();
destroyNetwork();
