import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, opendir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { literal, readVerifiedBundle } from './artifacts.ts';
import { displayErrorMessage, redactText } from './redact.ts';
import { compareTimestamps, record, text, timestamp } from './validation.ts';
import { safeReportedTargetName, validatedTargetFingerprint, validateResultSelection, type LinkedSelection } from './result-selection.ts';

export type LinkedRunStatus = 'passed' | 'failed' | 'blocked' | 'error' | 'interrupted';
export type LinkedCaseStatus = 'passed' | 'failed' | 'flaky' | 'blocked' | 'skipped' | 'error';
type DisplayCaseStatus = LinkedCaseStatus | 'not-run';

export interface RunSummary {
  schemaVersion: 'error-to-test/run-summary-1';
  inputSha256: string;
  suiteSha256?: string;
  runCount: number;
  /** Present only when a target fingerprint was requested. Counts and latestRun then use that target alone. */
  selectedTargetFingerprint?: string;
  /** Number of linked runs excluded from the selected target scope. */
  excludedRunCount?: number;
  /** Linked runs with no fingerprint, including legacy files with only targetName. */
  unscopedRunCount: number;
  targets: { fingerprint: string; names: string[]; runCount: number }[];
  latestRun?: { runId: string; status: LinkedRunStatus; startedAt: string; finishedAt: string; targetName?: string; targetFingerprint?: string; selection?: LinkedSelection };
  counts: Record<DisplayCaseStatus, number>;
  groups: { groupId: string; message: string; cases: { caseId: string; candidateId: string; eventIds: string[]; status: DisplayCaseStatus; reason?: string }[] }[];
  warnings: string[];
}

export interface ReadRunSummaryOptions { targetFingerprint?: string }

const runStatuses = new Set<LinkedRunStatus>(['passed', 'failed', 'blocked', 'error', 'interrupted']);
const caseStatuses = new Set<LinkedCaseStatus>(['passed', 'failed', 'flaky', 'blocked', 'skipped', 'error']);
const countStatuses: DisplayCaseStatus[] = ['passed', 'failed', 'flaky', 'blocked', 'skipped', 'error', 'not-run'];
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const safeIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const shaPattern = /^[0-9a-f]{64}$/;
const maxEntries = 1000;
export const MAX_LINKED_RESULT_BYTES = 2 * 1024 * 1024;
const maxTotalBytes = 64 * 1024 * 1024;

type Mapping = { caseId: string; candidateId: string; groupId: string; eventIds: string[] };
type LinkedCase = Mapping & { status: LinkedCaseStatus; reason?: string };
type LinkedRun = NonNullable<RunSummary['latestRun']> & { cases: LinkedCase[] };
type FileIdentity = Pick<BigIntStats, 'dev' | 'ino'>;

function safeId(value: unknown, label: string): string {
  const id = text(value, label);
  if (!safeIdPattern.test(id)) throw new Error(`${label} must be a Flow QA-compatible ID.`);
  return id;
}

function sha256(value: unknown, label: string): string {
  const sha = text(value, label);
  if (!shaPattern.test(sha)) throw new Error(`${label} must be a SHA-256 digest.`);
  return sha;
}

function exactKeys(value: Record<string, unknown>, required: string[], optional: string[], label: string): void {
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error(`${label} has missing or unsupported fields.`);
  }
}

