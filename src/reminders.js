// Unattended deadline check. Run on a schedule (Windows Task Scheduler / cron).
import { PATHS, loadSettings, readState, writeState } from './config.js';
import { upcomingDeadlines } from './moodle.js';
import { getSecret, KEYS } from './secrets.js';
import { log } from './log.js';

async function toast(title, message) {
  try {
    const { default: notifier } = await import('node-notifier');
    await new Promise((r) => notifier.notify({ title, message, appID: 'MSA E-learning', wait: false }, () => r()));
  } catch (e) { log('warn', 'toast failed', { e: e.message }); }
}

async function telegram(text) {
  const token = await getSecret(KEYS.telegramToken);
  const chat = loadSettings().reminders.telegramChatId;
  if (!token || !chat) return false;
  const r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }),
  });
  return r.ok;
}

/** Returns the reminders that fired. */
export async function runReminders(session) {
  const s = loadSettings();
  const login = await session.login();
  if (login.status !== 'logged_in') {
    const msg = login.status === 'verification_code_required'
      ? 'MSA needs a verification code. Open your AI assistant and say "log me in to MSA", or switch reminders to IMAP mode.'
      : `Could not log in to MSA E-learning (${login.status}).`;
    if (s.reminders.windowsToast) await toast('MSA E-learning: action needed', msg);
    await telegram(`⚠️ ${msg}`).catch(() => {});
    return { ok: false, login };
  }
  const items = await session.run(() => upcomingDeadlines(session, { days: Math.ceil(s.reminders.hoursAhead / 24), includeOverdue: false, includeDone: false }));
  writeState(PATHS.deadlinesCache, { checked_at: new Date().toISOString(), items });
  const state = readState(PATHS.reminderState, {});
  const fired = [];
  const thresholds = [...s.reminders.thresholdsHours].sort((a, b) => a - b);
  for (const it of items) {
    if (it.hours_left < 0 || it.hours_left > s.reminders.hoursAhead) continue;
    const bucket = thresholds.find((t) => it.hours_left <= t);
    if (bucket === undefined) continue;
    const key = `${it.event_id}`;
    if (state[key] !== undefined && state[key] <= bucket) continue; // already reminded at this level
    state[key] = bucket;
    fired.push(it);
  }
  // forget events that are no longer upcoming
  const live = new Set(items.map((i) => String(i.event_id)));
  for (const k of Object.keys(state)) if (!live.has(k)) delete state[k];
  writeState(PATHS.reminderState, state);

  if (fired.length) {
    const lines = fired.map((i) => `• ${i.activity} (${i.course}) due ${i.due_local}, ${i.hours_left < 24 ? `${Math.round(i.hours_left)} h left` : `${Math.round(i.hours_left / 24)} days left`}`);
    if (s.reminders.windowsToast) await toast(`MSA: ${fired.length} deadline${fired.length > 1 ? 's' : ''} coming up`, lines.slice(0, 4).join('\n'));
    await telegram(`📚 MSA deadlines\n${lines.join('\n')}\n\n${fired.map((i) => i.url).filter(Boolean).join('\n')}`).catch(() => {});
  }
  log('info', `reminder run: ${items.length} upcoming, ${fired.length} notified`);
  return { ok: true, upcoming: items.length, notified: fired };
}
