// A tiny web server bound to 127.0.0.1 that only the student uses:
//  - /setup   : the student types their MSA login (and optional IMAP / Telegram
//               secrets). The values go straight into the OS keychain. The AI
//               never sees them, they are not in any tool result or log.
//  - /approve : the student approves or cancels a pending submission. The AI
//               can't click this page, so nothing is handed in without the
//               student's own click.
import http from 'node:http';
import crypto from 'node:crypto';
import { setSecret, getSecret, KEYS, secretStatus } from './secrets.js';
import { loadSettings, saveSettings } from './config.js';
import { log } from './log.js';

let server;
let port;
const token = crypto.randomBytes(24).toString('hex');
const approvals = new Map(); // id -> { preview, status, createdAt, resolve }
const setupWaiters = [];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const page = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>
 body{font:15px/1.5 system-ui,Segoe UI,sans-serif;background:#f4f5f7;color:#1d2330;margin:0}
 main{max-width:640px;margin:40px auto;background:#fff;border-radius:12px;padding:28px 32px;box-shadow:0 2px 12px #0001}
 h1{font-size:22px;margin:0 0 4px} .sub{color:#5b6475;margin:0 0 20px}
 label{display:block;font-weight:600;margin:14px 0 4px} input,select,textarea{width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid #c9ced8;border-radius:8px;font:inherit}
 fieldset{border:1px solid #e1e4ea;border-radius:10px;margin:18px 0;padding:6px 16px 14px} legend{font-weight:700;padding:0 6px}
 .hint{color:#5b6475;font-size:13px;margin-top:3px} .row{display:flex;gap:12px} .row>*{flex:1}
 button{font:inherit;font-weight:600;border:0;border-radius:8px;padding:11px 20px;cursor:pointer;margin-right:10px}
 .go{background:#0b6b3a;color:#fff} .stop{background:#e9ebef;color:#1d2330} .warn{background:#fff6e0;border:1px solid #f0d58a;border-radius:8px;padding:10px 14px}
 table{border-collapse:collapse;width:100%;margin:10px 0} td,th{border-bottom:1px solid #eceef2;padding:7px 6px;text-align:left;vertical-align:top} th{width:34%;color:#5b6475;font-weight:600}
 pre{white-space:pre-wrap;background:#f6f7f9;border-radius:8px;padding:10px;max-height:260px;overflow:auto}
 .ok{color:#0b6b3a;font-weight:700}
</style></head><body><main>${body}</main></body></html>`;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 100_000) { reject(new Error('too large')); req.destroy(); } });
    req.on('end', () => resolve(new URLSearchParams(data)));
    req.on('error', reject);
  });
}

// The random token in the link is what proves the request comes from the page we
// opened (a CSRF attacker can't know it). Returns null when OK, or a reason.
function checkRequest(req, url) {
  const host = (req.headers.host || '').toLowerCase();
  const okHosts = [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
  if (!okHosts.includes(host)) return `unexpected host "${host}"`; // DNS-rebinding guard
  const t = url.searchParams.get('t');
  if (!t) return 'the link has no token';
  if (t !== token) return 'the link belongs to an older setup run (close old tabs and use the new one)';
  return null;
}

async function setupPage(note = '') {
  const s = loadSettings();
  const st = await secretStatus();
  const savedUser = (await getSecret(KEYS.username)) ? 'saved (leave blank to keep)' : '';
  return page('MSA E-learning: private sign-in setup', `
  <h1>MSA E-learning sign-in</h1>
  <p class="sub">This page runs only on your computer. What you type here goes into Windows Credential Manager (your OS keychain). Your AI assistant never sees it.</p>
  ${note}
  <form method="post" action="/setup?t=${token}" autocomplete="off">
    <fieldset><legend>MSA Moodle account</legend>
      <label for="u">Username</label><input id="u" name="username" placeholder="${esc(savedUser || 'e.g. your student ID')}" autocomplete="username">
      <label for="p">Password</label><input id="p" name="password" type="password" placeholder="${st.password ? 'saved (leave blank to keep)' : ''}" autocomplete="current-password">
    </fieldset>
    <fieldset><legend>Verification codes</legend>
      <label for="vm">How should the code from your email be filled in?</label>
      <select id="vm" name="vmode">
        <option value="agent" ${s.verification.mode === 'agent' ? 'selected' : ''}>My AI reads it with its email connector (Gmail / Outlook)</option>
        <option value="imap" ${s.verification.mode === 'imap' ? 'selected' : ''}>This plugin reads it over IMAP (works for unattended reminders too)</option>
      </select>
      <label for="snd">Only accept codes from senders containing</label><input id="snd" name="sender" value="${esc(s.verification.senderContains)}">
      <div class="hint">Codes from any other sender, or older than ${esc(s.verification.maxAgeMinutes)} minutes, are ignored.</div>
      <div class="row"><div><label for="ih">IMAP host</label><input id="ih" name="imaphost" value="${esc(s.verification.imap.host)}"></div>
      <div><label for="ip">Port</label><input id="ip" name="imapport" value="${esc(s.verification.imap.port)}"></div></div>
      <label for="iu">IMAP email address</label><input id="iu" name="imapuser" value="${esc(s.verification.imap.user)}">
      <label for="iw">IMAP app password</label><input id="iw" name="imappass" type="password" placeholder="${st.imapPassword ? 'saved (leave blank to keep)' : 'only for IMAP mode'}">
      <div class="hint">For Gmail, create an App Password (Google Account → Security → App passwords). Don't use your normal Gmail password.</div>
    </fieldset>
    <fieldset><legend>Deadline reminders (optional)</legend>
      <label for="tt">Telegram bot token</label><input id="tt" name="tgtoken" type="password" placeholder="${st.telegramToken ? 'saved (leave blank to keep)' : 'optional'}">
      <label for="tc">Telegram chat ID</label><input id="tc" name="tgchat" value="${esc(s.reminders.telegramChatId)}">
    </fieldset>
    <button class="go" type="submit">Save privately</button>
  </form>`);
}

async function handle(req, res) {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  const send = (code, html) => { res.writeHead(code, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' }); res.end(html); };
  const problem = checkRequest(req, url);
  if (problem) {
    log('warn', `secure page refused: ${problem}`, { method: req.method, path: url.pathname });
    process.stderr.write(`[msa-elearning] refused ${req.method} ${url.pathname}: ${problem}\n`);
    return send(403, page('Link expired', `<h1>Link expired</h1><p>${esc(problem)}.</p><p>Close this tab, run <code>msa-elearning setup</code> again and use the tab it opens.</p>`));
  }

  if (url.pathname === '/setup' && req.method === 'GET') return send(200, await setupPage());
  if (url.pathname === '/setup' && req.method === 'POST') {
    const f = await readBody(req);
    await setSecret(KEYS.username, f.get('username')?.trim());
    await setSecret(KEYS.password, f.get('password'));
    await setSecret(KEYS.imapPassword, f.get('imappass'));
    await setSecret(KEYS.telegramToken, f.get('tgtoken')?.trim());
    saveSettings({
      verification: {
        mode: f.get('vmode') === 'imap' ? 'imap' : 'agent',
        senderContains: f.get('sender')?.trim() || 'msa.edu.eg',
        imap: { host: f.get('imaphost')?.trim() || 'imap.gmail.com', port: Number(f.get('imapport')) || 993, secure: true, user: f.get('imapuser')?.trim() || '' },
      },
      reminders: { telegramChatId: f.get('tgchat')?.trim() || '' },
    });
    log('info', 'credentials updated through secure setup page');
    setupWaiters.splice(0).forEach((r) => r());
    return send(200, page('Saved', '<h1 class="ok">Saved privately ✓</h1><p>You can close this tab and go back to your assistant.</p>'));
  }

  const m = url.pathname.match(/^\/approve\/([a-f0-9]{16})$/);
  if (m) {
    const a = approvals.get(m[1]);
    if (!a) return send(404, page('Not found', '<h1>This request is gone</h1><p>It was already decided or expired.</p>'));
    if (req.method === 'GET') return send(200, approvalPage(m[1], a));
    if (req.method === 'POST' && a.status === 'pending') {
      const f = await readBody(req);
      a.status = f.get('decision') === 'approve' ? 'approved' : 'rejected';
      a.decidedAt = Date.now();
      log('info', `action ${m[1]} ${a.status} by student`);
      const msg = a.status === 'approved'
        ? '<h1 class="ok">Approved ✓</h1><p>Go back to your assistant. It will hand this in now.</p>'
        : '<h1>Cancelled</h1><p>Nothing was submitted.</p>';
      return send(200, page('Decision saved', msg));
    }
    return send(200, approvalPage(m[1], a));
  }
  return send(404, page('Not found', '<h1>Not found</h1>'));
}

function approvalPage(id, a) {
  const p = a.preview;
  const rows = Object.entries(p.details || {}).map(([k, v]) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`).join('');
  const files = (p.files || []).map((f) => `<tr><td>${esc(f.name)}</td><td>${esc(f.sizeHuman)}</td><td><code>${esc(f.sha256.slice(0, 12))}</code></td></tr>`).join('');
  const decided = a.status !== 'pending' ? `<p class="ok">Already ${esc(a.status)}.</p>` : `
    <form method="post" action="/approve/${id}?t=${token}">
      <button class="go" name="decision" value="approve" type="submit">Approve and submit</button>
      <button class="stop" name="decision" value="reject" type="submit">Cancel</button>
    </form>`;
  return page('Approve submission', `
    <h1>${esc(p.title)}</h1><p class="sub">Your assistant wants to do this on MSA E-learning. Check it, then decide.</p>
    ${(p.warnings || []).map((w) => `<p class="warn">⚠ ${esc(w)}</p>`).join('')}
    <table>${rows}</table>
    ${files ? `<h3>Files to upload</h3><table><tr><th>File</th><th>Size</th><th>SHA-256</th></tr>${files}</table>` : ''}
    ${p.text ? `<h3>Text</h3><pre>${esc(p.text)}</pre>` : ''}
    ${decided}`);
}

export async function ensureSecureUi() {
  if (server) return port;
  server = http.createServer((req, res) => handle(req, res).catch((e) => { log('error', 'secure ui error', { e: e.message }); res.writeHead(500); res.end('error'); }));
  await new Promise((resolve) => server.listen(Number(process.env.MSA_UI_PORT || 0), '127.0.0.1', resolve));
  port = server.address().port;
  server.unref();
  return port;
}

async function openInBrowser(url) {
  if (process.env.MSA_NO_OPEN === '1') { process.stderr.write(`[msa-elearning] open ${url}\n`); return; }
  const { default: open } = await import('open');
  await open(url);
}

export async function openSetupPage() {
  await ensureSecureUi();
  const url = `http://127.0.0.1:${port}/setup?t=${token}`;
  await openInBrowser(url);
  return url;
}

export function waitForSetup() { return new Promise((r) => setupWaiters.push(r)); }

export async function requestApproval(preview, execute) {
  await ensureSecureUi();
  const id = crypto.randomBytes(8).toString('hex');
  approvals.set(id, { preview, execute, status: 'pending', createdAt: Date.now() });
  const url = `http://127.0.0.1:${port}/approve/${id}?t=${token}`;
  if (loadSettings().confirmationMode === 'browser') await openInBrowser(url);
  return { id, url };
}

export function getApproval(id) { return approvals.get(id); }

/** Chat mode only: the AI relays the student's "yes". */
export function approveFromChat(id) {
  const a = approvals.get(id);
  if (a && a.status === 'pending') { a.status = 'approved'; a.decidedAt = Date.now(); a.via = 'chat'; }
  return a;
}

export function cancelApproval(id) {
  const a = approvals.get(id);
  if (a && a.status === 'pending') a.status = 'rejected';
  return a;
}

export function pruneApprovals(maxAgeMs = 60 * 60 * 1000) {
  for (const [id, a] of approvals) if (Date.now() - a.createdAt > maxAgeMs) approvals.delete(id);
}

// For tests: approve the way the student's click would.
export function _testUrlFor(id) { return `http://127.0.0.1:${port}/approve/${id}?t=${token}`; }
