import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = fileURLToPath(new URL('../', import.meta.url));
const cliPath = join(root, 'bin/error-to-test.mjs');

export async function startReviewCli(args, { executable = cliPath, cwd = root } = {}) {
  const child = spawn(process.execPath, [executable, 'review', ...args], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && child.exitCode === null) {
    const match = stdout.match(/^Open the local review:\s+(http:\/\/127\.0\.0\.1:\d+)\/?$/m);
    if (match) {
      return {
        origin: match[1],
        stop: async () => {
          if (child.exitCode !== null || child.signalCode !== null) return;
          const exited = new Promise(done => child.once('exit', done));
          child.kill('SIGTERM');
          const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
          await exited;
          clearTimeout(force);
        },
      };
    }
    await delay(50);
  }
  if (child.exitCode === null) child.kill('SIGKILL');
  throw new Error(`Review server did not start.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
}

export async function createReviewFixture(temp) {
  const baseEvent = {
    schemaVersion: 1,
    project: 'review-demo',
    environment: 'staging',
    release: '2026.12.10',
    sdkVersion: '0.2.18',
    occurredAt: '2026-12-10T01:00:00Z',
    sequence: 1,
    elapsedMs: 12,
    runtime: 'browser',
  };
  const events = [
    {
      ...baseEvent,
      eventId: 'evt-js-1',
      viewId: 'view-1',
      type: 'javascript',
      name: 'TypeError',
      message: 'TypeError: Cannot read properties of undefined (reading "label")',
      page: '/items',
      stack: 'TypeError: Cannot read properties of undefined\n    at renderItem (/app/items.js:42:11)',
    },
    {
      ...baseEvent,
      eventId: 'evt-js-2',
      viewId: 'view-2',
      type: 'javascript',
      name: 'TypeError',
      message: 'TypeError: Cannot read properties of undefined (reading "label")',
      page: '/items',
      stack: 'TypeError: Cannot read properties of undefined\n    at renderItem (/app/items.js:42:11)',
    },
    {
      ...baseEvent,
      eventId: 'evt-js-3',
      viewId: 'view-3',
      type: 'javascript',
      name: 'TypeError',
      message: 'TypeError: Cannot read properties of undefined (reading "label")',
      page: '/items',
      stack: 'TypeError: Cannot read properties of undefined\n    at renderItem (/app/items.js:42:11)',
    },
    {
      ...baseEvent,
      eventId: 'evt-net-1',
      viewId: 'view-4',
      type: 'network',
      name: 'HttpError',
      message: 'GET /api/items failed with 503',
      page: '/items',
      network: { method: 'GET', url: '/api/items', status: 503, durationMs: 220 },
    },
    {
      ...baseEvent,
      eventId: 'evt-net-2',
      viewId: 'view-5',
      type: 'network',
      name: 'HttpError',
      message: 'GET /api/items failed with 503',
      page: '/items',
      network: { method: 'GET', url: '/api/items', status: 503, durationMs: 245 },
    },
    {
      ...baseEvent,
      eventId: 'evt-unselected-1',
      viewId: 'view-6',
      type: 'javascript',
      name: 'ReferenceError',
      message: 'ReferenceError: bannerState is not defined',
      page: '/banner',
      stack: 'ReferenceError: bannerState is not defined\n    at mountBanner (/app/banner.js:18:5)',
    },
  ];

  const inputFile = join(temp, 'errors.json');
  const bundleDir = join(temp, 'bundle');
  const reviewOut1 = join(temp, 'review-session-1');
  const reviewOut2 = join(temp, 'review-session-2');
  await writeFile(inputFile, JSON.stringify({ schemaVersion: 1, events }, null, 2));

  execFileSync(process.execPath, [cliPath, 'analyze', '--input', inputFile, '--top', '2', '--out', bundleDir], {
    cwd: root,
    stdio: 'pipe',
    timeout: 30_000,
  });

  const analysis = JSON.parse(await readFile(join(bundleDir, 'analysis.json'), 'utf8'));
  assert.equal(analysis.groups.length, 3, 'Fixture should produce 3 observed error groups.');
  assert.equal(analysis.candidates.length, 2, 'Fixture should select top 2 candidates.');
  const unselectedGroup = analysis.groups.find(group => group.eventIds.includes('evt-unselected-1'));
  const firstSelectedGroup = analysis.groups.find(group => group.eventIds.includes('evt-js-1'));
  const secondSelectedGroup = analysis.groups.find(group => group.eventIds.includes('evt-net-1'));
  assert.ok(unselectedGroup && firstSelectedGroup && secondSelectedGroup);

  return { inputFile, bundleDir, reviewOut1, reviewOut2, unselectedGroup, firstSelectedGroup, secondSelectedGroup };
}
