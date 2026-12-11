// A tiny fake of MSA's Moodle pages, just enough to test login, verification,
// deadlines, assignment upload/submit and the final-click guard.
import http from 'node:http';

export function startMock({ port = 0 } = {}) {
  const state = { submission: { files: [], text: '', status: 'No attempt' }, quizSubmitted: false, posts: [] };
  const sessions = new Map(); // sid -> 'mfa' | 'ok'
  const now = () => Math.floor(Date.now() / 1000);
  const page = (body, { loggedIn = false, title = 'MSA' } = {}) => `<!doctype html><html><head><title>${title}</title>
    <script>var M={cfg:{wwwroot:location.origin,sesskey:${loggedIn ? "'SESS123'" : "'guest'"}}};</script></head>
    <body class="${loggedIn ? 'loggedin' : 'notloggedin'}">${loggedIn ? '<div class="usermenu"><span class="userbutton">Student</span></div>' : ''}
    <form action="/search"><button type="submit" class="btn search-icon" style="display:none">s</button></form><div id="region-main">${body}</div></body></html>`;
  const sid = (req) => (req.headers.cookie || '').match(/sid=(\w+)/)?.[1];
  const body = (req) => new Promise((r) => { let d = ''; req.on('data', (c) => (d += c)); req.on('end', () => r(d)); });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    const s = sessions.get(sid(req));
    const html = (h, code = 200) => { res.writeHead(code, { 'content-type': 'text/html' }); res.end(h); };
    const go = (loc, cookie) => { res.writeHead(303, { location: loc, ...(cookie ? { 'set-cookie': cookie } : {}) }); res.end(); };

    if (u.pathname === '/login/index.php') {
      if (req.method === 'POST') {
        const f = new URLSearchParams(await body(req));
        if (f.get('username') === 'student1' && f.get('password') === 'p@ss') {
          const id = Math.random().toString(36).slice(2); sessions.set(id, 'mfa');
          return go('/admin/tool/mfa/auth.php', `sid=${id}; Path=/`);
        }
        return html(page('<div id="loginerrormessage" class="alert alert-danger">Invalid login, please try again</div>' + loginForm()));
      }
      return html(page(loginForm()));
    }
    if (u.pathname === '/admin/tool/mfa/auth.php') {
      if (s !== 'mfa') return go('/login/index.php');
      if (req.method === 'POST') {
        const f = new URLSearchParams(await body(req));
        if (f.get('verificationcode') === '123456') { sessions.set(sid(req), 'ok'); return go('/my/'); }
        return html(page(`<div class="alert alert-danger">Wrong code</div>${mfaForm()}`));
      }
      return html(page(mfaForm()));
    }
    // Like MSA: visitors get an automatic guest dashboard instead of a login redirect.
    if (s !== 'ok' && u.pathname === '/my/') return html(page('<div class="logininfo">You are currently using guest access (<a href="/login/index.php">Log in</a>)</div><p>No events</p>', { loggedIn: true, title: 'Dashboard (Guest) | MSA University' }));
    if (s !== 'ok') return go('/login/index.php');

    if (u.pathname === '/my/') return html(page('<h1>Dashboard</h1>', { loggedIn: true }));
    if (u.pathname === '/lib/ajax/service.php') {
      const [call] = JSON.parse(await body(req));
      if (u.searchParams.get('sesskey') !== 'SESS123') return res.end(JSON.stringify({ error: 'bad sesskey' }));
      let data;
      if (call.methodname === 'core_course_get_enrolled_courses_by_timeline_classification') data = { courses: [{ id: 7, fullname: 'Software Engineering', shortname: 'CS301', viewurl: '/course/view.php?id=7', hasprogress: true, progress: 40 }].concat(call.args.classification === 'all' ? [{ id: 9, fullname: 'Advanced AI', shortname: 'CSE5635', viewurl: '/course/view.php?id=9' }, { id: 3, fullname: 'Old course', shortname: 'OLD', viewurl: '/course/view.php?id=3' }] : []) };
      else if (call.methodname === 'core_calendar_get_action_events_by_timesort') data = { events: [
        { id: 900, name: 'Lab 3 is due', activityname: 'Lab 3', modulename: 'assign', eventtype: 'due', instance: 3, timesort: now() + 20 * 3600, course: { id: 7, fullname: 'Software Engineering' }, url: `${u.origin || ''}/mod/assign/view.php?id=55`, action: { name: 'Add submission', actionable: true } },
        { id: 901, name: 'Quiz 2 closes', activityname: 'Thesis &amp;amp; Quiz 2', modulename: 'quiz', eventtype: 'close', timesort: now() + 5 * 86400, course: { id: 7, fullname: 'Software Engineering' }, url: '/mod/quiz/view.php?id=60', action: { name: 'Attempt quiz', actionable: true } },
      ] };
      else if (call.methodname === 'core_calendar_get_calendar_upcoming_view') data = { events: [
        { id: 902, name: 'Lab Work 8 is due', activityname: 'Lab Work 8', modulename: 'assign', eventtype: 'due', instance: 8, timestart: now() + 3 * 3600, course: { id: 9, fullname: 'Advanced AI' }, url: '/mod/assign/view.php?id=88' },
        { id: 900, name: 'Lab 3 is due', activityname: 'Lab 3', modulename: 'assign', eventtype: 'due', instance: 3, timestart: now() + 20 * 3600, course: { id: 7, fullname: 'Software Engineering' }, url: `${u.origin || ''}/mod/assign/view.php?id=55` },
        { id: 903, name: 'Attendance', modulename: 'attendance', eventtype: 'attendance', timestart: now() + 3600, course: { id: 9, fullname: 'Advanced AI' }, url: '/mod/attendance/view.php?id=1' },
      ] };
      else if (call.methodname === 'core_calendar_get_calendar_monthly_view') data = { weeks: [] };
      else if (call.methodname === 'core_courseformat_get_state') data = JSON.stringify({ course: { id: 7, fullname: 'Software Engineering' }, section: [{ id: 1, title: 'Week 1', cmlist: ['55', '60'] }], cm: [{ id: 55, name: 'Lab 3', module: 'assign', url: '/mod/assign/view.php?id=55', uservisible: true }, { id: 60, name: 'Quiz 2', module: 'quiz', url: '/mod/quiz/attempt.php', uservisible: true }] });
      else return res.end(JSON.stringify([{ error: true, exception: { message: 'unknown function' } }]));
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify([{ error: false, data }]));
    }
    if (u.pathname === '/mod/assign/view.php') {
      if (req.method === 'POST') {
        const f = new URLSearchParams(await body(req));
        if (f.get('action') === 'savesubmission') {
          state.submission.files.push(...(f.get('files') || '').split('|').filter(Boolean));
          state.submission.text = f.get('onlinetext_editor[text]') || state.submission.text;
          state.submission.status = 'Draft (not submitted)';
          return go('/mod/assign/view.php?id=55');
        }
        if (f.get('action') === 'submit') return html(page(`<form method="post" action="/mod/assign/view.php"><input type="hidden" name="action" value="confirmsubmit">
           <label><input type="checkbox" id="id_submissionstatement" name="submissionstatement" value="1">This is my own work</label>
           <input type="submit" id="id_submitbutton" value="Continue"></form>`, { loggedIn: true }));
        if (f.get('action') === 'confirmsubmit') {
          if (f.get('submissionstatement') !== '1') return html(page('<div class="alert alert-danger">You must agree</div>', { loggedIn: true }));
          state.submission.status = 'Submitted for grading'; return go('/mod/assign/view.php?id=55');
        }
      }
      if (u.searchParams.get('action') === 'editsubmission') return html(page(editForm(), { loggedIn: true }));
      return html(page(`<div class="page-header-headings"><h1>Lab 3</h1></div><div data-region="activity-dates">Due: tomorrow</div>
        <div class="activity-description">Write a test plan.</div>
        <a href="/mod/assign/view.php?id=55&action=editsubmission">Add submission</a>
        ${state.submission.status !== 'No attempt' ? '<form method="post" action="/mod/assign/view.php"><input type="hidden" name="action" value="submit"><button type="submit">Submit assignment</button></form>' : ''}
        <div class="submissionstatustable"><table class="generaltable"><tr><th>Submission status</th><td>${state.submission.status}</td></tr>
        <tr><th>Due date</th><td>Tomorrow 23:59</td></tr><tr><th>File submissions</th><td>${state.submission.files.join(', ')}</td></tr></table></div>`, { loggedIn: true, title: 'Lab 3' }));
    }
    if (u.pathname === '/mod/quiz/attempt.php') {
      if (req.method === 'POST') { state.quizSubmitted = true; return html(page('<h2>Attempt finished</h2>', { loggedIn: true })); }
      return html(page(`<form method="post"><p>Q1: 2+2?</p><label for="a1">4</label><input type="radio" id="a1" name="q1" value="4"><label for="a2">5</label><input type="radio" id="a2" name="q1" value="5">
        <a href="/my/">Back to dashboard</a> <button type="submit">Submit all and finish</button></form>`, { loggedIn: true, title: 'Quiz 2' }));
    }
    html(page('not found'), 404);
  });

  function loginForm() {
    return `<form id="login" method="post" action="/login/index.php"><input id="username" name="username"><input id="password" name="password" type="password"><button id="loginbtn" type="submit">Log in</button></form>`;
  }
  function mfaForm() {
    return `<form method="post" action="/admin/tool/mfa/auth.php"><label for="id_verificationcode">Verification code</label><input id="id_verificationcode" name="verificationcode" oninput="if(this.value.length===6)this.form.submit()"><input type="submit" id="id_submitbutton" value="Verify code"></form>`;
  }
  function editForm() {
    return `<form id="sub" method="post" action="/mod/assign/view.php"><input type="hidden" name="action" value="savesubmission"><input type="hidden" name="files" id="files">
      <div class="filemanager"><div class="fp-btn-add"><a href="#" onclick="document.getElementById('picker').style.display='block';return false">Add...</a></div><div id="list"></div>
      <div class="fp-restrictions">Accepted file types: .pdf .docx</div></div>
      <div class="file-picker" id="picker" style="display:none"><div class="fp-repo"><a href="#" onclick="document.getElementById('up').style.display='block';return false">Upload a file</a></div>
        <div id="up" style="display:none"><input type="file" name="repo_upload_file"><button type="button" class="fp-upload-btn" onclick="
          var f=this.previousElementSibling.files[0]; var d=document.createElement('div'); d.className='fp-filename'; d.textContent=f.name; document.getElementById('list').appendChild(d);
          var h=document.getElementById('files'); h.value=(h.value?h.value+'|':'')+f.name; document.getElementById('picker').style.display='none'; this.previousElementSibling.value='';">Upload this file</button></div></div>
      <textarea id="id_onlinetext_editor" name="onlinetext_editor[text]"></textarea>
      <input type="submit" id="id_submitbutton" value="Save changes"></form>`;
  }

  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}` })));
}
