// Read-only diagnostic: dumps how MSA's Moodle exposes dates, using the plugin's
// saved browser session. No credentials are read or written. Output: a JSON file.
import fs from 'node:fs';
import path from 'node:path';
import { Session } from '../src/browser.js';
import { listCourses, courseContents } from '../src/moodle.js';

const out = { at: new Date().toISOString(), errors: [] };
const s = new Session({ headless: true });
const safe = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out.errors.push(`${name}: ${e.message.split('\n')[0]}`); } };
const now = Math.floor(Date.now() / 1000);
try {
  await s.run(async () => {
    const page = await s.goto('/my/');
    out.state = await s.detectState(page);
    if (out.state !== 'logged_in') { out.note = 'Not logged in: run "msa-elearning login" first.'; return; }
    await safe('action_events', async () => (await s.ajax('core_calendar_get_action_events_by_timesort', { timesortfrom: now - 30 * 86400, timesortto: now + 120 * 86400, limitnum: 50, limittononsuspendedevents: true })).events.map((e) => ({ name: e.name, mod: e.modulename, type: e.eventtype, due: new Date(e.timesort * 1000).toISOString(), course: e.course?.shortname, overdue: e.overdue })));
    await safe('upcoming_view', async () => (await s.ajax('core_calendar_get_calendar_upcoming_view', { courseid: 1, categoryid: 0 })).events.map((e) => ({ name: e.name, mod: e.modulename, type: e.eventtype, due: new Date(e.timestart * 1000).toISOString(), course: e.course?.shortname })));
    const d = new Date();
    await safe('monthly_view', async () => {
      const m = await s.ajax('core_calendar_get_calendar_monthly_view', { year: d.getFullYear(), month: d.getMonth() + 1, courseid: 1, categoryid: 0, includenavigation: false, mini: true, day: 1 });
      return m.weeks.flatMap((w) => w.days.flatMap((day) => (day.events || []).map((e) => ({ name: e.name, mod: e.modulename, type: e.eventtype, due: new Date(e.timestart * 1000).toISOString(), course: e.course?.shortname }))));
    });
    await safe('courses_inprogress', () => listCourses(s, 'inprogress'));
    await safe('courses_all', async () => (await listCourses(s, 'all')).map((c) => ({ id: c.id, name: c.name })));
    const courses = (out.courses_inprogress?.length ? out.courses_inprogress : out.courses_all || []).slice(0, 12);
    out.courses = [];
    for (const c of courses) {
      const entry = { id: c.id, name: c.name };
      try {
        const cc = await courseContents(s, c.id);
        entry.sections = cc.sections.map((sec) => ({ title: sec.title, activities: sec.activities.map((a) => `${a.type}: ${a.name}`).slice(0, 40) }));
      } catch (e) { entry.contents_error = e.message; }
      try {
        const pg = await s.goto(`/course/view.php?id=${c.id}`);
        await pg.waitForTimeout(1500);
        entry.page_dates = await pg.evaluate(() => [...document.querySelectorAll('li.activity, [data-for=cmitem]')].map((a) => {
          const name = (a.querySelector('.instancename, .activityname')?.innerText || '').trim().split('\n')[0];
          const dates = (a.querySelector('[data-region=activity-dates], .activity-dates, .activity-information')?.innerText || '').trim().replace(/\s+/g, ' ');
          const type = [...a.classList].find((x) => x.startsWith('modtype_'));
          return dates ? { type, name, dates } : null;
        }).filter(Boolean).slice(0, 60));
        entry.format = await pg.evaluate(() => document.body.className.match(/format-\w+/)?.[0]);
        entry.subcourse_links = await pg.evaluate(() => [...new Set([...document.querySelectorAll('#region-main a[href*="course/view.php?id="]')].map((a) => a.innerText.trim() + ' -> ' + a.href))].slice(0, 20));
      } catch (e) { entry.page_error = e.message; }
      out.courses.push(entry);
    }
    // Sample a few assignment pages
    const assignUrls = [];
    for (const c of courses.slice(0, 6)) {
      try { const cc = await courseContents(s, c.id); for (const sec of cc.sections) for (const a of sec.activities) if (['assign', 'quiz', 'workshop', 'forum', 'lesson', 'turnitintooltwo', 'url', 'page'].includes(a.type) && a.url) assignUrls.push({ type: a.type, url: a.url }); } catch {}
    }
    out.samples = [];
    for (const a of assignUrls.filter((x) => x.type === 'assign').slice(0, 4).concat(assignUrls.filter((x) => x.type !== 'assign' && x.type !== 'url' && x.type !== 'page').slice(0, 3))) {
      try {
        const pg = await s.goto(a.url);
        out.samples.push({ type: a.type, title: await pg.title(), dates: await pg.evaluate(() => (document.querySelector('[data-region=activity-dates], .activity-dates, .activity-information')?.innerText || '').trim()), table: await pg.evaluate(() => [...document.querySelectorAll('table.generaltable tr')].map((tr) => tr.innerText.replace(/\s+/g, ' ').trim()).slice(0, 12)) });
      } catch (e) { out.samples.push({ url: a.url, error: e.message }); }
    }
    out.type_counts = {};
    for (const c of out.courses) for (const sec of c.sections || []) for (const a of sec.activities) { const t = a.split(':')[0]; out.type_counts[t] = (out.type_counts[t] || 0) + 1; }
  });
} finally { await s.close(); }
const dir = path.resolve(process.argv[2] || 'diagnostics');
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, `deadlines-${Date.now()}.json`);
fs.writeFileSync(file, JSON.stringify(out, null, 2));
console.log(`state=${out.state} action_events=${out.action_events?.length} upcoming=${out.upcoming_view?.length} month=${out.monthly_view?.length} courses=${out.courses?.length} errors=${out.errors.length}\nWrote ${file}`);
