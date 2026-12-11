// One shared Playwright browser with a persistent profile, so the Moodle session
// cookie survives between runs and the student rarely has to log in again.
import { chromium } from 'playwright-core';
import { PATHS, loadSettings, loadSelectors, ensureDirs } from './config.js';
import { getSecret, setSecret, deleteSecret, KEYS } from './secrets.js';
import { waitForCodeViaImap } from './email-code.js';
import { log } from './log.js';

export class MsaError extends Error {
  constructor(code, message, extra = {}) { super(message); this.code = code; this.extra = extra; }
}

/** Click the submit button of the form that contains `fieldSel` (not some other
 *  button on the page, like the hidden search icon). If the page already moved on
 *  by itself (MSA auto-submits the code form), skip the click. */
async function submitFormOf(page, fieldSel, submitSel, leftPage) {
  const moved = await page.waitForURL((u) => leftPage(u), { timeout: 1500 }).then(() => true).catch(() => false);
  if (moved) return;
  const form = page.locator('form').filter({ has: page.locator(fieldSel) }).first();
  const btn = (await form.count()) ? form.locator(submitSel).first() : page.locator(submitSel).first();
  try {
    await Promise.all([page.waitForLoadState('domcontentloaded'), btn.click({ timeout: 10_000 })]);
  } catch (e) {
    if (!leftPage(new URL(page.url()))) {
      // Last resort: submit the form directly.
      const ok = await form.evaluate((f) => { f.requestSubmit ? f.requestSubmit() : f.submit(); return true; }).catch(() => false);
      if (!ok) throw e;
      await page.waitForLoadState('domcontentloaded').catch(() => {});
    }
  }
}

export class Session {
  constructor(opts = {}) {
    this.opts = opts;
    this.context = null;
    this.page = null;
    this.queue = Promise.resolve();
    this.verificationStartedAt = null;
  }

  get settings() { return loadSettings(); }
  get sel() { return loadSelectors(); }
  url(p = '/') { return this.settings.baseUrl + (p.startsWith('/') ? p : '/' + p); }

  /** Run browser work one task at a time. */
  run(fn) {
    const next = this.queue.then(() => fn(), () => fn());
    this.queue = next.catch(() => {});
    return next;
  }

  async start() {
    if (this.context) return;
    ensureDirs();
    const s = this.settings;
    const headless = this.opts.headless ?? s.headless;
    const tries = [s.browserChannel, 'msedge', 'chrome', undefined].filter((v, i, a) => a.indexOf(v) === i);
    let lastErr;
    for (const channel of tries) {
      try {
        this.context = await chromium.launchPersistentContext(PATHS.profile, {
          channel, headless, acceptDownloads: true, viewport: { width: 1280, height: 900 },
          args: ['--disable-blink-features=AutomationControlled'],
        });
        log('info', `browser started (${channel || 'bundled chromium'}, headless=${headless})`);
        break;
      } catch (e) { lastErr = e; }
    }
    if (!this.context) {
      throw new MsaError('browser_unavailable', `Could not start a browser. Install Microsoft Edge or Google Chrome, or run "npx playwright install chromium". (${lastErr?.message?.split('\n')[0]})`);
    }
    this.context.setDefaultTimeout(30_000);
    await this.restoreSessionCookies();
    this.page = this.context.pages()[0] || await this.context.newPage();
    this.context.on('close', () => { this.context = null; this.page = null; });
  }

  async getPage() {
    await this.start();
    if (!this.page || this.page.isClosed()) this.page = await this.context.newPage();
    return this.page;
  }

  async close() {
    if (this.context) {
      await this.saveSessionCookies();
      await this.context.close().catch(() => {});
    }
    this.context = null; this.page = null;
  }

  // Moodle's login cookie (MoodleSession) is a browser-session cookie, so the
  // browser drops it when it closes and the next run would be a guest again.
  // We keep those session cookies in the OS keychain (not on disk) and put them
  // back when the browser starts.
  async saveSessionCookies() {
    try {
      const base = new URL(this.settings.baseUrl);
      const cookies = (await this.context.cookies(base.origin))
        .filter((c) => c.expires === -1 || c.expires === undefined)
        .map(({ name, value, domain, path, secure, httpOnly, sameSite }) => ({ name, value, domain, path, secure, httpOnly, sameSite }));
      if (!cookies.length) return;
      const json = JSON.stringify(cookies);
      if (json.length < 2400) await setSecret(KEYS.sessionCookies, json);
    } catch (e) { log('warn', 'could not save session cookies', { e: e.message }); }
  }

  async restoreSessionCookies() {
    try {
      const json = await getSecret(KEYS.sessionCookies);
      if (json) await this.context.addCookies(JSON.parse(json).map((c) => ({ ...c, expires: -1 })));
    } catch (e) { log('warn', 'could not restore session cookies', { e: e.message }); }
  }

