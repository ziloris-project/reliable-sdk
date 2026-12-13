import { eq, ok, run, test } from '../test-support/harness';
import { resolveConfig } from '../config';
import { createTransport } from './index';
import type { Logger } from '../util/log';

interface Call { path: string; keepalive: boolean; at: number }

const config = resolveConfig({ publicKey: 'pk_test', endpoint: 'https://ingest.example.com/api/v1/ingest' });
const logger: Logger = { debug() {}, warn() {}, error() {} };

let calls: Call[] = [];
let releases: Array<() => void> = [];
let tick = 0;

// fetch stub: records the call synchronously, resolves only when released.
(globalThis as { fetch: unknown }).fetch = (url: string, init: RequestInit) => {
    calls.push({ path: url.replace(config.endpoint, ''), keepalive: Boolean(init.keepalive), at: tick++ });
    return new Promise<Response>((resolve) => {
        releases.push(() => resolve(new Response('{"data":{}}', { status: 200 })));
    });
};

function batch(t: ReturnType<typeof createTransport>): void {
    t.enqueue({ path: '/sessions', payload: { uuid: 's1' } });
    t.enqueue({ path: '/navigation', payload: { session_uuid: 's1', uuid: 'n1' } });
    t.enqueue({ path: '/vitals', payload: { session_uuid: 's1', uuid: 'v1' } });
}

async function settle(): Promise<void> {
    for (let i = 0; i < 20; i++) await Promise.resolve();
}

test('unloading: every request starts synchronously, sessions first, all keepalive', () => {
    calls = []; releases = [];
    const t = createTransport({ config, logger, isSampled: () => true });
    batch(t);
    void t.flush({ unloading: true });
    // Nothing has resolved yet, yet all three requests are already in flight.
    eq(calls.map((c) => c.path), ['/sessions', '/navigation', '/vitals']);
    ok(calls.every((c) => c.keepalive), 'all keepalive');
    releases.forEach((r) => r());
});

test('not unloading: children wait for /sessions', async () => {
    calls = []; releases = [];
    const t = createTransport({ config, logger, isSampled: () => true });
    batch(t);
    const done = t.flush();
    await settle();
    eq(calls.map((c) => c.path), ['/sessions']);
    ok(calls.every((c) => !c.keepalive), 'no keepalive outside unload');
    releases.shift()!();
    await settle();
    eq(calls.map((c) => c.path), ['/sessions', '/navigation', '/vitals']);
    releases.forEach((r) => r());
    await done;
});

test('unloading: keepalive budget (48 KB in flight) is respected', () => {
    calls = []; releases = [];
    const t = createTransport({ config, logger, isSampled: () => true });
    const big = 'x'.repeat(20 * 1024);
    for (let i = 0; i < 4; i++) t.enqueue({ path: '/errors', payload: { session_uuid: 's1', big } });
    void t.flush({ unloading: true });
    eq(calls.map((c) => c.keepalive), [true, true, false, false]);
    releases.forEach((r) => r());
});

await run();
