import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { analyzeErrors } from '../src/analysis.ts';
import { readVerifiedBundle, writeBundle } from '../src/artifacts.ts';
import { openReview } from '../src/review-session.ts';
import { startReview } from '../src/review-server.ts';
import { readReadiness } from '../src/readiness.ts';

async function fixture() {
  const base = await mkdtemp(join(tmpdir(), 'error-review-'));
  const sample = JSON.parse(await readFile(new URL('../examples/errors.json', import.meta.url), 'utf8'));
  sample.events = sample.events.filter((event: {type: string}) => event.type !== 'manual');
  const input = JSON.stringify(sample);
  const profile = await readFile(new URL('../examples/profile.json', import.meta.url), 'utf8');
  const source = join(base, 'original');
  await writeBundle(source, analyzeErrors(input, { profile }));
  return { base, input, source, profile, output: join(base, 'session') };
}

test('local review keeps original evidence, verifies previews and gates workspace creation on the reviewed result', async t => {
  const opts = await fixture(); t.after(() => rm(opts.base, {recursive: true, force: true}));
  const original = await readVerifiedBundle(opts.source);
  const app = await openReview(opts);
  const state = app.state();
  assert.equal(state.sourceChecked, true);
  const profile = state.profile!;
  assert.equal(profile.scenarios.length, 2);
  const pendingAnswer = structuredClone(profile);
  pendingAnswer.scenarios[0]!.requirement = '';
  const saved = await app.execute('draft', {profile: pendingAnswer});
  const draft = await readFile(join(opts.output, saved.file!), 'utf8');
  const restored = await openReview({...opts, output: join(opts.base, 'second'), draft});
  assert.equal(restored.state().profile?.scenarios[0]?.requirement, '');
  const stepText = { [pendingAnswer.scenarios[0]!.id]: '[{\n  "type": "assertText",' };
  const unfinished = await app.execute('draft', { profile: pendingAnswer, stepText });
  const unfinishedDraft = await readFile(join(opts.output, unfinished.file!), 'utf8');
  const resumed = await openReview({ ...opts, output: join(opts.base, 'resumed'), draft: unfinishedDraft });
  assert.deepEqual(resumed.state().stepText, stepText);
  assert.deepEqual(resumed.state().profile?.scenarios[0]?.steps, profile.scenarios[0]?.steps);
  assert.deepEqual(restored.state().stepText, {});
  const incompleteStructure = structuredClone(profile);
  Object.assign(incompleteStructure.scenarios[0]!, { steps: [{ type: 'assertText' }] });
  const structuralText = { [profile.scenarios[0]!.id]: '[{"type":"assertText"}]' };
  const structurallyIncomplete = await app.execute('draft', { profile: incompleteStructure, stepText: structuralText });
  const structuralDraft = await readFile(join(opts.output, structurallyIncomplete.file!), 'utf8');
  const reopened = await openReview({ ...opts, output: join(opts.base, 'reopened'), draft: structuralDraft });
  assert.deepEqual(reopened.state().stepText, structuralText);
  assert.deepEqual(reopened.state().profile?.scenarios[0]?.steps, profile.scenarios[0]?.steps);
  await assert.rejects(app.execute('preview', { profile: incompleteStructure }), /locator|expected/);
  await assert.rejects(app.execute('preview', { profile, stepText }), /Resolve the draft step text/);
  await assert.rejects(app.execute('draft', { profile, stepText: { missing: '[' } }), /original rule/);
  await assert.rejects(app.execute('draft', { profile, stepText: {
    [pendingAnswer.scenarios[0]!.id]: '{"password": "fixture-secret",',
  } }), /sensitive/);
  await assert.rejects(app.execute('draft', { profile, stepText: {
    [pendingAnswer.scenarios[0]!.id]: '[{"type":"fill","locator":{"by":"label","value":"Password"},"value":"fixture-only"},{"type":"assertText"}]',
  } }), /sensitive/);
  await assert.rejects(openReview({...opts, output: join(opts.base, 'wrong'), draft: draft.replace(/"fingerprint": "[0-9a-f]+"/, '"fingerprint": "other"')}), /does not match/);
  const preview = await app.execute('preview', {profile});
  await assert.rejects(app.execute('generate', {profile, profileHash: 'old'}), /Preview/);
  const generated = await app.execute('generate', {profile, profileHash: preview.profileHash});
  assert.equal(generated.readiness?.reviewed, false);
  await assert.rejects(app.execute('prepare', {folder: generated.folder}), /reviewed/);
  await assert.rejects(app.execute('acknowledge', {folder: generated.folder}), /Explicit review/);
  const savedPath = join(opts.output, generated.file!);
  const baselineProfile = await readFile(savedPath, 'utf8');
  await writeFile(savedPath, baselineProfile + '\n');
  await assert.rejects(app.execute('acknowledge', {folder: generated.folder, confirmed:true}), /Profile changed/);
  await writeFile(savedPath, baselineProfile);
  const acknowledged = await app.execute('acknowledge', {folder: generated.folder, confirmed:true});
  assert.equal(acknowledged.readiness?.status, 'ready');
  const result = await app.execute('prepare', {folder: acknowledged.folder});
  await writeFile(savedPath, baselineProfile + '\n');
  await assert.rejects(app.execute('prepare', {folder: acknowledged.folder}), /Profile changed/);
  await writeFile(savedPath, baselineProfile);
  const reviewed = join(opts.output, acknowledged.folder!);
  assert.deepEqual(acknowledged.readiness, await readReadiness(reviewed));
  const canonical = await readVerifiedBundle(reviewed, {input: opts.input, profile: await readFile(join(opts.output,generated.file!), 'utf8')});
  assert.equal(await readFile(join(opts.output,result.folder!,'cases/error-to-test.json'),'utf8'), canonical.suiteText);
  assert.deepEqual(await readVerifiedBundle(opts.source), original);
  await writeFile(join(opts.source, 'report.md'), 'edited');
  await assert.rejects(app.execute('draft', {profile}), /STALE_BUNDLE/);
});

