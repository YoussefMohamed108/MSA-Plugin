// Read-only: who is the saved session logged in as, and what do the course APIs return raw?
import { Session } from '../src/browser.js';
const s = new Session({ headless: true });
const out = {};
try {
  const page = await s.goto('/my/');
  out.url = page.url();
  out.page = await page.evaluate(() => ({
    title: document.title,
    bodyClasses: document.body.className.split(' ').filter((c) => /log|guest|page-|path-|theme|format/.test(c)),
    userMenu: (document.querySelector('.usermenu, #user-menu-toggle, .userbutton')?.innerText || '').trim().slice(0, 80),
    loginLinkVisible: Boolean(document.querySelector('a[href*="login/index.php"]')),
    guestText: /guest/i.test(document.querySelector('.usermenu, .logininfo')?.innerText || ''),
    logininfo: (document.querySelector('.logininfo')?.innerText || '').trim().slice(0, 120),
    mainText: (document.querySelector('#region-main')?.innerText || '').trim().slice(0, 600),
  }));
  const raw = await page.evaluate(async () => {
    const call = async (methodname, args) => {
      const r = await fetch(`${M.cfg.wwwroot}/lib/ajax/service.php?sesskey=${M.cfg.sesskey}&info=${methodname}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([{ index: 0, methodname, args }]) });
      return (await r.text()).slice(0, 1500);
    };
    return {
      courses: await call('core_course_get_enrolled_courses_by_timeline_classification', { offset: 0, limit: 0, classification: 'all', sort: 'fullname', customfieldname: '', customfieldvalue: '' }),
      recent: await call('core_course_get_recent_courses', { limit: 10 }),
      events: await call('core_calendar_get_action_events_by_timesort', { timesortfrom: Math.floor(Date.now() / 1000) - 2592000, limitnum: 10 }),
    };
  });
  out.raw = raw;
  const p2 = await s.goto('/my/courses.php'); await p2.waitForTimeout(3000);
  out.mycourses = await p2.evaluate(() => ({ url: location.href, links: [...document.querySelectorAll('a[href*="course/view.php?id="]')].length, text: (document.querySelector('#region-main')?.innerText || '').trim().slice(0, 500) }));
  const p3 = await s.goto('/calendar/view.php?view=upcoming'); await p3.waitForTimeout(2000);
  out.calendar = await p3.evaluate(() => ({ url: location.href, text: (document.querySelector('#region-main')?.innerText || '').trim().slice(0, 800) }));
} catch (e) { out.error = e.message.split('\n')[0]; } finally { await s.close(); }
console.log(JSON.stringify(out, null, 2));
