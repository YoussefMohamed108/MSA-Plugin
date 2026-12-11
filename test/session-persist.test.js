// The Moodle login cookie is a browser-session cookie. A new run must still be logged in.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startMock } from './mock-moodle.js';

test('login survives a browser restart', async () => {
  const mock = await startMock();
  Object.assign(process.env, { MSA_TEST_IN_MEMORY_SECRETS: '1', MSA_BASE_URL: mock.url, MSA_APP_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'msa-persist-')), MSA_BROWSER_CHANNEL: process.env.MSA_BROWSER_CHANNEL || (process.platform === 'win32' ? 'msedge' : 'chrome') });
  const { Session } = await import('../src/browser.js');
  const { setSecret, KEYS } = await import('../src/secrets.js');
  await setSecret(KEYS.username, 'student1'); await setSecret(KEYS.password, 'p@ss');
  try {
    const a = new Session({ headless: true });
    assert.equal((await a.login()).status, 'verification_code_required');
    assert.equal((await a.enterVerificationCode('123456')).status, 'logged_in');
    await a.close();
    const b = new Session({ headless: true });
    assert.equal(await b.state(), 'logged_in');
    assert.equal((await b.logout()).status, 'logged_out');
    await b.close();
    const c = new Session({ headless: true });
    assert.equal((await c.login()).status, 'verification_code_required');
    await c.close();
  } finally { mock.server.close(); }
});