test('review preserves questions even after acknowledgment and rejects changed rule scope or sensitive steps', async t => {
  const opts = await fixture(); t.after(() => rm(opts.base, {recursive: true, force: true}));
  const app = await openReview(opts);
  const profile = app.state().profile!;
  const altered = structuredClone(profile);
  altered.scenarios[0]!.match = {release: 'other'};
  await assert.rejects(app.execute('draft', {profile: altered}), /scope/);
  const unsafe = structuredClone(profile);
  unsafe.scenarios[0]!.steps = [{type:'fill', locator:{by:'label',value:'password'},value:'synthetic credential'}];
  await assert.rejects(app.execute('draft', {profile: unsafe}), /sensitive/);
  profile.scenarios[0]!.questions = ['Which empty state should appear?'];
  const preview = await app.execute('preview', {profile});
  const generated = await app.execute('generate', {profile,profileHash: preview.profileHash});
  const ack = await app.execute('acknowledge', {folder: generated.folder, confirmed:true});
  assert.equal(ack.readiness?.status, 'blocked');
  await assert.rejects(app.execute('prepare', {folder: ack.folder}), /not ready/);
  await assert.rejects(openReview({...opts, input:'changed'}), /Input changed/);
  const withoutProfile = await openReview({...opts, profile:undefined, output:join(opts.base,'view-only')});
  assert.match(withoutProfile.state().editBlocker, /original --profile/);
});

test('review only writes via same-origin JSON requests on its loopback server', async t => {
  const opts = await fixture(); t.after(() => rm(opts.base, {recursive:true,force:true}));
  const {origin, server} = await startReview(opts);
  t.after(() => new Promise<void>(done => {server.closeAllConnections(); server.close(() => done());}));
  const response = await fetch(origin + '/api/session');
  assert.equal(response.status,200);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const state = await response.json();
  assert.equal((await fetch(origin + '/api/session', {headers:{origin:'https://example.test'}})).status,403);
  assert.equal((await fetch(origin + '/api/draft', {method:'POST',headers:{'content-type':'application/json'},body:'{}'})).status,403);
  assert.equal((await fetch(origin + '/api/draft', {method:'POST',headers:{origin,'content-type':'application/json'},body:JSON.stringify({profile:state.profile})})).status,200);
});

