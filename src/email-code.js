// Reads the MSA verification code over IMAP, only when the student chose IMAP mode.
// It looks only at recent messages from the configured sender and returns the code,
// never the mail itself.
import { log } from './log.js';
import { getSecret, KEYS } from './secrets.js';

export function extractCode(text, pattern = '\\b(\\d{4,8})\\b') {
  if (!text) return null;
  // Prefer a number that sits near the word "code".
  const near = text.match(new RegExp(`code[^\\d]{0,60}${pattern.replace(/^\\b|\\b$/g, '')}`, 'i'));
  if (near) return near[1];
  const m = text.match(new RegExp(pattern));
  return m ? m[1] : null;
}

/**
 * Poll the inbox until a matching code arrives or timeout.
 * @param {object} settings  loadSettings().verification
 * @param {number} sinceMs   only consider mail received after this time (minus 60 s clock slack)
 */
export async function waitForCodeViaImap(settings, sinceMs, timeoutMs = 120_000) {
  const { ImapFlow } = await import('imapflow');
  const { simpleParser } = await import('mailparser');
  const pass = await getSecret(KEYS.imapPassword);
  if (!settings.imap.user || !pass) throw new Error('IMAP mode is on but the IMAP address or app password is missing. Run the private setup again.');

  const client = new ImapFlow({
    host: settings.imap.host, port: settings.imap.port, secure: settings.imap.secure !== false,
    auth: { user: settings.imap.user, pass }, logger: false,
  });
  await client.connect();
  const deadline = Date.now() + timeoutMs;
  const since = new Date(Math.max(sinceMs - 60_000, Date.now() - settings.maxAgeMinutes * 60_000));
  try {
    while (Date.now() < deadline) {
      const lock = await client.getMailboxLock('INBOX');
      try {
        const uids = await client.search({ since: new Date(since.toDateString()), from: settings.senderContains }, { uid: true });
        const recent = (uids || []).slice(-10).reverse();
        for (const uid of recent) {
          const msg = await client.fetchOne(String(uid), { source: true, internalDate: true, envelope: true }, { uid: true });
          if (!msg || new Date(msg.internalDate) < since) continue;
          const from = (msg.envelope?.from || []).map((a) => a.address || '').join(',');
          if (!from.toLowerCase().includes(settings.senderContains.toLowerCase())) continue;
          const subject = msg.envelope?.subject || '';
          if (settings.subjectContains && !subject.toLowerCase().includes(settings.subjectContains.toLowerCase())) continue;
          const parsed = await simpleParser(msg.source);
          const code = extractCode(`${subject}\n${parsed.text || ''}`, settings.codePattern);
          if (code) { log('info', 'verification code found over IMAP'); return code; }
        }
      } finally { lock.release(); }
      await new Promise((r) => setTimeout(r, 5000));
    }
    return null;
  } finally {
    await client.logout().catch(() => {});
  }
}
