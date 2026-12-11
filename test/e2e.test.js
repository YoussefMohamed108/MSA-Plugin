// End-to-end: real MCP server over stdio + real Chrome + fake Moodle.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startMock } from './mock-moodle.js';

let mock; let client; let appDir; let uiPort;
const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const data = JSON.parse(r.content[0].text);
  return r.isError ? { _error: true, ...data } : data;
};

before(async () => {
  mock = await startMock();
  appDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msa-test-'));
  uiPort = 40000 + Math.floor(Math.random() * 10000);
  client = new Client({ name: 'test', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [path.resolve('bin/msa-elearning.js'), 'mcp'],
    env: { ...process.env, MSA_APP_DIR: appDir, MSA_BASE_URL: mock.url, MSA_BROWSER_CHANNEL: 'chrome', MSA_HEADLESS: 'true', MSA_TEST_IN_MEMORY_SECRETS: '1', MSA_NO_OPEN: '1', MSA_UI_PORT: String(uiPort) },
    stderr: 'pipe',
  }));
});
after(async () => { await client?.close(); mock?.server.close(); });

async function student(pathAndQuery, form) {
  // Acts like the student's own browser on the private local page.
  const url = `http://127.0.0.1:${uiPort}${pathAndQuery}`;
  const r = await fetch(url, form ? { method: 'POST', body: new URLSearchParams(form), headers: { 'content-type': 'application/x-www-form-urlencoded' } } : {});
  return { status: r.status, text: await r.text() };
}

test('full flow', async () => {
  const tools = (await client.listTools()).tools.map((t) => t.name);
  assert.ok(tools.includes('msa_prepare_assignment_submission'));

  let r = await call('msa_login');
  assert.equal(r.status, 'needs_setup');

  // Student uses the private page. We need the token: it's printed to stderr in MSA_NO_OPEN mode.
  const transport = client.transport;
  let logs = '';
  transport.stderr.on('data', (d) => { logs += d; });
  await call('msa_open_private_setup');
  await new Promise((res) => setTimeout(res, 300));
  const setupUrl = logs.match(/open (http:\/\/127\.0\.0\.1:\d+\/setup\?t=\w+)/)[1];
  const tokenQs = new URL(setupUrl).search;
  assert.equal((await student(`/setup?t=bad`)).status, 403);
  const saved = await student(`/setup${tokenQs}`, { username: 'student1', password: 'p@ss', vmode: 'agent', sender: 'msa.edu.eg' });
  assert.match(saved.text, /Saved privately/);

  const st = await call('msa_status');
  assert.equal(st.saved.password, true);
  assert.ok(!JSON.stringify(st).includes('p@ss'), 'password must never reach the AI');

  r = await call('msa_login');
  assert.equal(r.status, 'verification_code_required');
  assert.equal(r.email_filter.from_contains, 'msa.edu.eg');
  r = await call('msa_enter_verification_code', { code: '000000' });
  assert.equal(r.status, 'code_rejected');
  r = await call('msa_enter_verification_code', { code: '123456' });
  assert.equal(r.status, 'logged_in');

  const courses = await call('msa_list_courses');
  assert.deepEqual(courses.map((c) => c.shortname), ['CS301', 'CSE5635'], 'adds running courses with deadlines, not old ones');
  const dl = await call('msa_upcoming_deadlines', { days: 7 });
  assert.deepEqual(dl.map((d) => d.activity), ['Lab Work 8', 'Lab 3', 'Thesis & Quiz 2'], JSON.stringify(dl));
  assert.equal(dl[0].needs_action, false);
  assert.equal(dl[1].needs_action, true);
  assert.ok(dl[1].hours_left > 19 && dl[1].hours_left < 21);
  const cc = await call('msa_course_contents', { course_id: 7 });
  assert.equal(cc.sections[0].activities.length, 2);

  // Submission needs approval.
  const file = path.join(appDir, 'report.pdf'); fs.writeFileSync(file, '%PDF-1.4 test');
  const prep = await call('msa_prepare_assignment_submission', { assignment: `${mock.url}/mod/assign/view.php?id=55`, files: [file], online_text: 'Done.', submit_for_grading: true });
  assert.ok(prep.pending_id, JSON.stringify(prep));
  assert.equal(prep.preview.files[0].name, 'report.pdf');
  let ex = await call('msa_execute_approved', { pending_id: prep.pending_id, student_said_yes: true });
  assert.equal(ex.status, 'waiting_for_student', 'chat yes must not bypass browser approval');
  assert.equal(mock.state.submission.files.length, 0);

  const approveUrl = logs.match(new RegExp(`open (http://127\\.0\\.0\\.1:\\d+/approve/${prep.pending_id}\\?t=\\w+)`))[1];
  const ap = new URL(approveUrl);
  assert.match((await student(ap.pathname + ap.search)).text, /report\.pdf/);
  await student(ap.pathname + ap.search, { decision: 'approve' });
  ex = await call('msa_execute_approved', { pending_id: prep.pending_id });
  assert.equal(ex.status, 'done', JSON.stringify(ex));
  assert.deepEqual(mock.state.submission.files, ['report.pdf']);
  assert.equal(mock.state.submission.status, 'Submitted for grading');
  assert.equal(ex.result.submitted_for_grading, true);

  // Generic page: final buttons are guarded.
  const pg = await call('msa_open_page', { url: '/mod/quiz/attempt.php' });
  const radio = pg.elements.find((e) => e.label === '4');
  const finish = pg.elements.find((e) => e.final);
  assert.ok(radio && finish);
  await call('msa_fill', { ref: radio.ref, value: true });
  const blocked = await call('msa_click', { ref: finish.ref });
  assert.equal(blocked.error, 'needs_approval');
  const off = await call('msa_open_page', { url: 'https://example.com/' });
  assert.equal(off.error, 'off_site');
  const fp = await call('msa_prepare_final_click', { ref: finish.ref, summary: 'Finish quiz 2' });
  assert.ok(fp.preview.text.includes('4'));
  assert.equal(mock.state.quizSubmitted, false);
});
