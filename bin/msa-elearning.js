#!/usr/bin/env node
// msa-elearning: MCP server + student CLI for MSA University's e-learning.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [cmd = 'help', ...rest] = process.argv.slice(2);
const say = (s) => process.stdout.write(s + '\n');

const help = `msa-elearning: MSA E-learning helper for AI assistants

  setup               Open a private local page to save your MSA login (the AI never sees it)
  logout              Sign out (next login needs the email code again)
  login               Test the login (asks for the email code in this terminal if needed)
  deadlines [days]    Print upcoming deadlines
  remind              Check deadlines once and send reminders (used by the scheduled task)
  install-reminder [hours]   Schedule "remind" every N hours (default 3) with Windows Task Scheduler
  uninstall-reminder  Remove the scheduled task
  discover            Open a visible browser; every MSA page you visit is mapped to discovery files
  open-browser        Open the plugin's browser profile visibly (e.g. to change your password)
  install [target]    Add the MCP server + skill to: claude-desktop, claude-code, codex, antigravity, all
  status              Show what is saved (yes/no only) and where files live
  mcp                 Run the MCP server on stdio (what AI apps launch)
`;

async function withSession(fn, opts) {
  const { Session } = await import('../src/browser.js');
  const s = new Session(opts);
  try { return await fn(s); } finally { await s.close(); }
}

async function interactiveLogin(s) {
  let r = await s.login();
  while (r.status === 'verification_code_required' || r.status === 'code_rejected') {
    say(r.message.split('.')[0] + '.');
    const readline = await import('node:readline/promises');
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    const code = await rl.question('Verification code from your email: ');
    rl.close();
    r = await s.enterVerificationCode(code);
  }
  return r;
}

const commands = {
  async help() { say(help); },
  async mcp() { const { startServer } = await import('../src/server.js'); await startServer(); },

  async setup() {
    const { openSetupPage, waitForSetup } = await import('../src/secure-ui.js');
    const url = await openSetupPage();
    say(`A private setup page opened in your browser.\nIf it didn't, open: ${url}\nWaiting for you to click "Save privately"…`);
    const keep = setInterval(() => {}, 1000);
    await waitForSetup();
    clearInterval(keep);
    say('Saved to your OS keychain. Next: msa-elearning login');
    process.exit(0);
  },

  async login() {
    const r = await withSession(interactiveLogin);
    say(`${r.status}: ${r.message}`);
  },

  async logout() {
    const r = await withSession((s) => s.logout());
    say(r.message);
  },

  async deadlines(days = '14') {
    const { upcomingDeadlines } = await import('../src/moodle.js');
    await withSession(async (s) => {
      const r = await interactiveLogin(s);
      if (r.status !== 'logged_in') return say(r.message);
      const items = await upcomingDeadlines(s, { days: Number(days) });
      if (!items.length) return say('No deadlines in that period.');
      for (const i of items) {
        const tag = i.overdue ? 'OVERDUE ' : !i.needs_action ? 'done?   ' : '        ';
        say(`${tag}${i.due_local.padEnd(22)} ${i.activity}  [${i.course}]\n    ${i.url || ''}`);
      }
      say('\n"done?" = Moodle no longer lists it as to-do (usually already submitted).');
    });
  },

  async remind() {
    const { runReminders } = await import('../src/reminders.js');
    const r = await withSession((s) => runReminders(s), { headless: true });
    say(JSON.stringify({ ok: r.ok, upcoming: r.upcoming, notified: r.notified?.length ?? 0 }));
  },

  async 'install-reminder'(hours = '3') {
    const node = process.execPath; const bin = path.join(ROOT, 'bin', 'msa-elearning.js');
    if (process.platform !== 'win32') {
      say(`Add this line with "crontab -e":\n0 */${Number(hours)} * * * "${node}" "${bin}" remind >/dev/null 2>&1`);
      return;
    }
    const { execFileSync } = await import('node:child_process');
    const tr = `"${node}" "${bin}" remind`;
    execFileSync('schtasks', ['/Create', '/F', '/SC', 'HOURLY', '/MO', String(Number(hours)), '/TN', 'MSA E-learning reminders', '/TR', tr], { stdio: 'inherit' });
    say(`Scheduled: checks MSA deadlines every ${hours} hours. Remove with: msa-elearning uninstall-reminder`);
  },

  async 'uninstall-reminder'() {
    if (process.platform !== 'win32') return say('Remove the line from "crontab -e".');
    const { execFileSync } = await import('node:child_process');
    execFileSync('schtasks', ['/Delete', '/F', '/TN', 'MSA E-learning reminders'], { stdio: 'inherit' });
  },

  async discover() {
    const { PATHS } = await import('../src/config.js');
    const { discoverPage } = await import('../src/moodle.js');
    const { Session } = await import('../src/browser.js');
    const s = new Session({ headless: false });
    const r = await interactiveLogin(s);
    say(`${r.status}. Browse MSA E-learning in the window that opened. Every page you open is mapped (structure only, no typed values).\nClose the browser window when you are done.`);
    const page = await s.getPage();
    const dir = path.join(PATHS.discovery, new Date().toISOString().replace(/[:.]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    let n = 0;
    const capture = async () => {
      try {
        await page.waitForLoadState('domcontentloaded');
        const info = await discoverPage(s);
        const slug = new URL(info.url).pathname.replace(/[^a-z0-9]+/gi, '_').slice(0, 60);
        fs.writeFileSync(path.join(dir, `${String(++n).padStart(3, '0')}${slug}.json`), JSON.stringify(info, null, 2));
        say(`  mapped ${new URL(info.url).pathname}`);
      } catch { /* page closed mid-capture */ }
    };
    page.on('framenavigated', (f) => { if (f === page.mainFrame()) setTimeout(capture, 800); });
    await capture();
    await new Promise((res) => page.context().on('close', res));
    say(`Saved ${n} page maps in ${dir}\nShare that folder with your AI assistant to fix or extend selectors (selectors.json).`);
  },

  async 'open-browser'() {
    const { Session } = await import('../src/browser.js');
    const s = new Session({ headless: false });
    const page = await s.goto('/my/');
    say('Browser open. Close it when done.');
    await new Promise((res) => page.context().on('close', res));
  },

  async install(target = 'all') { const { install } = await import('../src/install.js'); say(install(target)); },

  async status() {
    const { secretStatus } = await import('../src/secrets.js');
    const { PATHS, loadSettings } = await import('../src/config.js');
    say(JSON.stringify({ saved: await secretStatus(), settings: loadSettings(), files: PATHS }, null, 2));
  },
};

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
if (cmd !== 'mcp') process.stderr.write(`msa-elearning v${pkg.version} (${ROOT})\n`);
const run = commands[cmd];
if (!run) { say(help); process.exit(1); }
run(...rest).catch((e) => { process.stderr.write(`Error: ${e.message}\n`); process.exit(1); });
