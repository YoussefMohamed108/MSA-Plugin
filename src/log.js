// Logs go to a file and stderr (stdout belongs to the MCP protocol).
// Anything that looks like a secret is masked before it is written.
import fs from 'node:fs';
import path from 'node:path';
import { PATHS, ensureDirs } from './config.js';

const SECRET_KEYS = /pass(word)?|token|secret|code|sesskey|cookie|logintoken/i;

export function redact(value) {
  if (typeof value === 'string') {
    return value
      .replace(/(sesskey=)[^&\s"]+/gi, '$1***')
      .replace(/(password=)[^&\s"]+/gi, '$1***')
      .replace(/(token=)[^&\s"]+/gi, '$1***');
  }
  if (Array.isArray(value)) return value.map(redact);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEYS.test(k) ? '***' : redact(v);
    return out;
  }
  return value;
}

export function log(level, message, extra) {
  try {
    ensureDirs();
    const line = `${new Date().toISOString()} ${level.toUpperCase()} ${redact(message)}${extra ? ' ' + JSON.stringify(redact(extra)) : ''}\n`;
    fs.appendFileSync(path.join(PATHS.logs, 'msa.log'), line);
    if (process.env.MSA_DEBUG) process.stderr.write(line);
  } catch { /* logging must never break the tool */ }
}
