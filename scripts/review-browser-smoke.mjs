import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const cliPath = join(root, 'bin/error-to-test.mjs');

async function loadPlaywright() {
  const configured = process.env.PLAYWRIGHT_PATH?.trim();
  if (configured) {
    const resolved = resolve(configured);
    const info = await stat(resolved);
    if (info.isDirectory()) {
      const requireFromDir = createRequire(join(resolved, 'package.json'));
      return requireFromDir(resolved);
    }
    return import(pathToFileURL(resolved).href);
  }
  try {
    return await import('playwright');
  } catch (error) {
    throw new Error(
      'Playwright is required for smoke:review-browser. Install playwright or set PLAYWRIGHT_PATH=/path/to/node_modules/playwright.',
      { cause: error },
    );
  }
}

async function startReviewCli(args) {
  const child = spawn(process.execPath, [cliPath, 'review', ...args], {
    cwd: root,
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
    await new Promise(done => setTimeout(done, 50));
  }
  if (child.exitCode === null) child.kill('SIGKILL');
  throw new Error(`Review server did not start.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
}

async function tabUntil(page, predicate, arg, { shift = false, maxTabs = 20 } = {}) {
  for (let step = 0; step < maxTabs; step++) {
    await page.keyboard.press(shift ? 'Shift+Tab' : 'Tab');
    const matched = await page.evaluate(predicate, arg);
    if (matched) return true;
  }
  return false;
}

async function resolveAxeCorePath() {
  const configured = process.env.AXE_CORE_PATH?.trim();
  if (configured) {
    const resolved = resolve(configured);
    const info = await stat(resolved);
    const candidate = info.isDirectory() ? join(resolved, 'axe.min.js') : resolved;
    await stat(candidate);
    return candidate;
  }
  const playwrightConfigured = process.env.PLAYWRIGHT_PATH?.trim();
  if (playwrightConfigured) {
    const resolvedPlaywright = resolve(playwrightConfigured);
    const info = await stat(resolvedPlaywright);
    const baseDir = info.isDirectory() ? resolvedPlaywright : dirname(resolvedPlaywright);
    for (const candidate of [
      join(dirname(baseDir), 'axe-core', 'axe.min.js'),
      join(baseDir, '..', 'axe-core', 'axe.min.js'),
    ]) {
      try {
        await stat(candidate);
        return candidate;
      } catch {
        // Try next candidate
      }
    }
  }
  try {
    const requireHere = createRequire(import.meta.url);
    return requireHere.resolve('axe-core/axe.min.js');
  } catch (error) {
    throw new Error(
      'axe-core is required for smoke:review-browser. Install axe-core alongside playwright or set AXE_CORE_PATH=/path/to/node_modules/axe-core/axe.min.js.',
      { cause: error },
    );
  }
}

async function assertNoAxeViolations(page, axePath, stage) {
  const loaded = await page.evaluate(() => Boolean(globalThis.axe));
  if (!loaded) {
    await page.addScriptTag({ path: axePath });
  }
  const results = await page.evaluate(async () => {
    return await globalThis.axe.run(document, {
      runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa'] },
    });
  });
  const summary = results.violations.map(violation => {
    const nodes = violation.nodes
      .map(node => `${node.target.join(' ')} (${node.failureSummary ?? 'no summary'})`)
      .join('; ');
    return `[${violation.impact ?? 'unknown'}] ${violation.id}: ${violation.help} — ${nodes}`;
  });
  assert.equal(
    results.violations.length,
    0,
    `axe-core WCAG 2.0 A/AA violations during "${stage}":\n${summary.join('\n')}`,
  );
  return { stage, passes: results.passes.length, violations: results.violations.length };
}

const { chromium } = await loadPlaywright();
const axeCorePath = await resolveAxeCorePath();
const axeAudits = [];
const temp = await mkdtemp(join(tmpdir(), 'error-to-test-review-browser-'));
let browser;
let activeReview;

try {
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

  activeReview = await startReviewCli([bundleDir, '--input', inputFile, '--out', reviewOut1, '--port', '0']);
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({ bypassCSP: true });
  const page = await context.newPage();

  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error') consoleErrors.push(message.text());
  });

  await page.goto(`${activeReview.origin}/`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Review error evidence' }).waitFor();

  // 1. Accessible landmarks, status regions, and labeled interactive controls
  assert.equal(await page.getByRole('banner').count(), 1, 'Expected banner landmark.');
  assert.equal(await page.getByRole('main').count(), 1, 'Expected main landmark.');
  const nav = page.getByRole('navigation', { name: 'Observed error groups' });
  assert.equal(await nav.count(), 1, 'Expected labeled navigation landmark.');
  assert.equal(await page.getByRole('status').count(), 1, 'Expected role="status" region.');
  assert.equal(await page.locator('.draft-status[aria-live="polite"]').count(), 1, 'Expected aria-live="polite" draft status.');

  const unlabeledControls = await page.evaluate(() => {
    const controls = [...document.querySelectorAll('button, input, textarea, select')];
    return controls.filter(control => {
      const style = window.getComputedStyle(control);
      if (style.display === 'none' || style.visibility === 'hidden') return false;
      const ariaLabel = control.getAttribute('aria-label')?.trim();
      const labelledBy = control.getAttribute('aria-labelledby')?.trim();
      const wrappingLabel = control.closest('label')?.textContent?.trim();
      const forLabel = control.id ? document.querySelector(`label[for="${CSS.escape(control.id)}"]`)?.textContent?.trim() : '';
      const buttonText = control.tagName === 'BUTTON' ? control.textContent?.trim() : '';
      return !(ariaLabel || labelledBy || wrappingLabel || forLabel || buttonText);
    }).map(control => control.outerHTML.slice(0, 120));
  });
  assert.deepEqual(unlabeledControls, [], `Found unlabeled interactive controls: ${unlabeledControls.join(', ')}`);

  axeAudits.push(await assertNoAxeViolations(page, axeCorePath, 'initial view'));

  assert.equal(await nav.locator('.group-button').count(), 3, 'All 3 observed groups should be listed initially.');
  assert.equal(
    await nav.locator('.group-button[aria-current="true"]').textContent().then(t => t.includes(firstSelectedGroup.id)),
    true,
    'First selected candidate group should be open initially.',
  );

  // 2. Unsaved changes indicator, aria-invalid="true" on malformed steps JSON, and beforeunload confirmation
  const editedRequirement = 'Display empty fallback state when item label is missing';
  const editedSource = 'Review UI browser E2E contract';
  const malformedSteps = '[{"type":"assertText",';

  const requirementInput = page.getByLabel('Requirement');
  const expectedSourceInput = page.getByLabel('Expected result source');
  const stepsInput = page.getByLabel('Test steps · JSON array');
  const draftStatus = page.locator('.draft-status[aria-live="polite"]');
  const statusRegion = page.getByRole('status');

  assert.equal(await draftStatus.textContent(), '', 'Draft status should be empty before edits.');
  await requirementInput.fill(editedRequirement);
  await expectedSourceInput.fill(editedSource);
  assert.equal(await draftStatus.textContent(), 'Unsaved changes', 'Editing fields should announce Unsaved changes.');

  await stepsInput.fill(malformedSteps);
  assert.equal(await stepsInput.getAttribute('aria-invalid'), 'true', 'Malformed steps JSON must set aria-invalid="true".');

  await page.getByRole('button', { name: 'Preview changes' }).click();
  assert.match(await statusRegion.textContent(), /Fix the step JSON for .* before preview\./);

  // Verify beforeunload leave confirmation cancels reload when dismissed and keeps edits intact
  let beforeUnloadSeen = false;
  const dialogPromise = new Promise(resolveDialog => {
    page.once('dialog', async dialog => {
      beforeUnloadSeen = dialog.type() === 'beforeunload';
      await dialog.dismiss();
      resolveDialog(dialog.type());
    });
  });
  const reloadAttempt = page.reload({ waitUntil: 'commit', timeout: 5_000 }).catch(() => null);
  const dialogType = await Promise.race([
    dialogPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Expected beforeunload dialog on reload with unsaved edits.')), 4_000)),
  ]);
  await reloadAttempt;
  assert.equal(dialogType, 'beforeunload');
  assert.equal(beforeUnloadSeen, true, 'beforeunload dialog must trigger when reloading with unsaved changes.');
  assert.equal(await requirementInput.inputValue(), editedRequirement, 'Dismissing beforeunload must preserve edited Requirement.');
  assert.equal(await draftStatus.textContent(), 'Unsaved changes', 'Unsaved changes indicator must remain after cancelled reload.');

  // 3. Selected candidates only toggle + keyboard navigation (Tab / Enter) + BOM-prefixed reference lookup
  const selectedOnlyCheckbox = page.getByLabel('Selected candidates only');
  await selectedOnlyCheckbox.focus();
  await page.keyboard.press('Space');
  assert.equal(await selectedOnlyCheckbox.isChecked(), true, 'Space key should toggle Selected candidates only.');
  assert.equal(await page.evaluate(() => document.activeElement?.id), 'selected-only', 'Focus should remain on #selected-only after toggle.');
  assert.equal(await nav.locator('.group-button').count(), 2, 'Filtered list should show only the 2 selected candidates.');

  const focusedSecond = await tabUntil(
    page,
    targetId => Boolean(document.activeElement?.classList.contains('group-button') && document.activeElement.textContent?.includes(targetId)),
    secondSelectedGroup.id,
    { maxTabs: 10 },
  );
  assert.equal(focusedSecond, true, 'Keyboard Tab should reach the second selected group button.');
  await page.keyboard.press('Enter');
  assert.equal(
    await nav.locator('.group-button[aria-current="true"]').textContent().then(t => t.includes(secondSelectedGroup.id)),
    true,
    'Pressing Enter on focused group button should open that group.',
  );
  assert.match(await page.locator('.card .lead').textContent(), /GET \/api\/items failed with 503/);

  // Submit BOM-prefixed reference lookup for the unselected group via Enter key
  const referenceInput = page.getByLabel('Error reference');
  await referenceInput.focus();
  await referenceInput.fill('\uFEFF' + JSON.stringify({ project: 'review-demo', eventId: 'evt-unselected-1' }));
  await page.keyboard.press('Enter');

  await page.waitForFunction(
    targetId => document.querySelector('.group-button[aria-current="true"]')?.textContent?.includes(targetId),
    unselectedGroup.id,
  );
  assert.equal(await selectedOnlyCheckbox.isChecked(), false, 'Opening an unselected group via reference lookup should turn off Selected candidates only.');
  assert.equal(await nav.locator('.group-button').count(), 3, 'All 3 groups should be visible again after opening unselected group.');
  assert.equal(
    await page.evaluate(targetId => Boolean(document.activeElement?.classList.contains('group-button') && document.activeElement.getAttribute('aria-current') === 'true' && document.activeElement.textContent?.includes(targetId)), unselectedGroup.id),
    true,
    'Focus should move to the opened group button after reference lookup.',
  );
  assert.equal(await statusRegion.textContent(), 'Opened the matching error group.');
  assert.match(await page.locator('.card .lead').textContent(), /ReferenceError: bannerState is not defined/);
  assert.equal(await draftStatus.textContent(), 'Unsaved changes', 'Reference lookup opening an unselected group must preserve unsaved changes.');

  axeAudits.push(await assertNoAxeViolations(page, axeCorePath, 'after reference lookup'));

  // Return to first selected group via keyboard (Shift+Tab back to first group button + Enter)
  const focusedFirst = await tabUntil(
    page,
    targetId => Boolean(document.activeElement?.classList.contains('group-button') && document.activeElement.textContent?.includes(targetId)),
    firstSelectedGroup.id,
    { shift: true, maxTabs: 10 },
  );
  assert.equal(focusedFirst, true, 'Shift+Tab should navigate back to the first group button.');
  await page.keyboard.press('Enter');
  await page.waitForFunction(
    targetId => document.querySelector('.group-button[aria-current="true"]')?.textContent?.includes(targetId),
    firstSelectedGroup.id,
  );

  // Confirm earlier edits + invalid JSON marker survived switching groups & reference lookup
  assert.equal(await requirementInput.inputValue(), editedRequirement);
  assert.equal(await expectedSourceInput.inputValue(), editedSource);
  assert.equal(await stepsInput.inputValue(), malformedSteps);
  assert.equal(await stepsInput.getAttribute('aria-invalid'), 'true');

  // 4. Save draft clears unsaved indicator + clean reload + reopen with --draft preserves edits
  await page.getByRole('button', { name: 'Save draft' }).click();
  await page.waitForFunction(() => (document.querySelector('[role="status"]')?.textContent ?? '').includes('Draft saved in the review output as '));
  const savedStatus = await statusRegion.textContent();
  const draftMatch = savedStatus.match(/as (draft-[0-9a-f-]+\.json)\./);
  assert.ok(draftMatch, `Expected saved draft filename in status: ${savedStatus}`);
  const draftFile = join(reviewOut1, draftMatch[1]);
  await stat(draftFile);
  assert.equal(await draftStatus.textContent(), '', 'Save draft must clear the Unsaved changes indicator.');

  // Reloading after Save draft must NOT fire beforeunload
  let unexpectedBeforeUnload = false;
  const unexpectedHandler = async dialog => {
    unexpectedBeforeUnload = true;
    await dialog.accept();
  };
  page.on('dialog', unexpectedHandler);
  await page.reload({ waitUntil: 'networkidle' });
  page.off('dialog', unexpectedHandler);
  assert.equal(unexpectedBeforeUnload, false, 'Reload after saving draft should not trigger beforeunload.');

  await activeReview.stop();
  activeReview = undefined;

  // Reopen with --draft and verify edits + invalid JSON state are restored
  activeReview = await startReviewCli([bundleDir, '--input', inputFile, '--draft', draftFile, '--out', reviewOut2, '--port', '0']);
  await page.goto(`${activeReview.origin}/`, { waitUntil: 'networkidle' });
  await page.getByRole('heading', { name: 'Review error evidence' }).waitFor();

  assert.equal(await page.getByLabel('Requirement').inputValue(), editedRequirement, 'Reopening with --draft must restore Requirement.');
  assert.equal(await page.getByLabel('Expected result source').inputValue(), editedSource, 'Reopening with --draft must restore Expected result source.');
  assert.equal(await page.getByLabel('Test steps · JSON array').inputValue(), malformedSteps, 'Reopening with --draft must restore unfinished step JSON text.');
  assert.equal(await page.getByLabel('Test steps · JSON array').getAttribute('aria-invalid'), 'true', 'Restored malformed steps JSON must mark aria-invalid="true".');
  assert.equal(await page.locator('.draft-status[aria-live="polite"]').textContent(), '', 'Reopened draft should start clean with no Unsaved changes.');

  // Fix steps JSON on group 1, complete group 2's required fields, and verify aria-invalid clears and preview succeeds
  const validSteps = JSON.stringify([
    { type: 'open', path: '/items' },
    { type: 'assertVisible', locator: { by: 'role', value: 'status' }, visible: true },
  ], null, 2);
  await page.getByLabel('Test steps · JSON array').fill(validSteps);
  assert.equal(await page.getByLabel('Test steps · JSON array').getAttribute('aria-invalid'), null, 'Valid steps JSON must clear aria-invalid.');
  assert.equal(await page.locator('.draft-status[aria-live="polite"]').textContent(), 'Unsaved changes');

  await page.getByRole('navigation', { name: 'Observed error groups' }).locator('.group-button', { hasText: secondSelectedGroup.id }).click();
  await page.getByLabel('Requirement').fill('Show retry notice when /api/items returns 503');
  await page.getByLabel('Expected result source').fill('Review UI browser E2E contract');

  await page.getByRole('button', { name: 'Preview changes' }).click();
  await page.getByRole('heading', { name: 'Change preview' }).waitFor({ timeout: 10_000 });

  axeAudits.push(await assertNoAxeViolations(page, axeCorePath, 'change preview'));

  // 5. Assert zero page errors and zero console errors
  assert.deepEqual(pageErrors, [], `Unexpected pageerror events: ${pageErrors.join(' | ')}`);
  assert.deepEqual(consoleErrors, [], `Unexpected console errors: ${consoleErrors.join(' | ')}`);

  const axeSummary = axeAudits.map(entry => `${entry.stage}: ${entry.violations} violations / ${entry.passes} passed`).join('; ');
  console.log(`Review UI browser E2E & accessibility smoke: PASS (3 groups, BOM reference lookup, filter+keyboard nav, aria-invalid, beforeunload, Save draft + --draft restore, 0 console/page errors; axe-core WCAG2A/AA [${axeSummary}]).`);
} finally {
  if (browser) await browser.close().catch(() => {});
  if (activeReview) await activeReview.stop().catch(() => {});
  await rm(temp, { recursive: true, force: true });
}
