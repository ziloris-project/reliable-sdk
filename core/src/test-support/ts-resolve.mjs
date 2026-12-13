// Module hooks used by register.mjs (tests only). Relative, extensionless
// specifiers resolve to `.ts` files (`x` → `x.ts`, then `x/index.ts`), as
// the bundler does, and `.ts` files are transpiled with the package's own
// `typescript` devDependency (no type checking: `tsc --noEmit` does that).
import { readFile } from 'node:fs/promises';
import ts from 'typescript';

export async function resolve(specifier, context, nextResolve) {
    const relative = specifier.startsWith('./') || specifier.startsWith('../');
    if (!relative || /\.[cm]?[jt]s$/.test(specifier)) return nextResolve(specifier, context);
    for (const candidate of [`${specifier}.ts`, `${specifier}/index.ts`]) {
        try {
            return await nextResolve(candidate, context);
        } catch {
            // try the next form
        }
    }
    return nextResolve(specifier, context);
}

export async function load(url, context, nextLoad) {
    if (!url.startsWith('file:') || !url.endsWith('.ts')) return nextLoad(url, context);
    const source = await readFile(new URL(url), 'utf8');
    const { outputText } = ts.transpileModule(source, {
        fileName: new URL(url).pathname,
        compilerOptions: {
            module: ts.ModuleKind.ESNext,
            target: ts.ScriptTarget.ES2022,
            verbatimModuleSyntax: true,
            sourceMap: false,
        },
    });
    return { format: 'module', source: outputText, shortCircuit: true };
}
