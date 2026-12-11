// Reading MSA's Moodle and preparing actions. Everything that hands something in
// goes through prepare* -> student approval -> execute.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { MsaError } from './browser.js';
import { requestApproval } from './secure-ui.js';
import { log } from './log.js';

const DAY = 86_400;

/** Decode HTML entities, including double-encoded ones like "&amp;amp;". */
export function decodeEntities(str) {
  if (typeof str !== 'string') return str;
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
  let prev; let cur = str;
  for (let i = 0; i < 4 && cur !== prev; i++) {
    prev = cur;
    cur = cur.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+|#39);/gi, (m, e) => {
      if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
      return named[e.toLowerCase()] ?? m;
    });
  }
  return cur;
}
const dec = decodeEntities;
const human = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const clip = (s, n = 4000) => (s && s.length > n ? s.slice(0, n) + ' …[truncated]' : s);

function fmtTime(ts, tz) {
  return new Date(ts * 1000).toLocaleString('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export function cmidFrom(input) {
  if (input === undefined || input === null) return null;
  if (/^\d+$/.test(String(input))) return Number(input);
  try { const id = new URL(String(input)).searchParams.get('id'); return id ? Number(id) : null; } catch { return null; }
}

// ---------- reading ----------

export async function listCourses(s, classification = 'current') {
  if (classification === 'current') {
    // "In progress" misses courses whose end date in Moodle already passed but are
    // still running (seen at MSA). Add any course that has an upcoming deadline.
    const list = await listCourses(s, 'inprogress');
    const ids = new Set(list.map((c) => c.id));
    const all = await listCourses(s, 'all').catch(() => []);
    const dl = await upcomingDeadlines(s, { days: 60, includeOverdue: true }).catch(() => []);
    const active = new Set(dl.map((d) => d.course_id));
    for (const c of all) if (!ids.has(c.id) && active.has(c.id)) { list.push(c); ids.add(c.id); }
    return list;
  }
  try {
    const data = await s.ajax('core_course_get_enrolled_courses_by_timeline_classification', {
      offset: 0, limit: 0, classification, sort: 'fullname', customfieldname: '', customfieldvalue: '',
    });
    return data.courses.map((c) => ({ id: c.id, name: dec(c.fullname), shortname: dec(c.shortname), url: c.viewurl, progress_percent: c.hasprogress ? c.progress : null }));
  } catch (e) {
    log('warn', 'course list via ajax failed, scraping', { e: e.message });
    const page = await s.goto('/my/courses.php');
    await page.waitForSelector('a[href*="/course/view.php?id="]', { timeout: 10_000 }).catch(() => {});
    return page.evaluate(() => {
      const seen = new Map();
      for (const a of document.querySelectorAll('a[href*="/course/view.php?id="]')) {
        const id = Number(new URL(a.href).searchParams.get('id'));
        const name = a.innerText.trim() || a.getAttribute('title') || '';
        if (id && name && !seen.has(id)) seen.set(id, { id, name, url: a.href });
      }
      return [...seen.values()];
    });
  }
}

const DEADLINE_KINDS = new Set(['due', 'close', 'expectcompletionon', 'cutoff']);
const SKIP_MODULES = new Set(['attendance']);

export async function upcomingDeadlines(s, { days = 14, includeOverdue = true, courseId, includeDone = true } = {}) {
  const tz = s.settings.timezone;
  const now = Math.floor(Date.now() / 1000);
  const from = includeOverdue ? now - 14 * DAY : now;
  const to = now + days * DAY;
  const byKey = new Map();
  const add = (ev, needsAction) => {
    const ts = ev.timesort ?? ev.timestart;
    if (!ts || ts < from || ts > to) return;
    if (SKIP_MODULES.has(ev.modulename)) return;
    if (ev.eventtype && !DEADLINE_KINDS.has(ev.eventtype) && ev.modulename) return;
    if (courseId && ev.course?.id !== courseId) return;
    const key = `${ev.instance || ev.url || ev.name}|${ev.eventtype}`;
    const prev = byKey.get(key);
    if (prev && prev.needs_action) return;
    const hoursLeft = Math.round(((ts - now) / 3600) * 10) / 10;
    byKey.set(key, {
      event_id: ev.id,
      course: dec(ev.course?.fullname),
      course_id: ev.course?.id,
      activity: dec(ev.activityname || ev.name),
      title: dec(ev.name),
      module: ev.modulename,
      kind: ev.eventtype,
      due_local: fmtTime(ts, tz),
      due_iso: new Date(ts * 1000).toISOString(),
      hours_left: hoursLeft,
      // Moodle leaves items out of the "to do" list once they need nothing more
      // from the student (e.g. already submitted). We still show them, marked.
      needs_action: needsAction,
      overdue: needsAction && (Boolean(ev.overdue) || hoursLeft < 0),
      url: ev.url,
      cmid: cmidFrom(ev.url),
      next_step: needsAction && ev.action?.actionable ? ev.action?.name : null,
    });
  };

  let gotAny = false;
  try {
    const data = courseId
      ? await s.ajax('core_calendar_get_action_events_by_course', { courseid: courseId, timesortfrom: from, timesortto: to, limitnum: 50 })
      : await s.ajax('core_calendar_get_action_events_by_timesort', { timesortfrom: from, timesortto: to, limitnum: 50, limittononsuspendedevents: true });
    for (const ev of data.events || []) add(ev, true);
    gotAny = true;
  } catch (e) { log('warn', 'action events failed', { e: e.message }); }

  if (includeDone) {
    // The calendar also has deadlines that are no longer "to do".
    try {
      const up = await s.ajax('core_calendar_get_calendar_upcoming_view', { courseid: courseId || 1, categoryid: 0 });
      for (const ev of up.events || []) add(ev, false);
      gotAny = true;
    } catch (e) { log('warn', 'upcoming view failed', { e: e.message }); }
    // The upcoming view only looks a few weeks ahead; month views fill the rest.
    try {
      const months = new Set();
      for (let t = Math.max(from, now); t <= to; t += 20 * DAY) { const d = new Date(t * 1000); months.add(`${d.getFullYear()}-${d.getMonth() + 1}`); }
      const end = new Date(to * 1000); months.add(`${end.getFullYear()}-${end.getMonth() + 1}`);
      for (const ym of months) {
        const [year, month] = ym.split('-').map(Number);
        const mv = await s.ajax('core_calendar_get_calendar_monthly_view', { year, month, courseid: courseId || 1, categoryid: 0, includenavigation: false, mini: true, day: 1 });
        for (const w of mv.weeks || []) for (const day of w.days || []) for (const ev of day.events || []) add(ev, false);
      }
    } catch (e) { log('warn', 'month view failed', { e: e.message }); }
  }

  if (!gotAny) return scrapeUpcoming(s);
  return [...byKey.values()].sort((a, b) => a.hours_left - b.hours_left);
}

async function scrapeUpcoming(s) {
  const page = await s.goto('/calendar/view.php?view=upcoming');
  return page.evaluate(() => [...document.querySelectorAll('[data-type=event], .event')].map((e) => ({
    title: e.querySelector('h3, .name')?.innerText.trim(),
    when: e.querySelector('.date, .col-11')?.innerText.trim(),
    course: e.querySelector('a[href*="course/view.php"]')?.innerText.trim(),
    url: e.querySelector('a[href*="/mod/"]')?.href,
  })).filter((x) => x.title));
}

export async function courseContents(s, courseId) {
  try {
    const raw = await s.ajax('core_courseformat_get_state', { courseid: Number(courseId) });
    const st = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const cms = new Map((st.cm || []).map((c) => [String(c.id), c]));
    return {
      course: { id: st.course?.id, name: dec(st.course?.fullname || st.course?.shortname) },
      sections: (st.section || []).map((sec) => ({
        title: dec(sec.title),
        activities: (sec.cmlist || []).map((id) => cms.get(String(id))).filter(Boolean).filter((c) => c.uservisible !== false).map((c) => ({
          cmid: c.id, name: dec(c.name), type: c.module, url: c.url, restricted: Boolean(c.isrestricted),
          completed: c.completionstate ? c.completionstate > 0 : undefined,
        })),
      })).filter((sec) => sec.activities.length || sec.title),
    };
  } catch (e) {
    log('warn', 'course state ajax failed, scraping', { e: e.message });
    const page = await s.goto(`/course/view.php?id=${Number(courseId)}`);
    const sel = s.sel.course;
    return page.evaluate((sel) => ({
      course: { id: null, name: document.querySelector('h1')?.innerText.trim() },
      sections: [...document.querySelectorAll('li.section, [data-for=section]')].map((sec) => ({
        title: sec.querySelector(sel.sectionTitle)?.innerText.trim(),
        activities: [...sec.querySelectorAll(sel.activity)].map((a) => {
          const link = a.querySelector(sel.activityLink);
          return { name: (a.querySelector(sel.activityName)?.innerText || '').trim(), url: link?.href, type: [...a.classList].find((c) => c.startsWith('modtype_'))?.slice(8) };
        }).filter((x) => x.name),
      })),
    }), sel);
  }
}

async function tableToObject(page, tableSel) {
  return page.evaluate((tableSel) => {
    const out = {};
    for (const t of document.querySelectorAll(tableSel)) {
      for (const tr of t.querySelectorAll('tr')) {
        const th = tr.querySelector('th, td.cell.c0'); const td = tr.querySelector('td:last-child');
        if (th && td && th !== td) out[th.innerText.trim()] = td.innerText.trim().replace(/\s+\n/g, '\n');
      }
    }
    return out;
  }, tableSel);
}

export async function assignmentDetails(s, assignment) {
  const cmid = cmidFrom(assignment);
  if (!cmid) throw new MsaError('bad_input', 'Pass the assignment URL (…/mod/assign/view.php?id=123) or its id.');
  const page = await s.goto(`/mod/assign/view.php?id=${cmid}`);
  const sel = s.sel.assign;
  const base = await page.evaluate((sel) => ({
    title: document.querySelector('.page-header-headings h1, #page-header h1, h2')?.innerText.trim() || document.title,
    course: document.querySelector('.page-context-header .page-header-headings, .breadcrumb a[href*="course/view.php"]')?.innerText.trim(),
    dates: document.querySelector(sel.dates)?.innerText.trim(),
    instructions: document.querySelector(sel.intro)?.innerText.trim(),
    attachments: [...document.querySelectorAll('.activity-description a[href*="pluginfile.php"], #intro a[href*="pluginfile.php"]')].map((a) => ({ name: a.innerText.trim(), url: a.href })),
    can_edit: Boolean(document.querySelector(sel.editButton)),
    can_submit_for_grading: Boolean(document.querySelector("form input[name=action][value=submit]")),
  }), sel);
  const status = await tableToObject(page, sel.statusTable);
  return { cmid, url: page.url(), ...base, instructions: clip(base.instructions), status };
}

export async function grades(s) {
  const page = await s.goto('/grade/report/overview/index.php');
  return page.evaluate(() => [...document.querySelectorAll('table#overview-grade tr, table.generaltable tr')].map((tr) => {
    const c = [...tr.querySelectorAll('td, th')].map((x) => x.innerText.trim());
    return c.length >= 2 ? { course: c[0], grade: c[1], rank: c[2] } : null;
  }).filter((r) => r && r.course && r.course !== 'Course name'));
}

export async function downloadResource(s, url, destDir) {
  const target = s.assertOnSite(url);
  await s.requireLogin();
  const dir = destDir || path.join(os.homedir(), 'Downloads', 'MSA');
  fs.mkdirSync(dir, { recursive: true });
  const page = await s.getPage();
  const res = await page.context().request.get(target);
  if (!res.ok()) throw new MsaError('download_failed', `Download failed with HTTP ${res.status()}.`);
  const type = res.headers()['content-type'] || '';
  if (type.includes('text/html')) {
    // A resource page, not the file. Find the real file link.
    await s.goto(target);
    const link = await page.evaluate(() => document.querySelector('.resourceworkaround a, .resourcecontent a, a[href*="pluginfile.php"]')?.href);
    if (!link) throw new MsaError('no_file', 'That page has no downloadable file.');
    return downloadResource(s, link, dir);
  }
  const cd = res.headers()['content-disposition'] || '';
  let name = decodeURIComponent((cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i) || [])[1] || path.basename(new URL(target).pathname) || 'file');
  name = name.replace(/[\\/:*?"<>|]/g, '_');
  const out = path.join(dir, name);
  fs.writeFileSync(out, await res.body());
  return { saved_to: out, bytes: fs.statSync(out).size };
}

// ---------- preparing actions (need approval) ----------

function describeFiles(files = []) {
  return files.map((f) => {
    const p = path.resolve(f.replace(/^~(?=$|[\\/])/, os.homedir()));
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) throw new MsaError('file_missing', `File not found: ${p}`);
    const buf = fs.readFileSync(p);
    return { path: p, name: path.basename(p), size: buf.length, sizeHuman: human(buf.length), sha256: crypto.createHash('sha256').update(buf).digest('hex') };
  });
}

function textToHtml(text) {
  const esc = (t) => t.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  return text.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, '<br>')}</p>`).join('');
}

async function setEditor(page, textareaSel, text) {
  const html = textToHtml(text);
  const ok = await page.evaluate(({ textareaSel, html }) => {
    const ta = document.querySelector(textareaSel);
    if (!ta) return false;
    const ed = window.tinymce?.get?.(ta.id);
    if (ed) { ed.setContent(html); ed.save?.(); }
    ta.value = html;
    ta.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }, { textareaSel, html });
  if (!ok) throw new MsaError('no_editor', 'Could not find the text editor on this page.');
}

async function uploadViaFilemanager(page, sel, file) {
  const fm = page.locator(sel.filemanager).first();
  await fm.waitFor({ state: 'visible', timeout: 15_000 });
  await page.locator(sel.filemanagerAdd).first().click();
  const uploadRepo = page.locator(sel.pickerUploadRepo).first();
  const input = page.locator(sel.pickerFileInput).first();
  // The picker loads asynchronously: wait for the repository list or the file input.
  await uploadRepo.or(input).first().waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {});
  if (await uploadRepo.isVisible().catch(() => false)) await uploadRepo.click();
  await input.waitFor({ state: 'attached', timeout: 15_000 });
  await input.setInputFiles(file.path);
  await page.locator(sel.pickerUploadButton).first().click();
  // Duplicate name dialog: keep both by renaming.
  const rename = page.locator('.fp-dlg-butrename, button:has-text("Rename to")').first();
  if (await rename.isVisible({ timeout: 1500 }).catch(() => false)) await rename.click();
  await page.waitForFunction(({ s, name }) => [...document.querySelectorAll(s)].some((e) => e.textContent.trim().startsWith(name.replace(/\.[^.]+$/, ''))), { s: sel.filemanagerFilenames, name: file.name }, { timeout: 120_000 });
}

async function readSubmissionForm(page, sel) {
  return page.evaluate((sel) => ({
    has_filemanager: Boolean(document.querySelector(sel.filemanager)),
    existing_files: [...document.querySelectorAll(sel.filemanagerFilenames)].map((e) => e.textContent.trim()).filter(Boolean),
    restrictions: [...document.querySelectorAll(sel.restrictions)].map((e) => e.innerText.trim()).join(' | '),
    has_online_text: Boolean(document.querySelector(sel.onlineTextArea)),
  }), sel);
}

export async function prepareAssignmentSubmission(s, { assignment, files = [], onlineText, submitForGrading = false }) {
  if (!files.length && !onlineText) throw new MsaError('bad_input', 'Give at least one file or some online text.');
  const details = await assignmentDetails(s, assignment);
  const fileInfo = describeFiles(files);
  const sel = s.sel.assign;
  const page = await s.goto(`/mod/assign/view.php?id=${details.cmid}&action=editsubmission`);
  const form = await readSubmissionForm(page, sel);
  const warnings = [];
  if (fileInfo.length && !form.has_filemanager) warnings.push('This assignment page has no file upload box. Files may not be allowed.');
  if (onlineText && !form.has_online_text) warnings.push('This assignment has no online text box.');
  if (form.existing_files.length) warnings.push(`Files already in the submission will stay: ${form.existing_files.join(', ')}.`);
  const accepted = (form.restrictions.match(/\.[a-z0-9]{2,5}/gi) || []).map((x) => x.toLowerCase());
  for (const f of fileInfo) if (accepted.length && !accepted.includes(path.extname(f.name).toLowerCase())) warnings.push(`${f.name} may not be an accepted type (${accepted.join(', ')}).`);
  if (/overdue|late/i.test(JSON.stringify(details.status))) warnings.push('This submission looks late or overdue.');
  if (submitForGrading) warnings.push('"Submit for grading" is final: after it you usually can\'t change the submission.');

  const preview = {
    title: `Submit: ${details.title}`,
    details: {
      Course: details.course || '', Assignment: details.title, 'Assignment link': details.url,
      Due: details.status['Due date'] || details.dates || 'unknown', 'Time remaining': details.status['Time remaining'] || '',
      'Current status': details.status['Submission status'] || '', 'Submit for grading': submitForGrading ? 'Yes (final)' : 'No (saved as draft, still editable)',
      'Upload limits': form.restrictions || 'not shown',
    },
    files: fileInfo, text: onlineText || '', warnings,
  };
  const execute = () => submitAssignmentNow(s, { cmid: details.cmid, files: fileInfo, onlineText, submitForGrading });
  return finalizePrepare(s, preview, execute);
}

async function submitAssignmentNow(s, { cmid, files, onlineText, submitForGrading }) {
  const sel = s.sel.assign;
  // Re-check that the files were not changed after the student approved them.
  for (const f of files) {
    const now = describeFiles([f.path])[0];
    if (now.sha256 !== f.sha256) throw new MsaError('file_changed', `${f.name} changed after approval. Prepare the submission again.`);
  }
  const page = await s.goto(`/mod/assign/view.php?id=${cmid}&action=editsubmission`);
  for (const f of files) await uploadViaFilemanager(page, sel, f);
  if (onlineText) await setEditor(page, sel.onlineTextArea, onlineText);
  await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator(sel.saveButton).first().click()]);
  await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
  const err = await page.locator('.alert-danger, .error:not(:empty)').first().innerText({ timeout: 1000 }).catch(() => '');
  if (err) throw new MsaError('moodle_error', `MSA reported: ${err.trim()}`);
  let submitted = false;
  if (submitForGrading) {
    const btn = page.locator(sel.submitForGradingButton).first();
    if (await btn.isVisible().catch(() => false)) {
      await Promise.all([page.waitForLoadState('domcontentloaded'), btn.click()]);
      const stmt = page.locator(sel.submissionStatement).first();
      if (await stmt.isVisible().catch(() => false)) await stmt.check();
      await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator(sel.confirmSubmitButton).first().click()]);
      submitted = true;
    }
  }
  const status = await tableToObject(page, sel.statusTable);
  log('info', `assignment ${cmid} saved (submitted=${submitted})`);
  return { done: true, submitted_for_grading: submitted, status, url: page.url() };
}

export async function prepareForumPost(s, { forum, discussion, replyToPostId, subject, message, files = [] }) {
  if (!message) throw new MsaError('bad_input', 'A message is required.');
  const fileInfo = describeFiles(files);
  let target;
  let where;
  if (replyToPostId) { target = `/mod/forum/post.php?reply=${Number(replyToPostId)}`; where = `Reply to post ${replyToPostId}`; }
  else if (discussion) {
    const page = await s.goto(discussion);
    const first = await page.evaluate(() => document.querySelector('[data-post-id]')?.getAttribute('data-post-id'));
    if (!first) throw new MsaError('not_found', 'Could not find the first post in that discussion.');
    target = `/mod/forum/post.php?reply=${first}`; where = `Reply in discussion: ${await page.title()}`;
  } else if (forum) {
    const cmid = cmidFrom(forum);
    const page = await s.goto(`/mod/forum/view.php?id=${cmid}`);
    const href = await page.locator(s.sel.forum.addDiscussionLink).first().getAttribute('href').catch(() => null);
    if (!href) throw new MsaError('not_allowed', 'This forum has no "Add discussion topic" button for the student.');
    target = href; where = `New discussion in: ${await page.title()}`;
  } else throw new MsaError('bad_input', 'Give forum, discussion or replyToPostId.');

  const preview = {
    title: 'Post to forum', details: { Where: where, Subject: subject || '(default "Re: …")' },
    files: fileInfo, text: message, warnings: ['Forum posts are visible to your classmates and instructors.'],
  };
  const execute = async () => {
    const sel = s.sel.forum;
    const page = await s.goto(target);
    if (subject) await page.locator(sel.subject).first().fill(subject);
    await setEditor(page, sel.message, message);
    for (const f of fileInfo) await uploadViaFilemanager(page, s.sel.assign, f);
    await Promise.all([page.waitForLoadState('domcontentloaded'), page.locator(sel.submit).first().click()]);
    const err = await page.locator('.alert-danger').first().innerText({ timeout: 1000 }).catch(() => '');
    if (err) throw new MsaError('moodle_error', `MSA reported: ${err.trim()}`);
    return { done: true, url: page.url() };
  };
  return finalizePrepare(s, preview, execute);
}

// ---------- generic page tools (for quizzes, choices, feedback and anything else) ----------

export async function readPage(s, { maxChars = 12000 } = {}) {
  const page = await s.requireLogin();
  const finalRe = s.sel.finalActionText;
  return page.evaluate(({ maxChars, finalRe }) => {
    const re = new RegExp(finalRe, 'i');
    const visible = (e) => { const r = e.getBoundingClientRect(); const st = getComputedStyle(e); return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none'; };
    document.querySelectorAll('[data-msa-ref]').forEach((e) => e.removeAttribute('data-msa-ref'));
    const els = [...document.querySelectorAll('#region-main a[href], #region-main button, #region-main input, #region-main select, #region-main textarea, #region-main [role=button], #region-main [role=radio], #region-main [role=checkbox], nav a[href]')]
      .filter((e) => e.type !== 'hidden' && visible(e)).slice(0, 300);
    const label = (e) => (e.id && document.querySelector(`label[for="${CSS.escape(e.id)}"]`)?.innerText) || e.getAttribute('aria-label') || e.closest('label')?.innerText || e.placeholder || '';
    const items = els.map((e, i) => {
      const ref = `e${i + 1}`; e.setAttribute('data-msa-ref', ref);
      const tag = e.tagName.toLowerCase(); const type = e.type || e.getAttribute('role') || '';
      const text = (e.innerText || e.value || '').trim().slice(0, 120);
      const isButton = tag === 'button' || type === 'submit' || type === 'button' || e.getAttribute('role') === 'button';
      const item = { ref, tag, type, text, label: label(e).trim().slice(0, 120) };
      if (tag === 'a') item.href = e.href;
      if (type === 'password') item.value = '(hidden)';
      else if (['checkbox', 'radio'].includes(type)) item.checked = e.checked;
      else if (tag === 'select') item.options = [...e.options].map((o) => o.text.trim()).slice(0, 30), item.value = e.selectedOptions[0]?.text;
      else if (['text', 'textarea', 'number', 'email'].includes(type) || tag === 'textarea') item.value = (e.value || '').slice(0, 200);
      if (isButton && re.test(text)) item.final = true;
      return item;
    });
    const main = document.querySelector('#region-main, main, body');
    return { url: location.href, title: document.title, text: (main?.innerText || '').slice(0, maxChars), elements: items };
  }, { maxChars, finalRe });
}

async function refLocator(s, ref) {
  const page = await s.requireLogin();
  if (!/^e\d+$/.test(ref)) throw new MsaError('bad_ref', 'Use a ref like "e12" from msa_read_page.');
  const loc = page.locator(`[data-msa-ref="${ref}"]`).first();
  if (!(await loc.count())) throw new MsaError('stale_ref', 'That element is gone. Call msa_read_page again.');
  return { page, loc };
}

async function isFinalAction(s, loc) {
  const info = await loc.evaluate((e) => ({ tag: e.tagName.toLowerCase(), type: e.type || '', role: e.getAttribute('role') || '', text: (e.innerText || e.value || '').trim() }));
  const isButton = info.tag === 'button' || ['submit', 'image'].includes(info.type) || info.role === 'button';
  return isButton && new RegExp(s.sel.finalActionText, 'i').test(info.text) ? info.text : null;
}

export async function fillField(s, ref, value) {
  const { loc } = await refLocator(s, ref);
  const type = await loc.evaluate((e) => (e.type || e.tagName).toLowerCase());
  if (type === 'password') throw new MsaError('blocked', 'Password fields are filled only by the private login, never by the assistant.');
  if (type === 'file') throw new MsaError('blocked', 'Use msa_prepare_assignment_submission or msa_prepare_forum_post to upload files.');
  if (type === 'select-one' || type === 'select') await loc.selectOption({ label: String(value) }).catch(() => loc.selectOption(String(value)));
  else if (type === 'checkbox' || type === 'radio') { if (value === false || value === 'false') await loc.uncheck(); else await loc.check(); }
  else await loc.fill(String(value));
  return { ok: true };
}

export async function clickElement(s, ref) {
  const { page, loc } = await refLocator(s, ref);
  const final = await isFinalAction(s, loc);
  if (final) throw new MsaError('needs_approval', `"${final}" finalizes something on MSA. Use msa_prepare_final_click with this ref so the student can approve it.`);
  await loc.click();
  await page.waitForLoadState('domcontentloaded').catch(() => {});
  await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
  return { ok: true, url: page.url() };
}

export async function prepareFinalClick(s, ref, summary) {
  const { page, loc } = await refLocator(s, ref);
  const text = (await loc.evaluate((e) => (e.innerText || e.value || '').trim())) || ref;
  const answers = await page.evaluate(() => [...document.querySelectorAll('#region-main input, #region-main select, #region-main textarea')]
    .filter((e) => e.type !== 'hidden' && e.type !== 'password' && (e.type !== 'radio' && e.type !== 'checkbox' || e.checked))
    .map((e) => {
      const lab = (e.id && document.querySelector(`label[for="${CSS.escape(e.id)}"]`)?.innerText) || e.name;
      return `${(lab || '').trim().slice(0, 80)}: ${e.tagName === 'SELECT' ? e.selectedOptions[0]?.text : e.value}`.slice(0, 300);
    }).filter((l) => !/^[^:]*:\s*$/.test(l)).slice(0, 60).join('\n'));
  const url = page.url();
  const preview = {
    title: `Click "${text}"`, details: { Page: await page.title(), Link: url, 'What it does': summary || '' },
    text: answers ? `Answers on the page right now:\n${answers}` : '', warnings: ['This can\'t be undone on MSA.'],
  };
  const execute = async () => {
    if (page.url() !== url) throw new MsaError('page_changed', 'The page changed since approval. Prepare it again.');
    const l = page.locator(`[data-msa-ref="${ref}"]`).first();
    await Promise.all([page.waitForLoadState('domcontentloaded'), l.click()]);
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    return { done: true, url: page.url(), page_text: clip(await page.locator('#region-main, body').first().innerText().catch(() => ''), 3000) };
  };
  return finalizePrepare(s, preview, execute);
}

export async function discoverPage(s) {
  const page = await s.getPage();
  return page.evaluate(() => ({
    url: location.href, title: document.title, bodyClasses: document.body.className,
    headings: [...document.querySelectorAll('h1,h2,h3')].map((h) => h.innerText.trim()).filter(Boolean).slice(0, 20),
    forms: [...document.forms].map((f) => ({ id: f.id, action: f.getAttribute('action'), fields: [...f.elements].map((e) => ({ tag: e.tagName.toLowerCase(), type: e.type, name: e.name, id: e.id })).slice(0, 60) })),
    buttons: [...document.querySelectorAll('button, input[type=submit], a.btn')].map((b) => ({ text: (b.innerText || b.value || '').trim().slice(0, 60), id: b.id, cls: b.className.slice(0, 80) })).slice(0, 60),
    regions: [...document.querySelectorAll('[data-region]')].map((r) => r.getAttribute('data-region')).slice(0, 40),
  }));
}

// ---------- approval plumbing ----------

async function finalizePrepare(s, preview, execute) {
  const { id } = await requestApproval(preview, execute);
  const browserMode = s.settings.confirmationMode === 'browser';
  return {
    pending_id: id,
    preview: { ...preview, files: preview.files?.map(({ name, sizeHuman }) => ({ name, size: sizeHuman })) },
    next: browserMode
      ? 'Show this preview to the student. An approval page opened in their web browser. When they say they approved it, call msa_execute_approved with this pending_id. If they closed it, call msa_reopen_approval.'
      : 'Show this preview to the student and ask for an explicit yes. Only after they say yes, call msa_execute_approved with student_said_yes=true.',
  };
}
