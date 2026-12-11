// Secrets live in the OS keychain (Windows Credential Manager, macOS Keychain,
// Linux Secret Service). They are only read inside this process to type into
// the login form or IMAP client, and are never returned to the AI or logged.
const SERVICE = 'msa-elearning';
export const KEYS = {
  username: 'moodle-username',
  password: 'moodle-password',
  imapPassword: 'imap-password',
  telegramToken: 'telegram-bot-token',
  sessionCookies: 'moodle-session-cookies',
};

let backend;
const memory = new Map();

async function getBackend() {
  if (backend) return backend;
  if (process.env.MSA_TEST_IN_MEMORY_SECRETS === '1') {
    backend = {
      get: (k) => memory.get(k) ?? null,
      set: (k, v) => { memory.set(k, v); },
      del: (k) => memory.delete(k),
    };
    return backend;
  }
  const { Entry } = await import('@napi-rs/keyring');
  backend = {
    get: (k) => new Entry(SERVICE, k).getPassword(),
    set: (k, v) => new Entry(SERVICE, k).setPassword(v),
    del: (k) => new Entry(SERVICE, k).deletePassword(),
  };
  return backend;
}

export async function getSecret(key) {
  const b = await getBackend();
  try { return b.get(key) || null; } catch { return null; }
}

export async function setSecret(key, value) {
  const b = await getBackend();
  if (value === undefined || value === null || value === '') return;
  b.set(key, String(value));
}

export async function deleteSecret(key) {
  const b = await getBackend();
  try { return b.del(key); } catch { return false; }
}

/** What is stored, as yes/no only. Safe to show to the AI. */
export async function secretStatus() {
  const out = {};
  for (const [name, key] of Object.entries(KEYS)) out[name] = Boolean(await getSecret(key));
  return out;
}
