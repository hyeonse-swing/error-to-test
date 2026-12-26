import { execFileSync } from 'node:child_process';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const require = createRequire(import.meta.url);
const distDir = resolve('dist');
const cjsDir = join(distDir, 'cjs');
const compilerPackage = require.resolve('typescript/package.json');
const tscBin = resolve(dirname(compilerPackage), require(compilerPackage).bin.tsc);
const commonJsSources = join(distDir, '.cjs-src');
const commonJsPackage = '{"type":"commonjs"}\n';

await rm(distDir, { recursive: true, force: true });
execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.json'], { stdio: 'inherit' });

// NodeNext uses the nearest package.json to choose each source file's format.
try {
  await cp(resolve('src'), commonJsSources, { recursive: true });
  await writeFile(join(commonJsSources, 'package.json'), commonJsPackage, 'utf8');
  execFileSync(process.execPath, [tscBin, '-p', 'tsconfig.cjs.json'], { stdio: 'inherit' });
} finally {
  await rm(commonJsSources, { recursive: true, force: true });
}
await mkdir(cjsDir, { recursive: true });
await writeFile(join(cjsDir, 'package.json'), commonJsPackage, 'utf8');
