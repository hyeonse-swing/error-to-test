import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { analyzeErrors } from '../src/analysis.ts';
import { verifyBundle, writeBundle } from '../src/artifacts.ts';
import { linkFlowQaReport } from '../src/results.ts';
import { readEventTrace } from '../src/trace.ts';

const TOTAL_EVENTS = 10_000;
const MAX_DURATION_MS = 15_000;
const MAX_HEAP_DELTA_BYTES = 250 * 1024 * 1024;

const PROJECTS = ['shop-web', 'checkout-web', 'admin-console', 'mobile-web'] as const;
const ROUTES = ['/items', '/cart', '/checkout', '/orders', '/account'] as const;
const SIGNATURES = [
  {
    type: 'javascript' as const,
    name: 'TypeError',
    message: 'Cannot read properties of undefined (reading "price")',
    stack: 'TypeError: Cannot read properties of undefined (reading "price")\n    at formatPrice (/app/pricing.js:42:13)',
    expectedSite: 'at formatPrice (/app/pricing.js:42:13)',
  },
  {
    type: 'promise' as const,
    name: 'Error',
    message: 'Unhandled rejection while loading session',
    stack: 'Error: Unhandled rejection while loading session\n    at loadSession (/app/session.js:88:7)',
    expectedSite: 'at loadSession (/app/session.js:88:7)',
  },
  {
    type: 'react' as const,
    name: 'RenderError',
    message: 'Minified React error #310',
    stack: 'RenderError: Minified React error #310\n    at ItemPanel (/app/ItemPanel.js:19:5)',
    expectedSite: 'at ItemPanel (/app/ItemPanel.js:19:5)',
  },
  {
    type: 'network' as const,
    name: 'HttpError',
    message: 'GET /api/items failed with 503',
    network: { method: 'GET', url: '/api/items', status: 503, durationMs: 210 },
    expectedSite: 'GET /api/items 503',
  },
  {
    type: 'http' as const,
    name: 'HttpError',
    message: 'POST /api/orders failed with 500',
    network: { method: 'POST', url: '/api/orders', status: 500, durationMs: 340 },
    expectedSite: 'POST /api/orders 500',
  },
] as const;

const EXPECTED_GROUP_COUNT = PROJECTS.length * ROUTES.length * SIGNATURES.length;
const EVENTS_PER_GROUP = TOTAL_EVENTS / EXPECTED_GROUP_COUNT;