test('a large edited draft saves one copy of the steps and restores the original text', async t => {
  const opts = await fixture();
  t.after(() => rm(opts.base, { recursive: true, force: true }));
  const { origin, server } = await startReview(opts);
  t.after(() => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }));
  const { profile } = await (await fetch(origin + '/api/session')).json();
  const rule = profile.scenarios[0];
  const steps = Array.from({ length: 70 }, () => ({
    type: 'fill', locator: { by: 'label', value: 'Sample notes' }, value: 'x'.repeat(7900),
  }));
  const stepText = { [rule.id]: JSON.stringify(steps, null, 2) };
  const post = (body: string) => fetch(origin + '/api/draft', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body,
  });
  const oversized = JSON.stringify({ profile: { ...profile, scenarios: [{ ...rule, steps }, ...profile.scenarios.slice(1)] }, stepText });
  assert.ok(Buffer.byteLength(oversized) > 1024 * 1024);
  assert.equal((await post(oversized)).status, 413);
  rule.steps = [];
  const response = await post(JSON.stringify({ profile, stepText }));
  const result = await response.json();
  assert.equal(response.status, 200, result.error);
  const draft = await readFile(join(opts.output, result.file), 'utf8');
  assert.deepEqual(JSON.parse(draft).profile.scenarios[0].steps, []);
  const resumed = await openReview({ ...opts, output: join(opts.base, 'resumed-large'), draft });
  assert.deepEqual(resumed.state().stepText, stepText);
  assert.deepEqual(resumed.state().profile?.scenarios[0]?.steps, steps);
});

test('review finds exact project and every saved event ID, including groups outside selection', async t => {
  const base = await mkdtemp(join(tmpdir(), 'error-review-reference-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const sample = JSON.parse(await readFile(new URL('../examples/errors.json', import.meta.url), 'utf8'));
  sample.events = sample.events.filter((event: { type: string }) => event.type !== 'manual');
  sample.events.push({ ...sample.events[0], project: 'another-project', eventId: 'demo-js-2', viewId: 'other-view' });
  const source = join(base, 'bundle');
  await writeBundle(source, analyzeErrors(JSON.stringify(sample), { top: 1 }));
  const { origin, server } = await startReview({ source, output: join(base, 'review') });
  t.after(() => new Promise<void>(done => { server.closeAllConnections(); server.close(() => done()); }));
  const state = await (await fetch(origin + '/api/session')).json();
  const post = (reference: string) => fetch(origin + '/api/reference', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ reference }),
  });
  const lookup = async (project: string, eventId: string) => {
    const response = await post(JSON.stringify({ project, eventId }));
    assert.equal(response.status, 200);
    return (await response.json()).groupIds as string[];
  };
  const demo = await lookup('error-to-test-demo', 'demo-js-2');
  assert.equal(demo.length, 1);
  assert.ok(state.groups.find((group: { id: string; eventIds: string[] }) => group.id === demo[0])?.eventIds.includes('demo-js-1'));
  const other = await lookup('another-project', 'demo-js-2');
  assert.equal(other.length, 1);
  assert.notEqual(other[0], demo[0]);
  const outside = await lookup('error-to-test-demo', 'demo-http-1');
  assert.equal(outside.length, 1);
  assert.ok(!state.candidates.some((candidate: { groupId: string }) => candidate.groupId === outside[0]));
  assert.deepEqual(await lookup('missing-project', 'demo-js-2'), []);
  for (const reference of ['{', '{}', '[]', JSON.stringify({ project: 'error-to-test-demo', eventId: 'token=private-secret' })]) {
    const response = await post(reference);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /Invalid error reference/);
  }
  assert.equal((await fetch(origin + '/api/reference', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: '{}' }),
  })).status, 403);
  const badJson = await fetch(origin + '/api/draft', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: 'Bearer secret-token-value',
  });
  assert.equal(badJson.status, 400);
  const badJsonBody = await badJson.json();
  assert.equal(typeof badJsonBody.error, 'string');
  assert.doesNotMatch(badJsonBody.error, /secret-token-value/);
});
