import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeErrors, linkFlowQaReport, readEventTrace, renderEventTrace, writeBundle } from '../src/index.ts';

const cli = fileURLToPath(new URL('../bin/dev.mjs', import.meta.url));
const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 15_000 });
const event = (eventId: string, project: string, message: string, sequence: number) => ({
  schemaVersion: 1, eventId, project, environment: 'stage', release: 'r1', sdkVersion: '0.2.14',
  occurredAt: '2026-11-18T00:00:00Z', viewId: `view-${project}`, sequence, elapsedMs: 1,
  type: 'manual', message, page: '/checkout', runtime: 'browser',
});
const input = JSON.stringify({ schemaVersion: 1, partial: true, events: [
  event('shared', 'alpha', 'Checkout failed', 1),
  event('other', 'alpha', 'Checkout failed', 2),
  event('shared', 'beta', 'Search failed', 1),
] });

test('an unmarked SDK export reports unverified collection without changing the trace schema', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'error-to-test-trace-unmarked-'));
  try {
    const directory = join(temp, 'bundle');
    const unmarked = JSON.stringify({ schemaVersion: 1, events: [event('sdk-event', 'alpha', 'Checkout failed', 1)] });
    await writeBundle(directory, analyzeErrors(unmarked));
    const report = await readFile(join(directory, 'report.md'), 'utf8');
    assert.match(report, /Source marked partial: no · Collection completeness: unverified · Retention coverage: unknown/);
    const trace = await readEventTrace(directory, 'sdk-event');
    assert.equal(trace.source.partial, false);
    assert.match(renderEventTrace(trace), /Source marked partial: no\nCollection completeness: unverified\nRetention coverage: unknown/);
    assert.match(trace.warnings.join(' '), /This readiness check did not execute a browser/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('one SDK ID traces every project, selected TC, latest target outcome, and partial-source absence', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'error-to-test-trace-'));
  try {
    const preliminary = analyzeErrors(input);
    const alpha = preliminary.groups.find(group => group.project === 'alpha')!;
    const profile = JSON.stringify({ schemaVersion: 'error-to-test/profile-1', name: 'Checkout fixture', scenarios: [{
      id: 'checkout', title: 'Checkout recovers', match: { groupId: alpha.id },
      requirement: 'Checkout succeeds after retry', expectedSource: 'Fixture requirement',
      preconditions: [], setupConfirmed: true, questions: [], steps: [
        { type: 'open', path: '/checkout' },
        { type: 'click', locator: { by: 'role', value: 'button', name: 'Retry' } },
        { type: 'assertVisible', locator: { by: 'role', value: 'status' }, visible: true },
      ],
    }] });
    const directory = join(temp, 'bundle');
    await writeBundle(directory, analyzeErrors(input, { top: 1, profile }), { reviewed: true });
    const before = await readEventTrace(directory, 'shared');
    assert.equal(before.found, true);
    assert.equal(before.source.partial, true);
    assert.deepEqual(before.matches.map(match => match.project), ['alpha', 'beta']);
    const alphaOnly = await readEventTrace(directory, 'shared', { project: 'alpha' });
    assert.equal(alphaOnly.project, 'alpha');
    assert.deepEqual(alphaOnly.matches.map(match => match.project), ['alpha']);
    assert.equal(alphaOnly.matches[0]?.cases[0]?.state, 'draft');
    assert.match(renderEventTrace(alphaOnly), /Project filter:\n/);
    const betaOnly = run(['trace', directory, '--event-id', 'shared', '--project', 'beta', '--format', 'json']);
    assert.equal(betaOnly.status, 0, betaOnly.stderr);
    assert.deepEqual(JSON.parse(betaOnly.stdout).matches.map((match: { project: string }) => match.project), ['beta']);
    const wrongProject = run(['trace', directory, '--event-id', 'shared', '--project', 'gamma', '--format', 'json']);
    assert.equal(wrongProject.status, 2, wrongProject.stderr);
    assert.equal(JSON.parse(wrongProject.stdout).found, false);
    assert.deepEqual(JSON.parse(wrongProject.stdout).matches, []);
    assert.match(JSON.parse(wrongProject.stdout).warnings.join(' '), /selected project/);
    assert.equal(before.matches[0]?.status, 'review-ready');
    assert.equal(before.matches[0]?.cases[0]?.state, 'draft');
    assert.equal(before.matches[0]?.cases[0]?.status, 'not-run');
    assert.match(before.matches[0]!.nextAction, /Run the exported suite/);
    assert.equal(before.matches[1]?.status, 'unselected');
    assert.deepEqual(before.matches[1]?.cases, []);
    assert.ok(!JSON.stringify(before).includes('Checkout failed'));
    assert.ok(!JSON.stringify(before).includes('Search failed'));
    assert.throws(() => renderEventTrace({ ...before, matches: [{ ...before.matches[0]!, groupId: 'group-bad\n# injected' }] }), /Invalid trace.match.groupId/);
    assert.ok(!renderEventTrace({ ...before, eventId: 'token=private-secret' }).includes('private-secret'));

    const provenance = JSON.parse(await readFile(join(directory, 'provenance.json'), 'utf8'));
    const caseId = provenance.mappings[0].caseId;
    const report = (url: string, status: 'passed' | 'failed', date: string) => ({
      schemaVersion: 'flow-qa/report-1', runId: randomUUID(), suiteHash: provenance.suiteSha256,
      target: { name: 'Fixture', kind: 'web', url }, startedAt: date, finishedAt: date,
      status, cases: [{ id: caseId, status }],
    });
    const firstFile = await linkFlowQaReport(directory, report('https://one.example.test', 'passed', '2026-11-18T01:00:00Z'));
    const first = JSON.parse(await readFile(firstFile, 'utf8'));
    await linkFlowQaReport(directory, report('https://two.example.test', 'failed', '2026-11-18T02:00:00Z'));
    const global = await readEventTrace(directory, 'shared');
    assert.equal(global.matches[0]?.cases[0]?.status, 'failed');
    assert.match(global.matches[0]!.nextAction, /Review the latest linked case outcome/);
    assert.match(global.warnings.join(' '), /target fingerprints/);
    const scoped = await readEventTrace(directory, 'shared', { targetFingerprint: first.targetFingerprint });
    assert.equal(scoped.matches[0]?.cases[0]?.status, 'passed');
    assert.equal(scoped.matches[1]?.cases.length, 0);
    assert.equal(scoped.runCount, 1);
    assert.equal(scoped.availableTargets.length, 2);
    assert.match(renderEventTrace(scoped), /No selected TC in this bundle/);

    const json = run(['trace', directory, '--event-id', 'shared', '--target-fingerprint', first.targetFingerprint, '--format', 'json']);
    assert.equal(json.status, 0, json.stderr);
    assert.deepEqual(JSON.parse(json.stdout), scoped);
    const missing = run(['trace', directory, '--event-id', 'absent', '--format', 'json']);
    assert.equal(missing.status, 2, missing.stderr);
    const unknown = JSON.parse(missing.stdout);
    assert.equal(unknown.found, false);
    assert.deepEqual(unknown.matches, []);
    assert.match(unknown.warnings.join(' '), /saved analysis input/);
    assert.match(unknown.warnings.join(' '), /marked partial/);
    assert.ok(!JSON.stringify(unknown).includes('Checkout failed'));
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('trace rejects invalid options, redacted IDs, and a stale bundle', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'error-to-test-trace-invalid-'));
  try {
    const directory = join(temp, 'bundle');
    await writeBundle(directory, analyzeErrors(input, { top: 1 }));
    for (const args of [[], [directory], [directory, '--event-id', 'shared', '--format', 'auto'],
      [directory, '--event-id', 'shared', '--out', join(temp, 'trace.json')]]) {
      const result = run(['trace', ...args]);
      assert.equal(result.status, 1, result.stderr);
      assert.equal(result.stdout, '');
    }
    await assert.rejects(readEventTrace(directory, 'token=private-secret'), /cannot be safely displayed/);
    await assert.rejects(readEventTrace(directory, 'shared', { project: 'token=private-secret' }), /cannot be safely displayed/);
    await assert.rejects(readEventTrace(directory, 'shared', { targetFingerprint: 'f'.repeat(64) }), /No linked runs match/);
    await writeFile(join(directory, 'analysis.json'), '{}\n');
    await assert.rejects(readEventTrace(directory, 'shared'), /STALE_BUNDLE/);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('trace accepts a copied project and event reference with exact quoted values', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'error-to-test-trace-reference-'));
  try {
    const directory = join(temp, 'bundle');
    const eventId = 'error "with spaces"';
    const project = 'Project "North"';
    const source = JSON.stringify({ schemaVersion: 1, events: [
      event(eventId, project, 'Checkout failed', 1),
      event(eventId, 'Project South', 'Checkout failed', 1),
    ] });
    await writeBundle(directory, analyzeErrors(source));
    const reference = JSON.stringify({ project, eventId, ignored: 'does not affect lookup' });
    const result = run(['trace', directory, '--reference', reference, '--format', 'json']);
    const withBom = run(['trace', directory, '--reference', '\uFEFF' + reference, '--format', 'json']);
    assert.equal(withBom.status, 0, withBom.stderr);
    assert.deepEqual(JSON.parse(withBom.stdout), JSON.parse(result.stdout));
    assert.equal(result.status, 0, result.stderr);
    const trace = JSON.parse(result.stdout);
    assert.equal(trace.project, project);
    assert.equal(trace.eventId, eventId);
    assert.deepEqual(trace.matches.map((match: { project: string }) => match.project), [project]);

    const missing = run(['trace', directory, '--reference',
      JSON.stringify({ project: 'Project Elsewhere', eventId }), '--format', 'json']);
    assert.equal(missing.status, 2, missing.stderr);
    assert.equal(JSON.parse(missing.stdout).found, false);

    for (const value of ['{', '{}', '[]', '"nested"', '{"project":"","eventId":"known"}',
      JSON.stringify({ project, eventId: 123 }), JSON.stringify({ project, eventId: 'token=private-secret' })]) {
      const invalid = run(['trace', directory, '--reference', value]);
      assert.equal(invalid.status, 1, invalid.stderr);
      assert.equal(invalid.stdout, '');
    }
    for (const args of [
      ['--reference', reference, '--event-id', eventId],
      ['--reference', reference, '--project', project],
    ]) {
      const invalid = run(['trace', directory, ...args]);
      assert.equal(invalid.status, 1, invalid.stderr);
      assert.equal(invalid.stdout, '');
    }
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('empty suites and already redacted saved IDs remain traceable without inventing outcomes', async () => {
  const temp = await mkdtemp(join(tmpdir(), 'error-to-test-trace-empty-'));
  try {
    const empty = join(temp, 'empty');
    await writeBundle(empty, analyzeErrors(input, { minCount: 3 }));
    const trace = await readEventTrace(empty, 'shared');
    assert.equal(trace.found, true);
    assert.equal(trace.runCount, 0);
    assert.equal(trace.source.suiteSha256, undefined);
    assert.ok(trace.matches.every(match => match.status === 'unselected' && match.cases.length === 0));

    const sanitized = join(temp, 'sanitized');
    const secrets = JSON.stringify({ schemaVersion: 'error-to-test/manual-1', errors: [
      { id: 'sk-abcdefghijklmnopqrst', project: 'alpha', message: 'Repeated error' },
      { id: 'sk-zyxwvutsrqponmlkjihg', project: 'beta', message: 'Repeated error' },
    ] });
    await writeBundle(sanitized, analyzeErrors(secrets));
    const redacted = await readEventTrace(sanitized, '[redacted-token]');
    assert.equal(redacted.found, true);
    assert.equal(redacted.matches.length, 2);
    assert.ok(redacted.matches.every(match => match.suppliedRecords === 1));
    assert.match(redacted.warnings.join(' '), /multiple original IDs may share/);
    assert.ok(!JSON.stringify(redacted).includes('abcdefghijklmnopqrst'));
  } finally { await rm(temp, { recursive: true, force: true }); }
});
