// Paths, settings and selector overrides. Nothing secret lives here:
// passwords and tokens are kept in the OS keychain (see secrets.js).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));

export const APP_DIR = process.env.MSA_APP_DIR
  || (process.platform === 'win32'
    ? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'msa-elearning')
    : path.join(os.homedir(), '.msa-elearning'));

export const PATHS = {
  appDir: APP_DIR,
  settings: path.join(APP_DIR, 'settings.json'),
  selectors: path.join(APP_DIR, 'selectors.json'),
  profile: path.join(APP_DIR, 'browser-profile'),
  logs: path.join(APP_DIR, 'logs'),
  discovery: path.join(APP_DIR, 'discovery'),
  reminderState: path.join(APP_DIR, 'reminder-state.json'),
  deadlinesCache: path.join(APP_DIR, 'deadlines.json'),
};

export const DEFAULT_SETTINGS = {
  baseUrl: 'https://e-learning.msa.edu.eg',
  // Edge ships with Windows, so no browser download is needed. Use "chrome" or
  // "chromium" (after `npx playwright install chromium`) if you prefer.
  browserChannel: process.platform === 'win32' ? 'msedge' : 'chrome',
  headless: true,
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'Africa/Cairo',
  // "browser": the student approves every submission on a local page the AI can't click.
  // "chat": the AI may submit after the student says yes in the chat (weaker).
  confirmationMode: 'browser',
  verification: {
    // "agent": the AI reads the code with its own email connector (Gmail/Outlook MCP)
    //          and passes it to msa_enter_verification_code.
    // "imap":  this server reads the code itself over IMAP (needed for unattended reminders).
    mode: 'agent',
    senderContains: 'msa.edu.eg',
    subjectContains: '',
    codePattern: '\\b(\\d{4,8})\\b',
    maxAgeMinutes: 10,
    imap: { host: 'imap.gmail.com', port: 993, secure: true, user: '' },
  },
  reminders: {
    hoursAhead: 72,
    thresholdsHours: [72, 24, 6, 1],
    windowsToast: true,
    telegramChatId: '',
  },
};

function deepMerge(base, extra) {
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return extra ?? base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = base && typeof base[k] === 'object' && !Array.isArray(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

export function ensureDirs() {
  for (const p of [PATHS.appDir, PATHS.logs, PATHS.discovery]) fs.mkdirSync(p, { recursive: true });
}

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

export function loadSettings() {
  ensureDirs();
  const s = deepMerge(DEFAULT_SETTINGS, readJson(PATHS.settings) || {});
  if (process.env.MSA_BASE_URL) s.baseUrl = process.env.MSA_BASE_URL;
  if (process.env.MSA_HEADLESS) s.headless = process.env.MSA_HEADLESS !== 'false';
  if (process.env.MSA_BROWSER_CHANNEL) s.browserChannel = process.env.MSA_BROWSER_CHANNEL;
  s.baseUrl = s.baseUrl.replace(/\/+$/, '');
  return s;
}

export function saveSettings(patch) {
  ensureDirs();
  const current = deepMerge(DEFAULT_SETTINGS, readJson(PATHS.settings) || {});
  const next = deepMerge(current, patch);
  fs.writeFileSync(PATHS.settings, JSON.stringify(next, null, 2));
  return next;
}

export function loadSelectors() {
  const defaults = readJson(path.join(here, 'selectors.default.json'));
  const overrides = readJson(PATHS.selectors) || {};
  return deepMerge(defaults, overrides);
}

export function readState(file, fallback) { return readJson(file) ?? fallback; }
export function writeState(file, value) { ensureDirs(); fs.writeFileSync(file, JSON.stringify(value, null, 2)); }
