import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createReviewFixture, startReviewCli } from './review-browser-fixture.mjs';

const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
const requirement = '//label[span[normalize-space()="Requirement"]]/textarea';
const expectedSource = '//label[span[normalize-space()="Expected result source"]]/input';
const steps = '//label[span[normalize-space()="Test steps · JSON array"]]/textarea';
const draftButton = '//button[normalize-space()="Save draft"]';

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitFor(description, inspect, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await inspect();
    if (result) return result;
    await delay(100);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

const temp = await mkdtemp(join(tmpdir(), 'error-to-test-review-safari-'));
let driver;
let review;
let sessionPath;
let driverClosed;
let driverError;
let driverOrigin;

async function webdriver(method, path, body, timeoutMs = 15_000) {
  const response = await fetch(driverOrigin + path, {
    method,
    ...(body === undefined ? {} : {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const { value } = await response.json();
  if (!response.ok || value?.error) {
    throw new Error(`Safari WebDriver ${method} ${path}: ${value?.error ?? response.status} ${value?.message ?? ''}`);
  }
  return value;
}

function command(path, body, method = 'POST') {
  return webdriver(method, sessionPath + path, body);
}

function evaluate(script, ...args) {
  return command('/execute/sync', { script, args });
}

async function locate(xpath) {
  const hit = await command('/element', { using: 'xpath', value: xpath });
  assert.equal(typeof hit[elementKey], 'string');
  return hit;
}

async function fill(xpath, text) {
  const id = (await locate(xpath))[elementKey];
  await command(`/element/${id}/clear`, {});
  await command(`/element/${id}/value`, { text });
}

function reviewReady(groupId) {
  return waitFor('the selected group and editable review', () => evaluate(`
    const active = document.querySelector('.group-button[aria-current="true"]');
    return Boolean(active?.textContent?.includes(arguments[0]) && document.querySelector('.editor textarea'));
  `, groupId));
}

function readReview() {
  return evaluate(`
    const field = (xp) => document.evaluate(xp, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
    const stepsField = field(arguments[2]);
    return {
      requirement: field(arguments[0])?.value,
      expectedSource: field(arguments[1])?.value,
      stepText: stepsField?.value,
      invalid: stepsField?.getAttribute('aria-invalid'),
      status: document.querySelector('.draft-status')?.textContent,
    };
  `, requirement, expectedSource, steps);
}

function isUnloadCancelled() {
  // WebDriver does not reliably expose the native leave-page prompt. Check
  // the review page's cancellation request in Safari without navigating away.
  return evaluate(`return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }));`);
}

try {
  const { bundleDir, inputFile, reviewOut1, reviewOut2, firstSelectedGroup } = await createReviewFixture(temp);
  const port = await availablePort();
  driverOrigin = `http://127.0.0.1:${port}`;
  driver = spawn('/usr/bin/safaridriver', ['--port', String(port)], { stdio: 'inherit' });
  driver.on('error', error => { driverError = error; });
  driverClosed = new Promise(resolve => driver.once('close', resolve));
  await waitFor('safaridriver', async () => {
    if (driverError) throw driverError;
    if (driver.exitCode !== null) throw new Error(`safaridriver exited with ${driver.exitCode}.`);
    const status = await webdriver('GET', '/status', undefined, 1_000).catch(() => null);
    return status?.ready;
  });
  const session = await webdriver('POST', '/session', {
    capabilities: { alwaysMatch: { browserName: 'safari', unhandledPromptBehavior: 'ignore' } },
  }, 45_000);
  assert.equal(typeof session.sessionId, 'string');
  sessionPath = '/session/' + encodeURIComponent(session.sessionId);
  assert.equal(session.capabilities.browserName?.toLowerCase(), 'safari');
  assert.ok(session.capabilities.browserVersion);
  console.log(`Connected to Safari ${session.capabilities.browserVersion} through safaridriver.`);

  review = await startReviewCli([bundleDir, '--input', inputFile, '--out', reviewOut1, '--port', '0']);
  await command('/url', { url: review.origin });
  await reviewReady(firstSelectedGroup.id);
  assert.equal(await isUnloadCancelled(), false, 'A clean review must allow unload.');

  const editedRequirement = 'Display an empty fallback when the item label is missing';
  const editedSource = 'Safari review UI smoke';
  const malformedSteps = '[{"type":"assertText",';
  await fill(requirement, editedRequirement);
  await fill(expectedSource, editedSource);
  await fill(steps, malformedSteps);
  const edited = {
    requirement: editedRequirement,
    expectedSource: editedSource,
    stepText: malformedSteps,
    invalid: 'true',
    status: 'Unsaved changes',
  };
  assert.deepEqual(await readReview(), edited);
  assert.equal(await isUnloadCancelled(), true, 'Unsaved edits must cancel the beforeunload event.');
  assert.deepEqual(await readReview(), edited, 'Cancelling the beforeunload event must leave the edits in place.');

  const button = (await locate(draftButton))[elementKey];
  await command(`/element/${button}/click`, {});
  const draftName = await waitFor('a saved draft', () => evaluate(`
    const status = document.querySelector('[role="status"]')?.textContent ?? '';
    return status.match(/as (draft-[0-9a-f-]+\\.json)\\./)?.[1] ?? null;
  `));
  const draftFile = join(reviewOut1, draftName);
  assert.equal((await stat(draftFile)).isFile(), true);
  const saved = { ...edited, status: '' };
  assert.deepEqual(await readReview(), saved);
  assert.equal(await isUnloadCancelled(), false, 'A saved draft must allow unload.');
  await command('/refresh', {});
  await reviewReady(firstSelectedGroup.id);

  await review.stop();
  review = undefined;
  review = await startReviewCli([bundleDir, '--input', inputFile, '--draft', draftFile, '--out', reviewOut2, '--port', '0']);
  await command('/url', { url: review.origin });
  await reviewReady(firstSelectedGroup.id);
  assert.deepEqual(await readReview(), saved, 'Reopening the draft must restore edits and unfinished step JSON.');
  assert.equal(await isUnloadCancelled(), false, 'A reopened draft must start clean.');
  console.log('PASS: Safari edited the review, cancelled a synthetic beforeunload event while dirty, saved and refreshed cleanly, and restored the draft in a new session.');
} finally {
  if (sessionPath) await webdriver('DELETE', sessionPath, undefined, 5_000).catch(error => console.error(error.message));
  if (driver) {
    driver.kill();
    let killTimer;
    try {
      await Promise.race([driverClosed, new Promise(resolve => {
        killTimer = setTimeout(() => { driver.kill('SIGKILL'); resolve(); }, 5_000);
      })]);
    } finally {
      clearTimeout(killTimer);
    }
  }
  if (review) await review.stop();
  await rm(temp, { recursive: true, force: true });
}
