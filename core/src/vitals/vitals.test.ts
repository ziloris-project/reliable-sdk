import { ok, run, test } from '../test-support/harness';
import { isPlausibleVital } from './index';

test('time metrics: finite, non-negative, at most 10 minutes', () => {
    ok(isPlausibleVital('lcp', 2500), 'normal LCP');
    ok(isPlausibleVital('ttfb', 0), 'zero TTFB');
    ok(isPlausibleVital('fcp', 600_000), '10 min boundary');
    ok(!isPlausibleVital('fcp', 4_300_000), 'FCP 4.3M ms (seen in production)');
    ok(!isPlausibleVital('inp', Number.NaN), 'NaN');
    ok(!isPlausibleVital('lcp', Number.POSITIVE_INFINITY), 'Infinity');
    ok(!isPlausibleVital('ttfb', -5), 'negative');
});

test('CLS: at most 10', () => {
    ok(isPlausibleVital('cls', 0.12), 'normal CLS');
    ok(isPlausibleVital('cls', 10), 'boundary');
    ok(!isPlausibleVital('cls', 500), 'absurd CLS');
});

await run();
