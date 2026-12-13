// Minimal test harness for `node --test` files. Kept free of Node type
// imports so `tsc --noEmit` checks the tests with the package's DOM/ES
// libs only. A failing test throws and the file exits non-zero, which
// `node --test` reports as a failure.

type TestFn = () => void | Promise<void>;
const tests: Array<{ name: string; fn: TestFn }> = [];

export function test(name: string, fn: TestFn): void {
    tests.push({ name, fn });
}

export function eq(actual: unknown, expected: unknown, label = ''): void {
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a !== e) throw new Error(`${label ? label + ': ' : ''}expected ${e}, got ${a}`);
}

export function ok(cond: unknown, label: string): void {
    if (!cond) throw new Error(`assertion failed: ${label}`);
}

/** Run the registered tests in order; rejects after reporting if any failed. */
export async function run(): Promise<void> {
    let failed = 0;
    for (const t of tests) {
        try {
            await t.fn();
            console.log(`ok - ${t.name}`);
        } catch (err) {
            failed++;
            console.log(`not ok - ${t.name}\n  ${(err as Error).message}`);
        }
    }
    console.log(`# ${tests.length - failed}/${tests.length} passed`);
    if (failed > 0) throw new Error(`${failed} test(s) failed`);
}