function stringList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array.`);
  return value.map((item, index) => text(item, `${label}[${index}]`));
}

function sameFile(a: FileIdentity, b: FileIdentity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameFileMetadata(a: BigIntStats, b: BigIntStats): boolean {
  return a.size === b.size && a.birthtimeNs === b.birthtimeNs && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function hasLegacyWindowsVolumeStat(path: BigIntStats, opened: BigIntStats): boolean {
  // libuv 1.49 and 1.50 read the Windows path volume serial from the wrong field (libuv #4696).
  return process.platform === 'win32' && /^1\.(?:49|50)\./.test(process.versions.uv) && path.dev === 0n && opened.dev > 0n &&
    path.ino !== 0n && path.ino === opened.ino && sameFileMetadata(path, opened);
}

async function readResultFile(path: string, name: string): Promise<{ content: string; bytes: number }> {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.isSymbolicLink()) throw new Error(`Linked result ${name} must be a regular file, not a link or directory.`);
  if (before.size > MAX_LINKED_RESULT_BYTES) throw new Error(`Linked result ${name} exceeds 2 MiB.`);
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(path, flags);
  try {
    const opened = await handle.stat({ bigint: true });
    const needsVolumeCheck = !sameFile(before, opened);
    if (!opened.isFile() || (needsVolumeCheck && !hasLegacyWindowsVolumeStat(before, opened))) {
      throw new Error(`Linked result ${name} changed while opening.`);
    }
    if (opened.size > MAX_LINKED_RESULT_BYTES) throw new Error(`Linked result ${name} exceeds 2 MiB.`);
    const chunks: Buffer[] = [];
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let bytes = 0;
    while (true) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, MAX_LINKED_RESULT_BYTES + 1 - bytes), null);
      if (!bytesRead) break;
      bytes += bytesRead;
      if (bytes > MAX_LINKED_RESULT_BYTES) throw new Error(`Linked result ${name} exceeds 2 MiB.`);
      chunks.push(Buffer.from(buffer.subarray(0, bytesRead)));
    }
    const changedWhileReading = `Linked result ${name} changed while reading.`;
    const after = await handle.stat({ bigint: true });
    if (!after.isFile() || !sameFile(opened, after) || after.size !== BigInt(bytes) || !sameFileMetadata(opened, after)) {
      throw new Error(changedWhileReading);
    }
    if (needsVolumeCheck) {
      const reopened = await open(path, flags);
      try {
        const confirmed = await reopened.stat({ bigint: true });
        if (!confirmed.isFile() || !sameFile(after, confirmed) || !sameFileMetadata(after, confirmed)) {
          throw new Error(changedWhileReading);
        }
      } finally {
        await reopened.close();
      }
    }
    const current = await lstat(path, { bigint: true });
    if (!current.isFile() || current.isSymbolicLink() || !sameFile(before, current) ||
        (needsVolumeCheck && !sameFileMetadata(after, current))) {
      throw new Error(changedWhileReading);
    }
    return { content: Buffer.concat(chunks, bytes).toString('utf8'), bytes };
  } finally {
    await handle.close();
  }
}

function parseResult(content: string, name: string, inputSha256: string, suiteSha256: string | undefined, expected: Map<string, Mapping>): LinkedRun {
  let raw: Record<string, unknown>;
  try { raw = record(JSON.parse(content), `Linked result ${name}`); }
  catch { throw new Error(`Linked result ${name} is not a valid JSON object.`); }
  exactKeys(raw, ['schemaVersion', 'runId', 'inputSha256', 'suiteSha256', 'startedAt', 'finishedAt', 'status', 'cases', 'note'], ['targetName', 'targetFingerprint', 'selection'], `Linked result ${name}`);
  if (raw.schemaVersion !== 'error-to-test/results-1') throw new Error(`Linked result ${name} uses an unsupported schema.`);
  const runId = text(raw.runId, `${name}.runId`);
  if (!uuidPattern.test(runId) || `${runId}.json` !== name) throw new Error(`Linked result ${name} run ID does not match its filename.`);
  if (raw.inputSha256 !== inputSha256 || raw.suiteSha256 !== suiteSha256 || suiteSha256 === undefined) {
    throw new Error(`Linked result ${name} does not match the verified input and suite.`);
  }
  const status = text(raw.status, `${name}.status`);
  if (!runStatuses.has(status as LinkedRunStatus)) throw new Error(`Linked result ${name} has an invalid run status.`);
  const startedAt = timestamp(raw.startedAt, `${name}.startedAt`);
  const finishedAt = timestamp(raw.finishedAt, `${name}.finishedAt`);
  if (compareTimestamps(finishedAt, startedAt) < 0) throw new Error(`Linked result ${name} finished before it started.`);
  text(raw.note, `${name}.note`);
  const targetName = raw.targetName === undefined ? undefined : safeReportedTargetName(raw.targetName, `${name}.targetName`);
  const targetFingerprint = raw.targetFingerprint === undefined ? undefined
    : validatedTargetFingerprint(raw.targetFingerprint, `${name}.targetFingerprint`);
  if (!Array.isArray(raw.cases) || raw.cases.length > expected.size) throw new Error(`Linked result ${name} has an invalid case list.`);
  const seen = new Set<string>();
  const cases = raw.cases.map((item, index): LinkedCase => {
    const label = `${name}.cases[${index}]`;
    const entry = record(item, label);
    exactKeys(entry, ['caseId', 'candidateId', 'groupId', 'eventIds', 'status'], ['reason'], label);
    const caseId = safeId(entry.caseId, `${label}.caseId`);
    const mapping = expected.get(caseId);
    if (!mapping || seen.has(caseId)) throw new Error(`Linked result ${name} has an unknown or duplicate case ID.`);
    seen.add(caseId);
    if (entry.candidateId !== mapping.candidateId || entry.groupId !== mapping.groupId || JSON.stringify(entry.eventIds) !== JSON.stringify(mapping.eventIds)) {
      throw new Error(`Linked result ${name} has a case mapping that differs from verified provenance.`);
    }
    const caseStatus = text(entry.status, `${label}.status`);
    if (!caseStatuses.has(caseStatus as LinkedCaseStatus)) throw new Error(`Linked result ${name} has an invalid case status.`);
    const reason = entry.reason === undefined ? undefined : redactText(text(entry.reason, `${label}.reason`));
    return { ...mapping, eventIds: mapping.eventIds.map(redactText), status: caseStatus as LinkedCaseStatus, ...(reason === undefined ? {} : { reason }) };
  });
  const selection = validateResultSelection(raw.selection, Object.hasOwn(raw, 'selection'),
    cases.map(item => item.caseId), new Set(expected.keys()), 'Linked result');
  if (status === 'passed' && cases.some(item => item.status !== 'passed')) {
    throw new Error(`Linked result ${name} contradicts its case results.`);
  }
  return { runId, status: status as LinkedRunStatus, startedAt, finishedAt,
    ...(targetName === undefined ? {} : { targetName }),
    ...(targetFingerprint === undefined ? {} : { targetFingerprint }),
    ...(selection === undefined ? {} : { selection }), cases };
}

function later(a: LinkedRun, b: LinkedRun): boolean {
  if (a.finishedAt !== b.finishedAt) return compareTimestamps(a.finishedAt, b.finishedAt) > 0;
  if (a.startedAt !== b.startedAt) return compareTimestamps(a.startedAt, b.startedAt) > 0;
  return a.runId > b.runId;
}

function nonnegativeCount(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error(`${label} must be a non-negative integer.`);
  return value as number;
}

function selectedTarget(options: ReadRunSummaryOptions): string | undefined {
  if (options === null || typeof options !== 'object' || Array.isArray(options)
    || Object.keys(options).some(key => key !== 'targetFingerprint')) {
    throw new Error('readRunSummary options support only targetFingerprint.');
  }
  return options.targetFingerprint === undefined ? undefined
    : validatedTargetFingerprint(options.targetFingerprint, 'targetFingerprint');
}

export async function readRunSummary(directory: string, options: ReadRunSummaryOptions = {}): Promise<RunSummary> {
  selectedTarget(options);
  const root = resolve(directory);
  return summarizeRunSummary(root, await readVerifiedBundle(root), options);
}

/** Read linked results against an already verified bundle snapshot. */
export async function summarizeRunSummary(
  directory: string,
  snapshot: Awaited<ReturnType<typeof readVerifiedBundle>>,
  options: ReadRunSummaryOptions = {},
): Promise<RunSummary> {
  const selectedTargetFingerprint = selectedTarget(options);
  const root = resolve(directory);
  const { analysis, provenance, verification } = snapshot;
  const inputSha256 = sha256(provenance.inputSha256, 'provenance.inputSha256');
  const suiteSha256 = provenance.suiteSha256 === undefined ? undefined : sha256(provenance.suiteSha256, 'provenance.suiteSha256');
  if (Boolean(suiteSha256) !== verification.suite) throw new Error('STALE_BUNDLE: Suite provenance is inconsistent.');
  if (!Array.isArray(analysis.groups) || !Array.isArray(provenance.mappings) || provenance.mappings.length > 100) {
    throw new Error('STALE_BUNDLE: Analysis groups or case mappings are invalid.');
  }
  const groups = analysis.groups.map((item, index) => {
    const group = record(item, `analysis.groups[${index}]`);
    return { groupId: safeId(group.id, `analysis.groups[${index}].id`), message: redactText(text(group.message, `analysis.groups[${index}].message`, false)), cases: [] as RunSummary['groups'][number]['cases'] };
  });
  const groupById = new Map(groups.map(group => [group.groupId, group]));
  if (groupById.size !== groups.length) throw new Error('STALE_BUNDLE: Analysis group IDs are duplicated.');
  const mappings = provenance.mappings.map((item, index): Mapping => {
    const mapping = record(item, `provenance.mappings[${index}]`);
    const caseId = safeId(mapping.caseId, `provenance.mappings[${index}].caseId`);
    const candidateId = safeId(mapping.candidateId, `provenance.mappings[${index}].candidateId`);
    const groupId = safeId(mapping.groupId, `provenance.mappings[${index}].groupId`);
    if (!groupById.has(groupId)) throw new Error('STALE_BUNDLE: A selected case refers to a missing group.');
    return { caseId, candidateId, groupId, eventIds: stringList(mapping.eventIds, `provenance.mappings[${index}].eventIds`) };
  });
  if ((!verification.suite && mappings.length) || (verification.suite && !mappings.length)) throw new Error('STALE_BUNDLE: Suite and case mappings disagree.');
  const expected = new Map(mappings.map(mapping => [mapping.caseId, mapping]));
  if (expected.size !== mappings.length) throw new Error('STALE_BUNDLE: Case IDs are duplicated.');

  const resultsRoot = join(root, 'results');
  let resultsInfo;
  try { resultsInfo = await lstat(resultsRoot, { bigint: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  let totalRunCount = 0;
  let runCount = 0;
  let unscopedRunCount = 0;
  const targets = new Map<string, { fingerprint: string; names: Set<string>; runCount: number }>();
  let latest: LinkedRun | undefined;
  if (resultsInfo) {
    if (!resultsInfo.isDirectory() || resultsInfo.isSymbolicLink()) throw new Error('Results must be a real directory inside this bundle.');
    const names: string[] = [];
    const seenNames = new Set<string>();
    let entries = 0;
    for await (const entry of await opendir(resultsRoot)) {
      if (++entries > maxEntries) throw new Error('Results directory exceeds 1000 entries.');
      if (!/\.json$/i.test(entry.name)) continue;
      const name = entry.name;
      const id = name.slice(0, -5);
      if (!uuidPattern.test(id) || !name.endsWith('.json')) throw new Error(`Invalid linked result filename: ${name}.`);
      if (seenNames.has(id.toLowerCase())) throw new Error(`Duplicate linked result UUID: ${id}.`);
      seenNames.add(id.toLowerCase());
      names.push(name);
    }
    let totalBytes = 0;
    for (const name of names) {
      const { content, bytes } = await readResultFile(join(resultsRoot, name), name);
      totalBytes += bytes;
      if (totalBytes > maxTotalBytes) throw new Error('Linked results exceed 64 MiB in total.');
      const run = parseResult(content, name, inputSha256, suiteSha256, expected);
      totalRunCount++;
      if (run.targetFingerprint === undefined) unscopedRunCount++;
      else {
        let target = targets.get(run.targetFingerprint);
        if (!target) {
          target = { fingerprint: run.targetFingerprint, names: new Set(), runCount: 0 };
          targets.set(run.targetFingerprint, target);
        }
        target.runCount++;
        if (run.targetName !== undefined) target.names.add(run.targetName);
      }
      if (selectedTargetFingerprint === undefined || run.targetFingerprint === selectedTargetFingerprint) {
        runCount++;
        if (!latest || later(run, latest)) latest = run;
      }
    }
    const after = await lstat(resultsRoot, { bigint: true });
    if (!after.isDirectory() || after.isSymbolicLink() || !sameFile(resultsInfo, after)) throw new Error('Results directory changed while reading.');
  }

  if (selectedTargetFingerprint !== undefined && !targets.has(selectedTargetFingerprint)) {
    throw new Error('No linked runs match the requested target fingerprint. Inspect the unfiltered results inventory.');
  }

  const latestCases = new Map(latest?.cases.map(item => [item.caseId, item]) ?? []);
  const counts = Object.fromEntries(countStatuses.map(status => [status, 0])) as RunSummary['counts'];
  for (const mapping of mappings) {
    const runCase = latestCases.get(mapping.caseId);
    const status = runCase?.status ?? 'not-run';
    counts[status]++;
    groupById.get(mapping.groupId)!.cases.push({
      caseId: mapping.caseId, candidateId: mapping.candidateId, eventIds: mapping.eventIds.map(redactText), status,
      ...(runCase?.reason === undefined ? {} : { reason: runCase.reason }),
    });
  }
  const warnings = ['Counts are the latest reported case outcomes, not proof that any source issue is resolved.'];
  if (selectedTargetFingerprint === undefined && targets.size > 1) {
    warnings.push(`This history contains ${targets.size} target fingerprints. Unfiltered counts use only the latest run across all targets; select a target fingerprint for target-specific counts.`);
  }
  if (unscopedRunCount > 0) {
    warnings.push(`${unscopedRunCount} linked run(s) have no target fingerprint and cannot be assigned to a target scope (including legacy results).`);
  }
  if (selectedTargetFingerprint !== undefined && totalRunCount > runCount) {
    warnings.push(`The selected target scope excludes ${totalRunCount - runCount} linked run(s), including ${unscopedRunCount} unscoped run(s).`);
  }
  if (latest?.selection) warnings.push(`Latest linked run selected ${latest.selection.selectedCaseIds.length} of ${latest.selection.totalCases} exported cases. Unselected cases are not-run even if an earlier run reported outcomes for them.`);
  if (analysis.warnings !== undefined) warnings.push(...stringList(analysis.warnings, 'analysis.warnings').map(redactText));
  if (runCount) {
    if (!verification.reviewed) warnings.push('Bundle review is pending. Reported results do not authorize execution.');
    if (!Array.isArray(analysis.candidates)) throw new Error('STALE_BUNDLE: Analysis candidates are missing.');
    if (analysis.candidates.some((item, index) => {
      const candidate = record(item, `analysis.candidates[${index}]`);
      if (candidate.state !== 'draft' && candidate.state !== 'needs-context') throw new Error('STALE_BUNDLE: A selected candidate has an invalid state.');
      return candidate.state === 'needs-context';
    })) warnings.push('One or more selected cases still need context; reported outcomes do not settle the missing information.');
  }
  return {
    schemaVersion: 'error-to-test/run-summary-1', inputSha256,
    ...(suiteSha256 === undefined ? {} : { suiteSha256 }), runCount,
    ...(selectedTargetFingerprint === undefined ? {} : { selectedTargetFingerprint, excludedRunCount: totalRunCount - runCount }),
    unscopedRunCount,
    targets: [...targets.values()].sort((a, b) => a.fingerprint.localeCompare(b.fingerprint))
      .map(target => ({ fingerprint: target.fingerprint, names: [...target.names].sort(), runCount: target.runCount })),
    ...(latest === undefined ? {} : { latestRun: { runId: latest.runId, status: latest.status, startedAt: latest.startedAt, finishedAt: latest.finishedAt,
      ...(latest.targetName === undefined ? {} : { targetName: latest.targetName }),
      ...(latest.targetFingerprint === undefined ? {} : { targetFingerprint: latest.targetFingerprint }),
      ...(latest.selection === undefined ? {} : { selection: latest.selection }) } }),
    counts, groups, warnings,
  };
}

export function renderRunSummary(summary: RunSummary): string {
  const lines = ['# Linked run summary', '', `Input SHA-256: ${sha256(summary.inputSha256, 'summary.inputSha256')}`];
  if (summary.suiteSha256 !== undefined) lines.push(`Suite SHA-256: ${sha256(summary.suiteSha256, 'summary.suiteSha256')}`);
  if (summary.selectedTargetFingerprint !== undefined) {
    lines.push(`Selected target fingerprint: ${validatedTargetFingerprint(summary.selectedTargetFingerprint, 'summary.selectedTargetFingerprint')}`,
      `Excluded linked runs: ${nonnegativeCount(summary.excludedRunCount, 'summary.excludedRunCount')}`);
  }
  lines.push(`Linked runs: ${nonnegativeCount(summary.runCount, 'summary.runCount')}`,
    `Unscoped linked runs: ${nonnegativeCount(summary.unscopedRunCount, 'summary.unscopedRunCount')}`, '');
  lines.push('## Available targets', '');
  if (!Array.isArray(summary.targets) || !summary.targets.length) lines.push('No fingerprinted targets were found.', '');
  else {
    for (const target of summary.targets) {
      lines.push(`Fingerprint: ${validatedTargetFingerprint(target.fingerprint, 'summary.targets.fingerprint')}`,
        `Linked runs: ${nonnegativeCount(target.runCount, 'summary.targets.runCount')}`, '');
      if (!Array.isArray(target.names)) throw new Error('summary.targets.names must be an array.');
      if (target.names.length) lines.push('Reported names:', '', literal(target.names.map(name => safeReportedTargetName(name, 'summary.targets.names')).join('\n')), '');
    }
  }
  if (summary.latestRun) {
    const run = summary.latestRun;
    if (!uuidPattern.test(run.runId) || !runStatuses.has(run.status)) throw new Error('Invalid latest run in summary.');
    lines.push('## Latest linked run', '', `Run ID: ${run.runId}`, `Reported status: ${run.status}`,
      `Started: ${timestamp(run.startedAt, 'summary.latestRun.startedAt')}`, `Finished: ${timestamp(run.finishedAt, 'summary.latestRun.finishedAt')}`, '');
    if (run.targetName) lines.push('Reported target name:', '', literal(safeReportedTargetName(run.targetName, 'summary.latestRun.targetName')), '');
    if (run.targetFingerprint) lines.push(`Target fingerprint: ${validatedTargetFingerprint(run.targetFingerprint, 'summary.latestRun.targetFingerprint')}`, '');
    if (run.selection) lines.push(`Selected cases: ${run.selection.selectedCaseIds.length} of ${run.selection.totalCases} exported cases`, '');
  } else lines.push('No linked runs were found. All selected cases are not-run.', '');
  lines.push('## Latest reported case counts', '');
  for (const status of countStatuses) lines.push(`- ${status}: ${nonnegativeCount(summary.counts[status], `summary.counts.${status}`)}`);
  lines.push('', '## Warnings', '');
  lines.push(literal(summary.warnings.join('\n') || 'None'), '');
  if (!summary.groups.length) lines.push('No source groups were found.', '');
  for (const group of summary.groups) {
    const groupId = safeId(group.groupId, 'summary.groupId');
    lines.push(`## ${groupId}`, '', 'Observed message:', '', literal(displayErrorMessage(group.message)), '');
    if (!group.cases.length) lines.push('No selected cases for this group.', '');
    for (const item of group.cases) {
      const caseId = safeId(item.caseId, 'summary.caseId');
      const candidateId = safeId(item.candidateId, 'summary.candidateId');
      if (!countStatuses.includes(item.status)) throw new Error('Invalid case status in summary.');
      lines.push(`### ${caseId}`, '', `Candidate ID: ${candidateId}`, `Reported status: ${item.status}`, '');
      if (item.reason !== undefined) lines.push('Reported reason:', '', literal(item.reason), '');
    }
  }
  return `${lines.join('\n')}\n`;
}
