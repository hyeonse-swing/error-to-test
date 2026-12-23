import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { copyFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { startReviewCli } from './review-browser-fixture.mjs';

export async function verifyUnicodeHandoff({ root, packageRoot, runCli }) {
  const input = join(root, '합성 오류 목록.json');
  const profile = join(root, '검토 프로필.json');
  await copyFile(join(packageRoot, 'examples/errors.json'), input);
  await copyFile(join(packageRoot, 'examples/profile.json'), profile);
  const source = join(root, '초기 분석');
  const flags = ['--input', input, '--profile', profile];
  runCli(['analyze', ...flags, '--min-count', '2', '--out', source]);

  const initialOut = join(root, '초안 저장');
  const resumedOut = join(root, '검토 재개');
  const executable = join(packageRoot, 'bin/error-to-test.mjs');
  const open = (out, options = []) => startReviewCli(
    [source, ...flags, '--out', out, '--port', '0', ...options], { executable, cwd: root },
  );
  let review;
  const request = async (action, body) => {
    const response = await fetch(review.origin + '/api/' + action, {
      signal: AbortSignal.timeout(10_000),
      ...(body === undefined ? {} : {
        method: 'POST',
        headers: { Origin: review.origin, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
    const result = await response.json();
    assert.equal(response.status, 200, `Review ${action}: ${result.error ?? response.status}`);
    return result;
  };
  try {
    review = await open(initialOut);
    const initial = await request('session');
    assert.equal(initial.sourceChecked, true);
    const requirement = '상품 정보가 없으면 대체 안내를 표시한다.';
    initial.profile.scenarios[0].requirement = requirement;
    const saved = await request('draft', { profile: initial.profile });
    assert.match(saved.file, /^draft-[0-9a-f-]+\.json$/);

    await review.stop();
    review = undefined;
    review = await open(resumedOut, ['--draft', join(initialOut, saved.file)]);
    const restored = await request('session');
    assert.equal(restored.profile.scenarios[0].requirement, requirement);
    const payload = { profile: restored.profile };
    const preview = await request('preview', payload);
    const generated = await request('generate', { ...payload, profileHash: preview.profileHash });
    const approved = await request('acknowledge', { folder: generated.folder, confirmed: true });
    assert.equal(approved.readiness.status, 'ready');
    assert.equal(approved.readiness.counts.ready, 1);

    const bundle = join(resumedOut, approved.folder);
    const workspace = join(root, '실행 작업 공간');
    runCli(['prepare-run', bundle, '--out', workspace, '--input', input, '--profile', join(resumedOut, generated.file)]);
    const suite = JSON.parse(await readFile(join(workspace, 'cases/error-to-test.json'), 'utf8'));
    assert.equal(suite.cases.length, 1);
    const { suiteSha256, mappings } = JSON.parse(await readFile(join(bundle, 'provenance.json'), 'utf8'));
    assert.equal(mappings[0].caseId, suite.cases[0].id);

    // Use a synthetic report so this package's minimum Node runtime can test
    // the file handoff even when a full Flow QA runner needs a newer runtime.
    const report = join(root, '합성 실행 보고서.json');
    const runId = randomUUID();
    await writeFile(report, JSON.stringify({
      schemaVersion: 'flow-qa/report-1', runId, suiteHash: suiteSha256, status: 'passed',
      startedAt: '2026-10-13T00:00:00Z', finishedAt: '2026-10-13T00:01:00Z',
      target: { name: 'synthetic', url: 'http://127.0.0.1:4173/' },
      cases: [{ id: suite.cases[0].id, status: 'passed' }],
    }));
    runCli(['link-run', bundle, '--report', report]);
    const summaryPath = join(root, '실행 결과 요약.json');
    runCli(['results', bundle, '--require-pass', '--format', 'json', '--out', summaryPath]);
    const summary = JSON.parse(await readFile(summaryPath, 'utf8'));
    assert.equal(summary.latestRun.runId, runId);
    assert.equal(summary.counts.passed, 1);
    assert.deepEqual(JSON.parse(runCli(['results', bundle, '--require-pass', '--format', 'json'])), summary);
    console.log('Unicode and spaces: installed analyze, draft/resume, prepare-run, link-run with a synthetic report, and results reread passed.');
  } finally {
    if (review) await review.stop();
  }
}
