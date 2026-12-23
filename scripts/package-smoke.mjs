import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { verifyUnicodeHandoff } from './review-unicode-smoke.mjs';

const root = resolve('.');
const temp = await mkdtemp(join(tmpdir(), 'error-to-test-consumer-'));
const npmEnvironment = { ...process.env, npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false', npm_config_offline: 'true' };
const isWindows = process.platform === 'win32';
function runNpm(args, options) {
  if (isWindows && process.env.npm_execpath) {
    return execFileSync(process.execPath, [process.env.npm_execpath, ...args], options);
  }
  return execFileSync(isWindows ? 'npm.cmd' : 'npm', args, { ...options, ...(isWindows ? { shell: true } : {}) });
}
try {
  const packed = JSON.parse(runNpm(['pack', '--offline', '--ignore-scripts', '--json', '--cache', join(temp, 'cache'), '--pack-destination', temp], { cwd: root, encoding: 'utf8', env: npmEnvironment }));
  assert.ok(packed[0].files.every(file => !file.path.startsWith('node_modules/') && !file.path.startsWith('.error-to-test/')));
  for (const file of ['dist/review-server.js', 'ui/review/index.html', 'ui/review/app.js', 'ui/review/style.css']) {
    assert.ok(packed[0].files.some(entry => entry.path === file), `Missing installed review file: ${file}`);
  }
  assert.ok(packed[0].files.some(file => file.path === 'dist/index.js'));
  assert.ok(packed[0].files.some(file => file.path === 'dist/index.d.ts'));
  assert.ok(packed[0].files.some(file => file.path === 'dist/cjs/index.js'));
  assert.ok(packed[0].files.some(file => file.path === 'dist/cjs/index.d.ts'));
  assert.ok(packed[0].files.some(file => file.path === 'dist/cjs/package.json'));
  assert.ok(packed[0].files.some(file => file.path === 'dist/coverage.js'));
  assert.ok(packed[0].files.some(file => file.path === 'dist/trace.js'));
  assert.deepEqual(packed[0].files.filter(file => file.path.startsWith('bin/')).map(file => file.path), ['bin/error-to-test.mjs']);
  for (const excluded of ['docs/releases.md', 'docs/expansion-research-2026-11-17.md', 'docs/event-trace-research-2026-11-18.md']) {
    assert.ok(!packed[0].files.some(file => file.path === excluded), `Unexpected internal doc in tarball: ${excluded}`);
  }
  for (const path of ['docs/ai.md', 'llms.txt', 'skills/error-to-test/SKILL.md', 'skills/error-to-test/references/workflow.md', 'skills/error-to-test/references/web-steps.md']) {
    assert.ok(packed[0].files.some(entry => entry.path === path), `Missing bundled AI artifact: ${path}`);
  }
  await writeFile(join(temp, 'package.json'), '{"type":"module","private":true}\n');
  runNpm(['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund', '--cache', join(temp, 'cache'), join(temp, packed[0].filename)], { cwd: temp, stdio: 'pipe', env: npmEnvironment });
  const installedRoot = join(temp, 'node_modules/@ihyeon/error-to-test');
  const cliBin = join(temp, 'node_modules/.bin/error-to-test');
  const runCli = args => isWindows
    ? execFileSync(process.execPath, [join(installedRoot, 'bin/error-to-test.mjs'), ...args], { cwd: temp, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 })
    : execFileSync(cliBin, args, { cwd: temp, encoding: 'utf8', stdio: 'pipe', timeout: 30_000 });
  const spawnCli = args => isWindows
    ? spawnSync(process.execPath, [join(installedRoot, 'bin/error-to-test.mjs'), ...args], { cwd: temp, encoding: 'utf8', timeout: 30_000 })
    : spawnSync(cliBin, args, { cwd: temp, encoding: 'utf8', timeout: 30_000 });
  const consumer = `import assert from 'node:assert/strict';\nimport { analyzeErrors, createProfileTemplate, exportFlowQa } from '@ihyeon/error-to-test';\nconst analysis=analyzeErrors('TypeError: missing item');\nassert.equal(analysis.candidates.length,1);\nassert.ok(exportFlowQa(analysis).suite.cases[0].questions.length);\nconst profile=createProfileTemplate(analysis);\nassert.equal(profile.scenarios[0].match.groupId,analysis.groups[0].id);\nassert.equal(profile.scenarios[0].requirement,'');\nassert.equal(profile.scenarios[0].setupConfirmed,false);\n`;
  await writeFile(join(temp, 'consumer.mjs'), consumer);
  execFileSync(process.execPath, ['consumer.mjs'], { cwd: temp, stdio: 'pipe' });
  const cjsConsumer = `const assert = require('node:assert/strict');\nassert.ok(require.resolve('@ihyeon/error-to-test').replace(/\\\\/g, '/').endsWith('/dist/cjs/index.js'));\nconst { analyzeErrors, createProfileTemplate, exportFlowQa } = require('@ihyeon/error-to-test');\nconst analysis=analyzeErrors('TypeError: missing item');\nassert.equal(analysis.candidates.length,1);\nassert.ok(exportFlowQa(analysis).suite.cases[0].questions.length);\nconst profile=createProfileTemplate(analysis);\nassert.equal(profile.scenarios[0].match.groupId,analysis.groups[0].id);\nassert.equal(profile.scenarios[0].requirement,'');\nassert.equal(profile.scenarios[0].setupConfirmed,false);\n`;
  await writeFile(join(temp, 'consumer.cjs'), cjsConsumer);
  execFileSync(process.execPath, ['consumer.cjs'], { cwd: temp, stdio: 'pipe' });
  const bin = runCli(['--help']);
  assert.match(bin, /--error/);
  assert.match(bin, /--help, -h/);
  const installedManifest = JSON.parse(await readFile(join(installedRoot, 'package.json'), 'utf8'));
  for (const option of ['--version', '-v']) {
    const output = runCli([option]);
    assert.equal(output, `${installedManifest.version}\n`);
  }
  if (isWindows) {
    const winBin = join(temp, 'node_modules/.bin/error-to-test.cmd');
    await stat(winBin);
    const winVersion = execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', winBin, '--version'], { cwd: temp, encoding: 'utf8', timeout: 30_000 });
    assert.equal(winVersion.trim(), installedManifest.version);
  }
  const installedSkill = await readFile(join(installedRoot, 'skills/error-to-test/SKILL.md'), 'utf8');
  assert.match(installedSkill, /references\/workflow\.md/);
  assert.match(installedSkill, /trace BUNDLE --event-id ID/);
  const installedWorkflow = await readFile(join(installedRoot, 'skills/error-to-test/references/workflow.md'), 'utf8');
  assert.ok(installedWorkflow.includes('error-to-test analyze'));
  assert.ok(installedWorkflow.includes('error-to-test trace'));
  const errorFile = join(temp, 'observed-error.txt');
  const initial = join(temp, 'initial');
  const profileFile = join(temp, 'review-profile.json');
  const reviewed = join(temp, 'with-profile');
  await writeFile(errorFile, 'TypeError: missing item\n    at render (/app.js:10:2)');
  runCli(['analyze', '--input', errorFile, '--page', '/items', '--runtime', 'browser', '--out', initial]);
  const initialAnalysis = JSON.parse(await readFile(join(initial, 'analysis.json'), 'utf8'));
  const eventId = initialAnalysis.groups[0].eventIds[0];
  const installedTrace = JSON.parse(runCli(['trace', initial, '--event-id', eventId, '--format', 'json']));
  assert.equal(installedTrace.schemaVersion, 'error-to-test/trace-1');
  assert.equal(installedTrace.found, true);
  assert.equal(installedTrace.matches[0].cases[0].status, 'not-run');
  await writeFile(join(temp, 'trace-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {readEventTrace,renderEventTrace} from '@ihyeon/error-to-test';\nconst trace=await readEventTrace(process.argv[2],process.argv[3]);\nassert.equal(trace.found,true);\nassert.match(renderEventTrace(trace),/Event trace/);\n`);
  execFileSync(process.execPath, ['trace-consumer.mjs', initial, eventId], { cwd: temp, stdio: 'pipe' });
  await writeFile(join(temp, 'trace-consumer.cjs'), `const assert=require('node:assert/strict');\nconst {readEventTrace,renderEventTrace}=require('@ihyeon/error-to-test');\n(async()=>{const trace=await readEventTrace(process.argv[2],process.argv[3]);assert.equal(trace.found,true);assert.match(renderEventTrace(trace),/Event trace/);})();\n`);
  execFileSync(process.execPath, ['trace-consumer.cjs', initial, eventId], { cwd: temp, stdio: 'pipe' });
  const absentTrace = spawnCli(['trace', initial, '--event-id', 'absent', '--format', 'json']);
  assert.equal(absentTrace.status, 2);
  assert.equal(JSON.parse(absentTrace.stdout).found, false);
  runCli(['init-profile', initial, '--out', profileFile]);
  const profile = JSON.parse(await readFile(profileFile, 'utf8'));
  assert.equal(profile.scenarios.length, 1);
  assert.equal(profile.scenarios[0].expectedSource, '');
  assert.deepEqual(profile.scenarios[0].steps, [{ type: 'open', path: '/items' }]);
  Object.assign(profile.scenarios[0], {
    requirement: 'The empty state appears', expectedSource: 'Demo requirement', setupConfirmed: true, questions: [],
    steps: [{ type: 'open', path: '/items' }, { type: 'act', instruction: 'Open the missing item' },
      { type: 'assertVisible', locator: { by: 'role', value: 'status' }, visible: true }],
  });
  await writeFile(profileFile, JSON.stringify(profile));
  runCli(['analyze', '--input', errorFile, '--page', '/items', '--runtime', 'browser', '--profile', profileFile, '--out', reviewed]);
  const refined = JSON.parse(await readFile(join(reviewed, 'analysis.json'), 'utf8'));
  assert.equal(refined.candidates[0].state, 'draft');
  const refinedSuite = JSON.parse(await readFile(join(reviewed, 'cases/error-to-test.json'), 'utf8'));
  assert.ok(refinedSuite.cases[0].questions.some(question => question.includes('Review this draft')));
  assert.match(runCli(['verify', reviewed, '--input', errorFile, '--profile', profileFile]), /Suite: present; review: pending; original input: checked/);
  const extensionInput = join(temp, 'additional-errors.jsonl');
  const extensionBundle = join(temp, 'additional-analysis');
  const expandedFile = join(temp, 'expanded-profile.json');
  await writeFile(extensionInput, [
    { id: 'known', message: 'TypeError: missing item', stack: '    at render (/app.js:10:2)' },
    { id: 'new', message: 'ReferenceError: selection is not defined', stack: '    at select (/app.js:20:2)' },
  ].map(error => JSON.stringify(error)).join('\n'));
  runCli(['analyze', '--input', extensionInput, '--format', 'jsonl', '--page', '/items', '--runtime', 'browser', '--out', extensionBundle]);
  runCli(['init-profile', extensionBundle, '--profile', profileFile, '--out', expandedFile]);
  const expanded = JSON.parse(await readFile(expandedFile, 'utf8'));
  assert.equal(expanded.name, profile.name);
  assert.equal(expanded.scenarios.length, 2);
  assert.deepEqual(expanded.scenarios[0], profile.scenarios[0]);
  assert.equal(expanded.scenarios[1].requirement, '');
  assert.equal(expanded.scenarios[1].expectedSource, '');
  assert.equal(expanded.scenarios[1].setupConfirmed, false);
  assert.ok(expanded.scenarios[1].questions.length);
  await writeFile(join(temp, 'profile-extension-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {readFile} from 'node:fs/promises';\nimport {createProfileTemplate} from '@ihyeon/error-to-test';\nconst analysis=JSON.parse(await readFile(process.argv[2],'utf8'));\nconst profile=await readFile(process.argv[3],'utf8');\nconst expected=JSON.parse(await readFile(process.argv[4],'utf8'));\nassert.deepEqual(createProfileTemplate(analysis,{profile}),expected);\nassert.deepEqual(createProfileTemplate(analysis,{profile:JSON.parse(profile)}),expected);\n`);
  execFileSync(process.execPath, ['profile-extension-consumer.mjs', join(extensionBundle, 'analysis.json'), profileFile, expandedFile], { cwd: temp, stdio: 'pipe' });
  Object.assign(expanded.scenarios[1], {
    requirement: 'Selection is shown', expectedSource: 'Reviewed demo requirement', setupConfirmed: true, questions: [],
    preconditions: ['Demo data is ready'], steps: [{ type: 'open', path: '/items' },
      { type: 'assertVisible', locator: { by: 'text', value: 'Selection' }, visible: true }],
  });
  await writeFile(expandedFile, JSON.stringify(expanded));
  const extendedAnalysis = join(temp, 'extended-analysis');
  runCli(['analyze', '--input', extensionInput, '--format', 'jsonl', '--page', '/items', '--runtime', 'browser', '--profile', expandedFile, '--out', extendedAnalysis]);
  const extended = JSON.parse(await readFile(join(extendedAnalysis, 'analysis.json'), 'utf8'));
  assert.equal(extended.candidates.length, 2);
  assert.ok(extended.candidates.every(candidate => candidate.state === 'draft'));
  assert.equal(extended.candidates.find(candidate => candidate.ruleId === profile.scenarios[0].id).id, refined.candidates[0].id);
  assert.ok(JSON.parse(await readFile(join(extendedAnalysis, 'cases/error-to-test.json'), 'utf8')).cases.every(test => test.questions.some(question => question.includes('Review this draft'))));
  const readinessCli = args => spawnCli(['readiness', ...args]);
  const pendingReadiness = readinessCli([extendedAnalysis, '--format', 'json']);
  assert.equal(pendingReadiness.status, 2, pendingReadiness.stderr);
  assert.equal(pendingReadiness.stderr, '');
  const pendingSummary = JSON.parse(pendingReadiness.stdout);
  assert.equal(pendingSummary.schemaVersion, 'error-to-test/readiness-1');
  assert.equal(pendingSummary.status, 'blocked');
  assert.equal(pendingSummary.counts.draft, 2);
  assert.equal(pendingSummary.counts.ready, 0);
  assert.ok(pendingSummary.cases.every(test => test.blockers.length));
  const executionReady = join(temp, 'execution-ready');
  runCli(['analyze', '--input', extensionInput, '--format', 'jsonl', '--page', '/items', '--runtime', 'browser', '--profile', expandedFile, '--reviewed', '--out', executionReady]);
  const readyReadiness = readinessCli([executionReady, '--format', 'json']);
  assert.equal(readyReadiness.status, 0, readyReadiness.stderr);
  const readySummary = JSON.parse(readyReadiness.stdout);
  assert.equal(readySummary.status, 'ready');
  assert.equal(readySummary.counts.ready, 2);
  assert.ok(readySummary.cases.every(test => test.blockers.length === 0));
  const prepared = join(temp, 'prepared');
  runCli(['prepare-run', executionReady, '--out', prepared, '--input', extensionInput, '--profile', expandedFile]);
  for (const file of ['cases/error-to-test.json', 'flows/error-to-test.md']) {
    assert.deepEqual(await readFile(join(prepared, file)), await readFile(join(executionReady, file)));
  }
  assert.deepEqual(JSON.parse(await readFile(join(prepared, 'flowqa.config.json'), 'utf8')).targets, {});
  const replacementProfileFile = join(temp, 'replacement-profile.json');
  const replacementProfile = JSON.parse(JSON.stringify(expanded));
  replacementProfile.name = 'Confirmed replacement profile';
  replacementProfile.scenarios[0].requirement = 'The missing item displays the reviewed empty state';
  const replacementProfileText = '\uFEFF' + JSON.stringify(replacementProfile);
  await writeFile(replacementProfileFile, replacementProfileText);
  const refinedFromBundle = join(temp, 'refined-from-bundle');
  runCli(['refine', executionReady, '--profile', replacementProfileFile, '--out', refinedFromBundle]);
  const refinedAnalysis = JSON.parse(await readFile(join(refinedFromBundle, 'analysis.json'), 'utf8'));
  const sourceAnalysis = JSON.parse(await readFile(join(executionReady, 'analysis.json'), 'utf8'));
  const sourceProvenance = JSON.parse(await readFile(join(executionReady, 'provenance.json'), 'utf8'));
  assert.deepEqual(refinedAnalysis.groups, sourceAnalysis.groups);
  assert.deepEqual(refinedAnalysis.coverage, sourceAnalysis.coverage);
  assert.equal(refinedAnalysis.source.sha256, sourceAnalysis.source.sha256);
  assert.notEqual(refinedAnalysis.source.profileSha256, sourceAnalysis.source.profileSha256);
  assert.equal(refinedAnalysis.refinement.sourceAnalysisSha256, sourceProvenance.analysisSha256);
  assert.equal(refinedAnalysis.refinement.sourceProfileSha256, sourceProvenance.profileSha256);
  assert.equal(refinedAnalysis.candidates.length, 2);
  const refinementReadiness = readinessCli([refinedFromBundle, '--format', 'json']);
  assert.equal(refinementReadiness.status, 2, refinementReadiness.stderr);
  assert.equal(JSON.parse(refinementReadiness.stdout).reviewed, false);
  assert.match(runCli(['verify', refinedFromBundle, '--input', extensionInput, '--profile', replacementProfileFile]), /original input: checked/);
  await writeFile(join(temp, 'refinement-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {readFile} from 'node:fs/promises';\nimport {refineBundle} from '@ihyeon/error-to-test';\nconst [source,profile,output]=process.argv.slice(2);\nassert.deepEqual(await refineBundle(source,await readFile(profile,'utf8')),JSON.parse(await readFile(output+'/analysis.json','utf8')));\n`);
  execFileSync(process.execPath, ['refinement-consumer.mjs', executionReady, replacementProfileFile, refinedFromBundle], { cwd: temp, stdio: 'pipe' });
  const noCandidates = join(temp, 'no-candidates');
  runCli(['analyze', '--input', extensionInput, '--format', 'jsonl', '--min-count', '2', '--out', noCandidates]);
  const emptyReadiness = readinessCli([noCandidates, '--format', 'json']);
  assert.equal(emptyReadiness.status, 2, emptyReadiness.stderr);
  assert.equal(JSON.parse(emptyReadiness.stdout).status, 'empty');
  const invalidReadiness = readinessCli([executionReady, '--out', join(temp, 'unsupported.json')]);
  assert.equal(invalidReadiness.status, 1);
  assert.equal(invalidReadiness.stdout, '');
  await writeFile(join(temp, 'readiness-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {readReadiness,renderReadiness} from '@ihyeon/error-to-test';\nconst summary=await readReadiness(process.argv[2]);\nassert.equal(summary.status,'ready');\nassert.equal(summary.counts.ready,2);\nassert.match(renderReadiness(summary),/readiness/i);\n`);
  execFileSync(process.execPath, ['readiness-consumer.mjs', executionReady], { cwd: temp, stdio: 'pipe' });
  assert.equal(await readFile(profileFile, 'utf8'), JSON.stringify(profile));
  assert.match(runCli(['verify', extendedAnalysis, '--input', extensionInput, '--profile', expandedFile]), /original input: checked/);
  const noRuns = JSON.parse(runCli(['results', reviewed, '--format', 'json']));
  assert.equal(noRuns.runCount, 0);
  assert.equal(noRuns.counts['not-run'], 1);
  const runProvenance = JSON.parse(await readFile(join(reviewed, 'provenance.json'), 'utf8'));
  let latestRunId;
  for (const [status, finishedAt] of [['failed', '2026-11-03T01:01:00Z'], ['blocked', '2026-11-03T01:02:00Z']]) {
    const runId = randomUUID();
    const reportFile = join(temp, `${runId}.json`);
    await writeFile(reportFile, JSON.stringify({
      schemaVersion: 'flow-qa/report-1', runId, suiteHash: runProvenance.suiteSha256,
      startedAt: '2026-11-03T01:00:00Z', finishedAt, status,
      cases: runProvenance.mappings.map(mapping => ({ id: mapping.caseId, status, reason: 'Reported outcome; token=demo-private' })),
    }));
    runCli(['link-run', reviewed, '--report', reportFile]);
    latestRunId = runId;
  }
  const summaryFile = join(temp, 'run-summary.json');
  runCli(['results', reviewed, '--format', 'json', '--out', summaryFile]);
  const summaryText = await readFile(summaryFile, 'utf8');
  const summary = JSON.parse(summaryText);
  assert.equal(summary.schemaVersion, 'error-to-test/run-summary-1');
  assert.equal(summary.runCount, 2);
  assert.equal(summary.latestRun.runId, latestRunId);
  assert.equal(summary.counts.blocked, 1);
  assert.equal(summary.counts.failed, 0);
  assert.ok(!summaryText.includes('demo-private'));
  const resultGate = args => spawnCli(['results', ...args]);
  const failedResults = resultGate([reviewed, '--fail-on', 'error', '--fail-on', 'blocked', '--fail-on', 'blocked', '--format', 'json']);
  assert.equal(failedResults.status, 2, failedResults.stderr);
  assert.equal(failedResults.stdout, summaryText);
  assert.equal(failedResults.stderr, 'Results gate failed: 1 cases match --fail-on (blocked=1, error=0).\n');
  const passedResults = resultGate([reviewed, '--fail-on', 'failed', '--format', 'json']);
  assert.equal(passedResults.status, 0, passedResults.stderr);
  assert.equal(passedResults.stdout, summaryText);
  assert.equal(passedResults.stderr, 'Results gate passed: 0 cases match --fail-on (failed=0).\nOverall run: blocked. --fail-on checks case counts only.\n');
  const fullRun = resultGate([reviewed, '--require-pass', '--format', 'json']);
  assert.equal(fullRun.status, 2, fullRun.stderr);
  assert.equal(fullRun.stdout, summaryText);
  const resultGateFile = join(temp, 'failed-result-gate.md');
  const savedResults = resultGate([reviewed, '--fail-on', 'blocked', '--out', resultGateFile]);
  assert.equal(savedResults.status, 2, savedResults.stderr);
  const savedResultText = await readFile(resultGateFile, 'utf8');
  assert.equal(savedResultText, runCli(['results', reviewed]));
  if (!isWindows) assert.equal((await stat(resultGateFile)).mode & 0o777, 0o600);
  const overwrittenResults = resultGate([reviewed, '--fail-on', 'blocked', '--out', resultGateFile]);
  assert.equal(overwrittenResults.status, 1);
  assert.ok(!overwrittenResults.stderr.includes('Results gate'));
  assert.equal(await readFile(resultGateFile, 'utf8'), savedResultText);
  const emptyResultsGate = resultGate([noCandidates, '--fail-on', 'failed', '--format', 'json']);
  assert.equal(emptyResultsGate.status, 2, emptyResultsGate.stderr);
  assert.equal(emptyResultsGate.stderr, 'Results gate failed: no selected cases.\n');
  assert.equal(JSON.parse(emptyResultsGate.stdout).schemaVersion, 'error-to-test/run-summary-1');
  await writeFile(join(temp, 'summary-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {readRunSummary,renderRunSummary} from '@ihyeon/error-to-test';\nconst summary=await readRunSummary(process.argv[2]);\nassert.equal(summary.runCount,2);\nassert.equal(summary.counts.blocked,1);\nassert.ok(renderRunSummary(summary).includes(summary.latestRun.runId));\n`);
  execFileSync(process.execPath, ['summary-consumer.mjs', reviewed], { cwd: temp, stdio: 'pipe' });
  assert.match(runCli(['verify', reviewed, '--input', errorFile, '--profile', profileFile]), /original input: checked/);
  const comparisonSources = [];
  const comparisonBundles = [];
  for (const [side, release, sharedCount, uniqueMessage] of [
    ['baseline', 'r1', 2, 'Only in baseline'], ['current', 'r2', 3, 'Only in current'],
  ]) {
    const inputFile = join(temp, `${side}-errors.json`);
    const bundle = join(temp, `${side}-analysis`);
    const messages = [...Array(sharedCount).fill('Shared observed failure'), uniqueMessage];
    await writeFile(inputFile, JSON.stringify({ schemaVersion: 'error-to-test/manual-1', errors: messages.map((message, index) => ({
      id: `${side}-${index}`, project: 'demo', environment: 'test', release, type: 'javascript', runtime: 'browser',
      page: '/items', message, stack: 'at render (/app.js:1:1)',
    })) }));
    runCli(['analyze', '--input', inputFile, '--min-count', '3', '--top', '1', '--out', bundle]);
    comparisonSources.push(inputFile);
    comparisonBundles.push(bundle);
  }
  const comparison = JSON.parse(runCli(['compare', ...comparisonBundles, '--format', 'json']));
  assert.equal(comparison.schemaVersion, 'error-to-test/comparison-1');
  assert.deepEqual(comparison.counts, { 'only-current': 1, both: 1, 'only-baseline': 1 });
  assert.equal(comparison.baseline.recordCount, 3);
  assert.equal(comparison.current.recordCount, 4);
  assert.equal(comparison.issues.find(issue => issue.status === 'both').delta, 1);
  await writeFile(join(temp, 'comparison-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {compareBundles,renderComparison} from '@ihyeon/error-to-test';\nconst comparison=await compareBundles(process.argv[2],process.argv[3]);\nassert.equal(comparison.counts.both,1);\nassert.equal(comparison.issues.find(issue=>issue.status==='both').delta,1);\nassert.ok(renderComparison(comparison).includes('only-current'));\n`);
  execFileSync(process.execPath, ['comparison-consumer.mjs', ...comparisonBundles], { cwd: temp, stdio: 'pipe' });
  const runGate = args => spawnCli(['compare', ...comparisonBundles, ...args]);
  const failedGate = runGate(['--max-new', '0', '--format', 'json']);
  assert.equal(failedGate.status, 2, failedGate.stderr);
  assert.deepEqual(JSON.parse(failedGate.stdout), comparison);
  assert.equal(failedGate.stderr, 'Comparison gate failed: 1 only-current signatures exceed maximum 0.\n');
  const passedGate = runGate(['--max-new', '1', '--format', 'json']);
  assert.equal(passedGate.status, 0, passedGate.stderr);
  assert.deepEqual(JSON.parse(passedGate.stdout), comparison);
  assert.equal(passedGate.stderr, 'Comparison gate passed: 1 only-current signatures (maximum 1).\n');
  const gateFile = join(temp, 'failed-comparison.md');
  const savedGate = runGate(['--max-new', '0', '--out', gateFile]);
  assert.equal(savedGate.status, 2, savedGate.stderr);
  const gateMarkdown = await readFile(gateFile, 'utf8');
  assert.equal(gateMarkdown, runCli(['compare', ...comparisonBundles]));
  if (!isWindows) assert.equal((await stat(gateFile)).mode & 0o777, 0o600);
  const existingGateOutput = runGate(['--max-new', '0', '--out', gateFile]);
  assert.equal(existingGateOutput.status, 1);
  assert.equal(existingGateOutput.stdout, '');
  assert.ok(!existingGateOutput.stderr.includes('Comparison gate'));
  assert.equal(await readFile(gateFile, 'utf8'), gateMarkdown);
  const focused = join(temp, 'baseline-focused');
  runCli(['analyze', '--input', comparisonSources[1], '--baseline', comparisonBundles[0], '--top', '1', '--out', focused]);
  const focusedAnalysis = JSON.parse(await readFile(join(focused, 'analysis.json'), 'utf8'));
  const baselineProvenance = JSON.parse(await readFile(join(comparisonBundles[0], 'provenance.json'), 'utf8'));
  assert.equal(focusedAnalysis.groups.length, 2);
  assert.equal(focusedAnalysis.candidates.length, 1);
  assert.equal(focusedAnalysis.candidates[0].groupId, focusedAnalysis.groups.find(group => group.message === 'Only in current').id);
  assert.equal(focusedAnalysis.selection.mode, 'only-current');
  assert.equal(focusedAnalysis.selection.baseline.analysisSha256, baselineProvenance.analysisSha256);
  assert.equal(focusedAnalysis.selection.onlyCurrentGroupCount, 1);
  assert.equal(focusedAnalysis.selection.excludedGroupCount, 1);
  assert.match(await readFile(join(focused, 'report.md'), 'utf8'), /Baseline candidate selection/);
  assert.match(runCli(['verify', focused, '--input', comparisonSources[1]]), /original input: checked/);
  const explicitId = focusedAnalysis.groups.find(group => group.message === 'Only in current').id;
  const explicit = join(temp, 'explicit-group');
  runCli(['analyze', '--input', comparisonSources[1], '--group', explicitId, '--group', explicitId, '--top', '1', '--out', explicit]);
  const explicitAnalysis = JSON.parse(await readFile(join(explicit, 'analysis.json'), 'utf8'));
  assert.deepEqual(explicitAnalysis.groups, focusedAnalysis.groups);
  assert.deepEqual(explicitAnalysis.source, focusedAnalysis.source);
  assert.deepEqual(explicitAnalysis.coverage, focusedAnalysis.coverage);
  assert.deepEqual(explicitAnalysis.groupFilter, { groupIds: [explicitId] });
  assert.deepEqual(explicitAnalysis.candidates.map(candidate => candidate.groupId), [explicitId]);
  const installedCoverage = JSON.parse(runCli(['coverage', explicit, '--format', 'json']));
  assert.equal(installedCoverage.schemaVersion, 'error-to-test/coverage-1');
  assert.deepEqual(installedCoverage.counts, { observedGroups: 2, selectedGroups: 1, unselectedGroups: 1, blockedGroups: 1, reviewReadyGroups: 0 });
  assert.equal(installedCoverage.groups.find(group => group.groupId !== explicitId).status, 'unselected');
  await writeFile(join(temp, 'coverage-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {readCoverage,renderCoverage} from '@ihyeon/error-to-test';\nconst summary=await readCoverage(process.argv[2]);\nassert.equal(summary.counts.unselectedGroups,1);\nassert.match(renderCoverage(summary),/Unselected: 1/);\n`);
  execFileSync(process.execPath, ['coverage-consumer.mjs', explicit], { cwd: temp, stdio: 'pipe' });
  assert.match(await readFile(join(explicit, 'report.md'), 'utf8'), /Explicit group selection/);
  assert.match(runCli(['verify', explicit, '--input', comparisonSources[1]]), /original input: checked/);
  assert.deepEqual(JSON.parse(runCli(['compare', comparisonBundles[0], explicit, '--format', 'json'])).counts, comparison.counts);
  const invalidGroup = spawnCli(['analyze', '--input', comparisonSources[1], '--group', 'group-0000000000000000', '--out', join(temp, 'unknown-group')]);
  assert.equal(invalidGroup.status, 1);
  assert.equal(invalidGroup.stdout, '');
  await writeFile(join(temp, 'group-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {readFile} from 'node:fs/promises';\nimport {analyzeErrors,analyzeWithBaseline} from '@ihyeon/error-to-test';\nconst [input,baseline,bundle,id]=process.argv.slice(2);\nconst content=await readFile(input,'utf8');\nassert.deepEqual(analyzeErrors(content,{groupIds:[id,id],top:1}),JSON.parse(await readFile(bundle+'/analysis.json','utf8')));\nconst analysis=await analyzeWithBaseline(content,baseline,{groupIds:[id]});\nassert.equal(analysis.selection.onlyCurrentGroupCount,1);\nassert.deepEqual(analysis.candidates.map(candidate=>candidate.groupId),[id]);\n`);
  execFileSync(process.execPath, ['group-consumer.mjs', comparisonSources[1], comparisonBundles[0], explicit, explicitId], { cwd: temp, stdio: 'pipe' });
  const issueText = runCli(['issue', explicit, '--group', explicitId]);
  assert.ok(issueText.includes(explicitId));
  assert.ok(issueText.includes(explicitAnalysis.source.sha256));
  assert.ok(issueText.includes('Only in current'));
  assert.ok(issueText.includes(explicitAnalysis.candidates[0].id));
  assert.ok(!issueText.includes('Shared observed failure'));
  const issueFile = join(temp, 'single-issue.md');
  runCli(['issue', explicit, '--group', explicitId, '--out', issueFile]);
  assert.equal(await readFile(issueFile, 'utf8'), issueText);
  if (!isWindows) assert.equal((await stat(issueFile)).mode & 0o777, 0o600);
  const existingIssue = spawnCli(['issue', explicit, '--group', explicitId, '--out', issueFile]);
  assert.equal(existingIssue.status, 1);
  assert.equal(await readFile(issueFile, 'utf8'), issueText);
  const unselectedIssue = runCli(['issue', comparisonBundles[1], '--group', explicitId]);
  assert.ok(unselectedIssue.includes('No selected TC candidates for this group'));
  assert.ok(unselectedIssue.includes('Only in current'));
  await writeFile(join(temp, 'issue-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {readFile} from 'node:fs/promises';\nimport {readIssueReport} from '@ihyeon/error-to-test';\nconst [bundle,id,file]=process.argv.slice(2);\nassert.equal(await readIssueReport(bundle,id),await readFile(file,'utf8'));\n`);
  execFileSync(process.execPath, ['issue-consumer.mjs', explicit, explicitId, issueFile], { cwd: temp, stdio: 'pipe' });
  await writeFile(join(temp, 'baseline-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {readFile} from 'node:fs/promises';\nimport {analyzeWithBaseline} from '@ihyeon/error-to-test';\nconst analysis=await analyzeWithBaseline(await readFile(process.argv[2],'utf8'),process.argv[3],{top:1});\nassert.deepEqual(analysis,JSON.parse(await readFile(process.argv[4],'utf8')));\n`);
  execFileSync(process.execPath, ['baseline-consumer.mjs', comparisonSources[1], comparisonBundles[0], join(focused, 'analysis.json')], { cwd: temp, stdio: 'pipe' });
  const unchanged = join(temp, 'baseline-unchanged');
  runCli(['analyze', '--input', comparisonSources[0], '--baseline', comparisonBundles[0], '--out', unchanged]);
  assert.equal(JSON.parse(await readFile(join(unchanged, 'analysis.json'), 'utf8')).candidates.length, 0);
  assert.match(runCli(['verify', unchanged]), /Suite: none/);
  const combined = join(temp, 'combined-inputs');
  const combinedInputs = [comparisonSources[0], comparisonSources[1], comparisonSources[0]];
  const inputArgs = combinedInputs.flatMap(input => ['--input', input]);
  runCli(['analyze', ...inputArgs, '--min-count', '3', '--top', '1', '--out', combined]);
  const combinedAnalysis = JSON.parse(await readFile(join(combined, 'analysis.json'), 'utf8'));
  assert.equal(combinedAnalysis.source.inputs.length, 3);
  assert.equal(combinedAnalysis.coverage.inputCount, 10);
  assert.equal(combinedAnalysis.coverage.duplicates, 3);
  assert.equal(combinedAnalysis.groups.length, 4);
  assert.equal(combinedAnalysis.candidates.length, 1);
  assert.match(runCli(['verify', combined, ...inputArgs]), /original input: checked/);
  assert.throws(() => runCli(['verify', combined, '--input', comparisonSources[0], '--input', comparisonSources[1]]));
  await writeFile(join(temp, 'multi-input-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {readFile} from 'node:fs/promises';\nimport {analyzeErrors,analyzeWithBaseline,verifyBundle,parseInput} from '@ihyeon/error-to-test';\nconst [bundle,...paths]=process.argv.slice(2);\nconst contents=await Promise.all(paths.map(path=>readFile(path,'utf8')));\nconst analysis=analyzeErrors(contents,{minCount:3,top:1});\nassert.deepEqual(analysis,JSON.parse(await readFile(bundle+'/analysis.json','utf8')));\nassert.equal(parseInput(contents).coverage.duplicates,3);\nassert.equal((await verifyBundle(bundle,{input:contents})).sourceChecked,true);\nassert.equal((await analyzeWithBaseline(contents,bundle)).candidates.length,0);\nassert.deepEqual(analyzeErrors([contents[0]]),analyzeErrors(contents[0]));\n`);
  execFileSync(process.execPath, ['multi-input-consumer.mjs', combined, ...combinedInputs], { cwd: temp, stdio: 'pipe' });
  const jsonlInput = join(temp, 'current-errors.jsonl');
  const jsonlBundle = join(temp, 'jsonl-focused');
  const jsonlErrors = JSON.parse(await readFile(comparisonSources[1], 'utf8')).errors;
  await writeFile(jsonlInput, '\uFEFF\r\n' + jsonlErrors.map(error => JSON.stringify(error)).join('\r\n') + '\r\n');
  runCli(['analyze', '--input', jsonlInput, '--format', 'jsonl', '--baseline', comparisonBundles[0], '--top', '1', '--out', jsonlBundle]);
  const jsonlAnalysis = JSON.parse(await readFile(join(jsonlBundle, 'analysis.json'), 'utf8'));
  assert.equal(jsonlAnalysis.coverage.kind, 'manual-jsonl');
  assert.equal(jsonlAnalysis.coverage.frequency, 'submitted-reports');
  assert.equal(jsonlAnalysis.coverage.inputCount, 4);
  assert.equal(jsonlAnalysis.selection.excludedGroupCount, 1);
  assert.equal(jsonlAnalysis.candidates.length, 1);
  assert.equal(jsonlAnalysis.candidates[0].groupId, focusedAnalysis.candidates[0].groupId);
  assert.match(runCli(['verify', jsonlBundle, '--input', jsonlInput]), /original input: checked/);
  assert.deepEqual(JSON.parse(runCli(['compare', comparisonBundles[0], jsonlBundle, '--format', 'json'])).counts, comparison.counts);
  await writeFile(join(temp, 'jsonl-consumer.mjs'), `import assert from 'node:assert/strict';\nimport {readFile} from 'node:fs/promises';\nimport {analyzeWithBaseline} from '@ihyeon/error-to-test';\nconst analysis=await analyzeWithBaseline(await readFile(process.argv[2],'utf8'),process.argv[3],{format:'jsonl',top:1});\nassert.deepEqual(analysis,JSON.parse(await readFile(process.argv[4],'utf8')));\n`);
  execFileSync(process.execPath, ['jsonl-consumer.mjs', jsonlInput, comparisonBundles[0], join(jsonlBundle, 'analysis.json')], { cwd: temp, stdio: 'pipe' });
  const jsonlExample = join(temp, 'jsonl-example');
  runCli(['analyze', '--input', join(installedRoot, 'examples/manual.jsonl'), '--format', 'jsonl', '--min-count', '2', '--out', jsonlExample]);
  const exampleAnalysis = JSON.parse(await readFile(join(jsonlExample, 'analysis.json'), 'utf8'));
  assert.equal(exampleAnalysis.groups.length, 2);
  assert.equal(exampleAnalysis.candidates.length, 1);
  assert.equal(exampleAnalysis.candidates[0].state, 'needs-context');
  for (let index = 0; index < comparisonBundles.length; index++) {
    assert.match(runCli(['verify', comparisonBundles[index], '--input', comparisonSources[index]]), /original input: checked/);
  }
  const koreanRoot = join(temp, '한국어 경로 테스트');
  const koreanInput = join(koreanRoot, '오류 목록.txt');
  const koreanBundle = join(koreanRoot, '분석 결과');
  await mkdir(koreanRoot, { recursive: true });
  await writeFile(koreanInput, 'TypeError: missing korean item\n    at render (/app.js:12:4)');
  runCli(['analyze', '--input', koreanInput, '--page', '/items', '--runtime', 'browser', '--out', koreanBundle]);
  assert.match(runCli(['verify', koreanBundle, '--input', koreanInput]), /original input: checked/);
  const koreanAnalysis = JSON.parse(await readFile(join(koreanBundle, 'analysis.json'), 'utf8'));
  const koreanTrace = JSON.parse(runCli(['trace', koreanBundle, '--event-id', koreanAnalysis.groups[0].eventIds[0], '--format', 'json']));
  assert.equal(koreanTrace.found, true);
  await verifyUnicodeHandoff({ root: koreanRoot, packageRoot: installedRoot, runCli });
  // The README selects just the recurring example. The unresolved manual case must still block a full run.
  const exampleSource = ['--input', join(installedRoot, 'examples/errors.json'), '--profile', join(installedRoot, 'examples/profile.json')];
  const exampleReviewed = join(temp, 'example-reviewed');
  const exampleWorkspace = join(temp, 'example-workspace');
  runCli(['analyze', ...exampleSource, '--reviewed', '--out', join(temp, 'all-examples')]);
  const blocked = spawnCli(['prepare-run', join(temp, 'all-examples'), '--out', exampleWorkspace, ...exampleSource]);
  assert.equal(blocked.status, 2, blocked.stderr);
  await assert.rejects(stat(exampleWorkspace), { code: 'ENOENT' });
  runCli(['analyze', ...exampleSource, '--min-count', '2', '--reviewed', '--out', exampleReviewed]);
  runCli(['prepare-run', exampleReviewed, '--out', exampleWorkspace, ...exampleSource]);
  const exampleSuite = JSON.parse(await readFile(join(exampleWorkspace, 'cases/error-to-test.json'), 'utf8'));
  assert.equal(exampleSuite.cases.length, 1);
  assert.deepEqual(exampleSuite.cases[0].questions, []);
  const reports = [];
  for (let run = 0; run < 2; run++) {
    const output = runNpm(['run', 'demo', '--prefix', installedRoot], { cwd: temp, encoding: 'utf8', env: npmEnvironment, timeout: 30_000 });
    const report = output.match(/^Review (.+)$/m)?.[1];
    assert.ok(report, 'The demo must print its report path.');
    reports.push({ path: report, content: await readFile(report, 'utf8') });
    const verified = runCli(['verify', dirname(report), '--input', join(installedRoot, 'examples/errors.json'), '--profile', join(installedRoot, 'examples/profile.json')]);
    assert.match(verified, /Suite: present; review: pending; original input: checked/);
  }
  assert.notEqual(reports[0].path, reports[1].path);
  assert.equal(await readFile(reports[0].path, 'utf8'), reports[0].content);
  console.log('Packed package, independent ESM+CJS import/require, installed CLI event trace/issue report/results CI gate/refinement/group selection/coverage/readiness/profile extension/results/comparison with CI limits/baseline/multi-input/JSONL/Unicode path workflows, and repeatable demo: PASS (offline; no runtime dependencies).');
} finally { await rm(temp, { recursive: true, force: true }); }