  /** Sign out of MSA here: drop all MSA cookies (incl. any "remember this device"
   *  cookie) so the next login goes through the full username + email-code flow. */
  async logout() {
    return this.run(async () => {
      await this.start();
      const host = new URL(this.settings.baseUrl).hostname;
      const root = host.split('.').slice(-3).join('.');
      for (const domain of [host, `.${host}`, root, `.${root}`]) await this.context.clearCookies({ domain }).catch(() => {});
      await deleteSecret(KEYS.sessionCookies);
      this.verificationStartedAt = null;
      log('info', 'logged out (cookies cleared)');
      return { status: 'logged_out', message: 'Signed out. The next msa_login will need the email verification code.' };
    });
  }

  /** Only allow pages on the MSA e-learning site. */
  assertOnSite(target) {
    const base = new URL(this.settings.baseUrl);
    const u = new URL(target, base);
    if (u.origin !== base.origin) throw new MsaError('off_site', `Only ${base.origin} pages can be opened with the student's session.`);
    return u.toString();
  }

  async goto(target) {
    const page = await this.getPage();
    await page.goto(this.assertOnSite(target), { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle', { timeout: 8000 }).catch(() => {});
    return page;
  }

  async detectState(page) {
    const sel = this.sel;
    const path = new URL(page.url()).pathname;
    if (path.includes(sel.verification.pagePathContains)) return 'verification';
    if (path.includes(sel.login.changePasswordPathContains)) return 'password_change_required';
    const info = await page.evaluate(({ loginField, guestRe }) => {
      const re = new RegExp(guestRe, 'i');
      const loginInfo = document.querySelector('.logininfo')?.innerText || '';
      return {
        notLoggedIn: document.body?.classList.contains('notloggedin') ?? true,
        // MSA lets visitors in as "guest" automatically. Moodle counts a guest as
        // logged in, so check for it explicitly.
        guest: re.test(loginInfo) || re.test(document.title) || Boolean(document.querySelector('.usermenu a[href*="login/index.php"], .usermenu .login a')),
        hasLoginForm: Boolean(document.querySelector(loginField)),
        hasM: typeof M !== 'undefined' && Boolean(M.cfg?.sesskey),
      };
    }, { loginField: sel.login.password, guestRe: sel.login.guestPattern }).catch(() => ({ notLoggedIn: true, guest: false, hasLoginForm: false, hasM: false }));
    if (info.hasLoginForm || path.includes(sel.login.pagePathContains)) return 'login';
    if (info.guest) return 'guest';
    if (!info.notLoggedIn && info.hasM) return 'logged_in';
    return 'unknown';
  }

  async state() {
    return this.run(async () => {
      const page = await this.getPage();
      if (!page.url().startsWith(this.settings.baseUrl)) await this.goto('/my/');
      return this.detectState(page);
    });
  }

  /** Log in with the keychain credentials. Returns a status object for the AI. */
  async login() {
    return this.run(async () => {
      const page = await this.goto('/my/');
      let state = await this.detectState(page);
      if (state === 'logged_in') return { status: 'logged_in', message: 'Already logged in to MSA E-learning.' };
      if (state === 'guest' || state === 'unknown') {
        await this.goto('/login/index.php');
        state = await this.detectState(page);
      }

      if (state === 'login') {
        const username = await getSecret(KEYS.username);
        const password = await getSecret(KEYS.password);
        if (!username || !password) {
          return { status: 'needs_setup', message: 'No saved MSA login. Call msa_open_private_setup so the student can type it on a private local page. Never ask for the password in chat.' };
        }
        const sel = this.sel.login;
        await page.locator(sel.username).first().fill(username);
        await page.locator(sel.password).first().fill(password);
        this.verificationStartedAt = Date.now();
        await submitFormOf(page, sel.password, sel.submit, (u) => !u.pathname.includes(sel.pagePathContains));
        await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
        state = await this.detectState(page);
        if (state === 'login' || state === 'guest') {
          const err = await page.locator(sel.error).first().innerText().catch(() => '');
          log('warn', 'login rejected');
          return { status: 'bad_credentials', message: `MSA rejected the login${err ? `: "${err.trim()}"` : ''}. Ask the student to fix it with msa_open_private_setup.` };
        }
      }
      return this.afterLogin(page, state);
    });
  }

  async afterLogin(page, state) {
    if (state === 'logged_in') { log('info', 'logged in'); await this.saveSessionCookies(); return { status: 'logged_in', message: 'Logged in to MSA E-learning.' }; }
    if (state === 'password_change_required') {
      return { status: 'password_change_required', message: 'MSA wants the student to change their password. Ask them to run "msa-elearning open-browser", change it there, then update it with msa_open_private_setup.' };
    }
    if (state === 'verification') return this.handleVerification(page);
    return { status: 'unknown', message: `Login ended on an unexpected page (${new URL(page.url()).pathname}). Use msa_discover_page to inspect it.` };
  }

  async handleVerification(page) {
    const sel = this.sel.verification;
    const v = this.settings.verification;
    this.verificationStartedAt ??= Date.now();
    // If MSA asks which factor to use, pick email.
    const codeVisible = await page.locator(sel.codeInput).first().isVisible().catch(() => false);
    if (!codeVisible) {
      const emailFactor = page.locator(sel.factorEmailLink).first();
      if (await emailFactor.isVisible().catch(() => false)) {
        this.verificationStartedAt = Date.now();
        await emailFactor.click();
        await page.waitForLoadState('domcontentloaded');
      }
    }
    if (v.mode === 'imap') {
      log('info', 'waiting for verification code over IMAP');
      const code = await waitForCodeViaImap(v, this.verificationStartedAt).catch((e) => { log('warn', 'imap failed', { e: e.message }); return null; });
      if (code) return this.submitCode(page, code);
      return { status: 'verification_code_required', message: 'No code arrived over IMAP within 2 minutes. Check the student\'s email with your email connector, or ask them to read it, then call msa_enter_verification_code.', ...this.codeSearchHint() };
    }
    return {
      status: 'verification_code_required',
      message: 'MSA sent a verification code to the student\'s email. Use your email connector (Gmail or Outlook) to search ONLY for the newest message matching the filter below, read the code, and call msa_enter_verification_code. Do not open or summarise other emails.',
      ...this.codeSearchHint(),
    };
  }

  codeSearchHint() {
    const v = this.settings.verification;
    const after = new Date((this.verificationStartedAt || Date.now()) - 60_000);
    return {
      email_filter: {
        from_contains: v.senderContains,
        subject_contains: v.subjectContains || '(any; usually mentions "verification code")',
        received_after: after.toISOString(),
        gmail_query: `from:${v.senderContains} newer_than:1h${v.subjectContains ? ` subject:"${v.subjectContains}"` : ''}`,
        max_age_minutes: v.maxAgeMinutes,
      },
    };
  }

  async enterVerificationCode(code) {
    return this.run(async () => {
      const clean = String(code || '').trim().replace(/\s+/g, '');
      if (!/^[A-Za-z0-9]{4,10}$/.test(clean)) throw new MsaError('bad_code', 'A verification code is 4 to 10 letters or digits.');
      const age = Date.now() - (this.verificationStartedAt || 0);
      if (!this.verificationStartedAt || age > this.settings.verification.maxAgeMinutes * 60_000) {
        throw new MsaError('no_pending_verification', 'No recent login is waiting for a code. Call msa_login first.');
      }
      const page = await this.getPage();
      if ((await this.detectState(page)) !== 'verification') return { status: await this.detectState(page), message: 'The verification page is no longer open.' };
      return this.submitCode(page, clean);
    });
  }

  async submitCode(page, code) {
    const sel = this.sel.verification;
    await page.locator(sel.codeInput).first().fill(code);
    await submitFormOf(page, sel.codeInput, sel.submit, (u) => !u.pathname.includes(sel.pagePathContains));
    await page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {});
    const state = await this.detectState(page);
    if (state === 'verification') {
      const err = await page.locator(sel.error).first().innerText().catch(() => '');
      return { status: 'code_rejected', message: `MSA did not accept the code${err ? `: "${err.trim()}"` : ''}. Find the newest code email and try again.`, ...this.codeSearchHint() };
    }
    this.verificationStartedAt = null;
    return this.afterLogin(page, state);
  }

  /** Make sure we are logged in, or throw a clear error for the AI. */
  async requireLogin() {
    const page = await this.getPage();
    let state = page.url().startsWith(this.settings.baseUrl) ? await this.detectState(page) : 'unknown';
    if (state !== 'logged_in') { await this.goto('/my/'); state = await this.detectState(page); }
    if (state !== 'logged_in') throw new MsaError('not_logged_in', 'Not logged in to MSA E-learning. Call msa_login first.', { state });
    return page;
  }

  /** Call a Moodle AJAX web service function with the browser's own session. */
  async ajax(methodname, args) {
    const page = await this.requireLogin();
    const hasM = await page.evaluate(() => typeof M !== 'undefined' && Boolean(M.cfg?.sesskey)).catch(() => false);
    if (!hasM) await this.goto('/my/');
    const res = await page.evaluate(async ({ methodname, args }) => {
      const r = await fetch(`${M.cfg.wwwroot}/lib/ajax/service.php?sesskey=${M.cfg.sesskey}&info=${methodname}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin',
        body: JSON.stringify([{ index: 0, methodname, args }]),
      });
      const j = await r.json();
      if (!Array.isArray(j)) return { error: j.error || j.message || 'request failed', code: j.errorcode };
      if (j[0].error) return { error: j[0].exception?.message || 'request failed', code: j[0].exception?.errorcode };
      return { data: j[0].data };
    }, { methodname, args });
    if (res.error) throw new MsaError('moodle_ajax', `${methodname}: ${res.error}`, { errorcode: res.code });
    return res.data;
  }
}
