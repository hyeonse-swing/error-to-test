import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const [major, minor] = process.versions.node.split('.').map(Number);
const needsStripFlag = major === 22 && minor < 18;
const files = readdirSync('tests')
  .filter(name => name.endsWith('.test.ts'))
  .sort()
  .map(name => join('tests', name));

const env = { ...process.env };
const extra = needsStripFlag
  ? '--experimental-strip-types --disable-warning=ExperimentalWarning'
  : '--disable-warning=ExperimentalWarning';
env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${extra}` : extra;

const result = spawnSync(process.execPath, ['--test', ...files], {
  stdio: 'inherit',
  env,
});

if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
