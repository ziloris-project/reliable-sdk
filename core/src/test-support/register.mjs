// Test-only: lets `node --test` run the TypeScript sources directly. See
// ts-resolve.mjs for the resolve and load hooks.
import { register } from 'node:module';

register('./ts-resolve.mjs', import.meta.url);
