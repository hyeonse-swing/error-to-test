import { execFileSync } from 'node:child_process';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const distDir = resolve('dist');
const cjsDir = join(distDir, 'cjs');
const tscBin = require.resolve('typescript/bin/tsc');

await rm(distDir, { recursive: true, force: true });
execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.json'], { stdio: 'inherit' });
execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.cjs.json'], { stdio: 'inherit' });
await mkdir(cjsDir, { recursive: true });
await writeFile(join(cjsDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
