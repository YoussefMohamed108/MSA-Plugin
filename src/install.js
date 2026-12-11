// Adds the MCP server and skill to Claude Desktop, Claude Code, Codex and Antigravity.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BIN = path.join(ROOT, 'bin', 'msa-elearning.js');
const SKILL_SRC = path.join(ROOT, 'skills', 'msa-elearning');
const home = os.homedir();
const entry = { command: process.execPath, args: [BIN, 'mcp'] };

function backup(file) { if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak-${Date.now()}`); }
function readJson(file) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; } }
function writeJsonServer(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  backup(file);
  const cfg = readJson(file);
  cfg.mcpServers = { ...(cfg.mcpServers || {}), 'msa-elearning': entry };
  fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
  return file;
}
function copySkill(destRoot) {
  const dest = path.join(destRoot, 'msa-elearning');
  fs.mkdirSync(dest, { recursive: true });
  for (const f of fs.readdirSync(SKILL_SRC)) fs.copyFileSync(path.join(SKILL_SRC, f), path.join(dest, f));
  return dest;
}
const tomlStr = (s) => JSON.stringify(s); // JSON strings are valid TOML basic strings

export const targets = {
  'claude-desktop': () => {
    // Newer Claude Desktop builds on Windows keep their data in
    // %LOCALAPPDATA%\Claude-Data\claude_<id>\ and stop reading %APPDATA%\Claude.
    const files = [];
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
      const dataRoot = path.join(local, 'Claude-Data');
      if (fs.existsSync(dataRoot)) {
        for (const d of fs.readdirSync(dataRoot)) {
          const dir = path.join(dataRoot, d);
          if (fs.statSync(dir).isDirectory() && /^claude/i.test(d)) files.push(path.join(dir, 'claude_desktop_config.json'));
        }
      }
      files.push(path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json'));
    } else if (process.platform === 'darwin') files.push(path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
    else files.push(path.join(home, '.config', 'Claude', 'claude_desktop_config.json'));
    return [
      ...files.map((f) => `MCP server → ${writeJsonServer(f)}`),
      'Quit Claude completely (right-click the tray icon › Quit) before running this, then reopen it. Claude rewrites its config while running.',
      'Skill → in Claude Desktop, open Settings › Capabilities › Skills and upload the skills/msa-elearning folder (zip it first).',
    ];
  },
  'claude-code': () => [
    `Skill → ${copySkill(path.join(home, '.claude', 'skills'))}`,
    `MCP server → run: claude mcp add --scope user msa-elearning -- "${process.execPath}" "${BIN}" mcp`,
    'Or install the whole folder as a plugin: /plugin marketplace add "' + ROOT + '" then /plugin install msa-elearning',
  ],
  codex: () => {
    const file = path.join(home, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    backup(file);
    let toml = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    toml = toml.replace(/\n?\[mcp_servers\.msa-elearning\][\s\S]*?(?=\n\[|$)/, '');
    toml += `\n[mcp_servers.msa-elearning]\ncommand = ${tomlStr(entry.command)}\nargs = [${entry.args.map(tomlStr).join(', ')}]\nstartup_timeout_sec = 30\ntool_timeout_sec = 300\n`;
    fs.writeFileSync(file, toml);
    return [`MCP server → ${file}`, `Skill → ${copySkill(path.join(home, '.agents', 'skills'))}`];
  },
  antigravity: () => [
    `MCP server → ${writeJsonServer(path.join(home, '.gemini', 'config', 'mcp_config.json'))}`,
    `Skill → ${copySkill(path.join(home, '.gemini', 'config', 'skills'))}`,
  ],
};

export function install(which) {
  const names = !which || which === 'all' ? Object.keys(targets) : which.split(',');
  const out = [];
  for (const n of names) {
    if (!targets[n]) { out.push(`Unknown target "${n}". Use: ${Object.keys(targets).join(', ')}, all`); continue; }
    try { out.push(`${n}:`, ...targets[n]().map((l) => `  ${l}`)); } catch (e) { out.push(`${n}: failed (${e.message})`); }
  }
  return out.join('\n');
}
