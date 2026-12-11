// The private setup page must work when a real browser submits it
// (browsers send their own Origin header, unlike fetch in the e2e test).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('setup form saves from a real browser', async () => {
  process.env.MSA_TEST_IN_MEMORY_SECRETS = '1';
  process.env.MSA_APP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'msa-form-'));
  process.env.MSA_NO_OPEN = '1';
  const { openSetupPage } = await import('../src/secure-ui.js');
  const { getSecret, KEYS } = await import('../src/secrets.js');
  const { chromium } = await import('playwright-core');
  const url = await openSetupPage();
  const browser = await chromium.launch({ channel: process.env.MSA_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') });
  try {
    const page = await browser.newPage();
    await page.goto(url);
    await page.fill('#u', 'student1');
    await page.fill('#p', 'p@ss');
    await Promise.all([page.waitForLoadState(), page.click('button.go')]);
    assert.match(await page.innerText('body'), /Saved privately/);
    assert.equal(await getSecret(KEYS.username), 'student1');
  } finally { await browser.close(); }
});
