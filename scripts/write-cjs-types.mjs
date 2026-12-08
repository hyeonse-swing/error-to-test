import { copyFile, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

const distDir = resolve('dist');
const cjsDir = join(distDir, 'cjs');

async function copyDeclarations(source, target) {
  const entries = await readdir(source, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = join(source, entry.name);
    if (sourcePath === cjsDir) continue;
    const targetPath = join(target, entry.name);
    if (entry.isDirectory()) {
      await copyDeclarations(sourcePath, targetPath);
    } else if (entry.isFile() && entry.name.endsWith('.d.ts')) {
      await mkdir(target, { recursive: true });
      await copyFile(sourcePath, targetPath);
    }
  }
}

await rm(cjsDir, { recursive: true, force: true });
await mkdir(cjsDir, { recursive: true });
await copyDeclarations(distDir, cjsDir);
await writeFile(join(cjsDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