test('10,000-event JSONL analysis preserves all signatures within duration and heap budgets', async (t) => {
  assert.equal(TOTAL_EVENTS % EXPECTED_GROUP_COUNT, 0, 'TOTAL_EVENTS must divide evenly across synthetic groups');

  const tempDir = await mkdtemp(join(tmpdir(), 'error-to-test-large-jsonl-'));
  t.after(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  const inputPath = join(tempDir, 'events-10k.jsonl');
  const lines: string[] = new Array(TOTAL_EVENTS);
  const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
  const expectedSignatures = new Set<string>();

  for (let i = 0; i < TOTAL_EVENTS; i++) {
    const groupIndex = i % EXPECTED_GROUP_COUNT;
    const project = PROJECTS[Math.floor(groupIndex / (ROUTES.length * SIGNATURES.length))]!;
    const route = ROUTES[Math.floor(groupIndex / SIGNATURES.length) % ROUTES.length]!;
    const spec = SIGNATURES[groupIndex % SIGNATURES.length]!;
    const expectedSig = `${spec.name} | ${spec.message} | ${spec.expectedSite}`;
    expectedSignatures.add(`${project}\0${route}\0${spec.type}\0${expectedSig}`);

    const record: Record<string, unknown> = {
      schemaVersion: 1,
      eventId: `evt-${String(i).padStart(5, '0')}`,
      project,
      environment: 'production',
      release: '2026.12.01',
      sdkVersion: '0.2.18',
      occurredAt: new Date(baseMs + i * 1000).toISOString(),
      viewId: `view-${String(i).padStart(5, '0')}`,
      sequence: 1,
      elapsedMs: (i % 500) + 1,
      type: spec.type,
      name: spec.name,
      message: spec.message,
      page: route,
      runtime: 'browser',
    };
    if ('stack' in spec) record.stack = spec.stack;
    if ('network' in spec) record.network = spec.network;

    lines[i] = JSON.stringify(record);
  }

  await writeFile(inputPath, `${lines.join('\n')}\n`, 'utf8');
  const fileStats = await stat(inputPath);
  assert.ok(fileStats.size > 0 && fileStats.size <= 10 * 1024 * 1024, `Synthetic JSONL size (${fileStats.size} bytes) must stay within 10 MiB limit`);

  const heapBefore = process.memoryUsage().heapUsed;
  const startMs = performance.now();

  const content = await readFile(inputPath, 'utf8');
  const analysis = analyzeErrors(content, { format: 'jsonl', top: EXPECTED_GROUP_COUNT });

  const durationMs = performance.now() - startMs;
  const heapDeltaBytes = Math.max(0, process.memoryUsage().heapUsed - heapBefore);

  assert.equal(analysis.coverage.kind, 'browser-error-jsonl');
  assert.equal(analysis.coverage.inputCount, TOTAL_EVENTS);
  assert.equal(analysis.coverage.duplicates, 0);
  assert.equal(analysis.coverage.filtered, 0);
  assert.equal(analysis.groups.length, EXPECTED_GROUP_COUNT);
  assert.equal(analysis.candidates.length, EXPECTED_GROUP_COUNT);

  const seenEventIds = new Set<string>();
  const observedSignatures = new Set<string>();
  let totalGroupedEvents = 0;

  for (const group of analysis.groups) {
    assert.equal(group.count, EVENTS_PER_GROUP, `Group ${group.id} should contain ${EVENTS_PER_GROUP} events`);
    assert.equal(group.viewCount, EVENTS_PER_GROUP, `Group ${group.id} should track ${EVENTS_PER_GROUP} distinct views`);
    assert.equal(group.eventIds.length, EVENTS_PER_GROUP);
    assert.equal(group.evidence.length, 5);
    totalGroupedEvents += group.count;
    observedSignatures.add(`${group.project}\0${group.pagePath}\0${group.type}\0${group.signature}`);
    for (const eventId of group.eventIds) {
      seenEventIds.add(eventId);
    }
  }

  assert.equal(totalGroupedEvents, TOTAL_EVENTS);
  assert.equal(seenEventIds.size, TOTAL_EVENTS, 'All 10,000 unique event IDs must be preserved without loss');
  assert.deepEqual(observedSignatures, expectedSignatures, 'All project/route/signature combinations must be preserved without corruption');

  assert.ok(
    durationMs < MAX_DURATION_MS,
    `Expected 10,000-event JSONL analysis to finish in < ${MAX_DURATION_MS}ms, took ${durationMs.toFixed(1)}ms`,
  );
  assert.ok(
    heapDeltaBytes < MAX_HEAP_DELTA_BYTES,
    `Expected heap delta to stay < ${(MAX_HEAP_DELTA_BYTES / (1024 * 1024)).toFixed(0)} MiB, observed ${(heapDeltaBytes / (1024 * 1024)).toFixed(1)} MiB`,
  );

  t.diagnostic(
    `10,000-event JSONL (${(fileStats.size / (1024 * 1024)).toFixed(2)} MiB, ${analysis.groups.length} groups): ${durationMs.toFixed(1)}ms, heap delta ${(heapDeltaBytes / (1024 * 1024)).toFixed(1)} MiB`,
  );
});

function repeatedErrorInput() {
  const ids = Array.from({ length: TOTAL_EVENTS }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
  const input = ids.map(id => JSON.stringify({ id, message: 'TypeError: missing title', page: '/items', runtime: 'browser' })).join('\n');
  return { input, ids };
}

test('a single recurring error exports all 10,000 UUIDs for verification and trace within the Flow QA source limit', async t => {
  const root = await mkdtemp(join(tmpdir(), 'error-to-test-repeated-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { input, ids } = repeatedErrorInput();
  const analysis = analyzeErrors(input, { format: 'jsonl', top: 1 });
  const directory = join(root, 'bundle');
  await writeBundle(directory, analysis);
  assert.deepEqual(await verifyBundle(directory, { input }), { suite: true, reviewed: false, sourceChecked: true });

  const flow = await readFile(join(directory, 'flows/error-to-test.md'), 'utf8');
  assert.ok(Buffer.byteLength(flow) <= 128_000);
  assert.ok(flow.includes(ids[0]!));
  assert.ok(flow.includes('10000 total'));
  assert.ok(!flow.includes(ids.at(-1)!));
  const saved = JSON.parse(await readFile(join(directory, 'analysis.json'), 'utf8'));
  const provenance = JSON.parse(await readFile(join(directory, 'provenance.json'), 'utf8'));
  assert.deepEqual(saved.candidates[0].eventIds, ids);
  assert.deepEqual(provenance.mappings[0].eventIds, ids);
  const trace = await readEventTrace(directory, ids.at(-1)!);
  assert.equal(trace.matches[0]?.cases[0]?.caseId, analysis.candidates[0]?.id);
  assert.equal(trace.matches[0]?.status, 'blocked');
});

test('five scenarios for one high-volume group can link their complete ID lists within 2 MiB', async t => {
  const root = await mkdtemp(join(tmpdir(), 'error-to-test-repeated-scenarios-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { input, ids } = repeatedErrorInput();
  const profile = {
    schemaVersion: 'error-to-test/profile-1', name: 'Items', scenarios: Array.from({ length: 5 }, (_, i) => ({
      id: `item-${i}`, title: `Item fallback ${i}`, match: { pagePath: '/items' },
      requirement: 'Missing items show a fallback', expectedSource: 'Fixture', setupConfirmed: true,
      steps: [{ type: 'open', path: '/items' }, { type: 'assertVisible', locator: { by: 'role', value: 'status' }, visible: true }],
    })),
  };
  const analysis = analyzeErrors(input, { format: 'jsonl', profile });
  const directory = join(root, 'bundle');
  await writeBundle(directory, analysis, { reviewed: true });
  const provenance = JSON.parse(await readFile(join(directory, 'provenance.json'), 'utf8'));
  const linked = await linkFlowQaReport(directory, {
    schemaVersion: 'flow-qa/report-1', runId: randomUUID(), suiteHash: provenance.suiteSha256,
    startedAt: '2026-12-14T00:00:00Z', finishedAt: '2026-12-14T00:01:00Z', status: 'passed',
    cases: analysis.candidates.map(candidate => ({ id: candidate.id, status: 'passed' })),
  });
  assert.ok((await stat(linked)).size <= 2 * 1024 * 1024);
  const trace = await readEventTrace(directory, ids.at(-1)!);
  assert.deepEqual(trace.matches[0]?.cases.map(item => item.status), Array(5).fill('passed'));
});
