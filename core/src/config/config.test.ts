import { eq, ok, run, test } from '../test-support/harness';
import { isIgnoredUrl, resolveConfig } from './index';
import { isSensitiveKey, setExtraRedactKeys } from '../scrub';

test('C2 defaults', () => {
    const c = resolveConfig({ publicKey: 'pk_test' });
    eq(c.captureRequestBodies, 'failures');
    eq(c.captureAllRequests, true);
    eq(c.ignoreUrls.length, 0);
    eq(c.redactKeys, []);
});

test('captureRequestBodies accepts only the three values', () => {
    eq(resolveConfig({ publicKey: 'pk_test', captureRequestBodies: 'all' }).captureRequestBodies, 'all');
    eq(resolveConfig({ publicKey: 'pk_test', captureRequestBodies: 'none' }).captureRequestBodies, 'none');
    const bogus = { publicKey: 'pk_test', captureRequestBodies: 'everything' } as unknown as Parameters<typeof resolveConfig>[0];
    eq(resolveConfig(bogus).captureRequestBodies, 'failures');
});

test('ignoreUrls: substring and RegExp (including /g state)', () => {
    const c = resolveConfig({ publicKey: 'pk_test', ignoreUrls: ['/_next/data', /\/health$/g, ''] });
    eq(c.ignoreUrls.length, 2, 'empty string dropped');
    ok(isIgnoredUrl(c, '/_next/data/abc/page.json'), 'substring');
    ok(isIgnoredUrl(c, 'https://api.example.com/health'), 'regexp 1st');
    ok(isIgnoredUrl(c, 'https://api.example.com/health'), 'regexp 2nd (lastIndex reset)');
    ok(!isIgnoredUrl(c, 'https://api.example.com/healthz'), 'no match');
});

test('redactKeys are installed into the redaction rules', () => {
    resolveConfig({ publicKey: 'pk_test', redactKeys: ['customerRef', 42 as unknown as string] });
    ok(isSensitiveKey('customerRef'), 'extra key active');
    setExtraRedactKeys([]);
});

await run();
