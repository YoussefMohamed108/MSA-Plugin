# MSA-Plugin: MSA E-learning helper for AI assistants

> Unofficial student project. Not made by or affiliated with October University for Modern Sciences and Arts (MSA).

Lets Claude, Codex or Antigravity use **MSA University's e-learning** (https://e-learning.msa.edu.eg) for you:

- see upcoming deadlines, courses, course contents, assignment details and grades
- download lecture files so the AI can read them
- prepare assignment uploads, forum posts (participation) and quiz/choice "submit" clicks, **which only go through after you click Approve**
- log in by itself, including the code MSA emails you
- remind you about deadlines (Windows notifications, optional Telegram)

It runs on your own computer. It opens MSA in a real browser (Microsoft Edge by default) with your own account.

## Your privacy

- **Your password never goes through the AI.** You type it on a private page served by this plugin at `127.0.0.1`. It is saved in Windows Credential Manager and typed straight into MSA's login form. The AI only ever learns "a login is saved: yes/no".
- **Email codes:** pick one of these on the setup page.
  - *AI reads it* (default): after logging in, the AI uses its email connector (for example the Gmail connector) to search **only** for the newest email from the MSA sender, reads the code and fills it in.
  - *IMAP*: the plugin reads the code from your mailbox itself with an app password, also saved in Credential Manager. Use this if you want reminders to run while you're away.
- **Nothing is submitted without you.** Each submission opens an approval page in your browser showing the course, assignment, due date and each file with its size and fingerprint. Only your click on **Approve** lets it through. If you change a file after approving, it is refused.
- Logs (`%LOCALAPPDATA%\msa-elearning\logs`) hide passwords, codes and session keys.

Check that automated access fits MSA's rules, and use the AI to help with *your* work, not to do graded work for you.

## Install (Windows)

You need [Node.js 20+](https://nodejs.org) and Microsoft Edge (already on Windows) or Chrome.

```powershell
git clone https://github.com/YoussefMohamed108/MSA-Plugin.git
cd MSA-Plugin
npm install
npm link                      # makes the "msa-elearning" command available
msa-elearning setup           # private page: save your MSA login
msa-elearning login           # test it (type the email code here if asked)
msa-elearning deadlines       # should list what's due
```

### Connect your AI app

```powershell
msa-elearning install all     # or: claude-desktop, claude-code, codex, antigravity
```

This adds the MCP server to each app's config (a `.bak` copy of the old config is kept) and copies the skill:

| App | MCP server | Skill |
|---|---|---|
| Claude Desktop | `%LOCALAPPDATA%\Claude-Data\claude_…\claude_desktop_config.json` on newer versions (older: `%APPDATA%\Claude\…`). Quit Claude from the tray first. | upload `skills/msa-elearning` (zipped) in Settings › Capabilities › Skills |
| Claude Code | `claude mcp add --scope user msa-elearning -- node "<path>\bin\msa-elearning.js" mcp`, or install this folder as a plugin: `/plugin marketplace add "<path>"` then `/plugin install msa-elearning` | `~/.claude/skills/msa-elearning` |
| Codex | `~/.codex/config.toml` → `[mcp_servers.msa-elearning]` | `~/.agents/skills/msa-elearning` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `~/.gemini/config/skills/msa-elearning` |

Restart the app afterwards. Then try: *"What do I have due this week on MSA?"*

For the automatic email code, also connect your email in the AI app (for example Claude's Gmail connector).

### Reminders

```powershell
msa-elearning install-reminder 3   # check every 3 hours with Task Scheduler
```

You get a Windows notification at 72 h, 24 h, 6 h and 1 h before each deadline. Add a Telegram bot token and chat ID on the setup page to get them on your phone too. Unattended checks need a saved session or IMAP mode for codes. Otherwise you get a "log in needed" notification.

## Test that your AI fills in the email code by itself

1. Connect the mailbox that receives MSA's codes to your AI app. In Claude Desktop or claude.ai, that's the Gmail connector (Settings › Connectors). If the codes go to your MSA Outlook address, use an Outlook connector, or forward those emails to Gmail.
2. Sign the plugin out, so the next login needs a fresh code: `msa-elearning logout`.
3. Restart the AI app, so it reloads the plugin.
4. In a new chat, ask: *"Log me in to MSA and tell me what's due this week."*
5. What should happen: the AI calls `msa_login`, gets "verification code required", searches your email for the newest MSA message, calls `msa_enter_verification_code`, then lists your deadlines. Most apps ask you to allow each tool the first time. That's normal.

If the AI says it can't find the email, check which address the code was sent from, and set `verification.senderContains` in `settings.json` to match it. To make it fully automatic with no email connector at all, choose IMAP mode on the setup page.

## Settings

`%LOCALAPPDATA%\msa-elearning\settings.json` (created on first save):

- `headless`: `false` to watch the browser work
- `browserChannel`: `msedge` (default), `chrome`, or `chromium`
- `confirmationMode`: `browser` (default, you click Approve) or `chat` (the AI may submit after you say yes in chat; weaker)
- `verification.senderContains`: only codes from senders containing this are used (default `msa.edu.eg`; change it if MSA's codes come from another address)
- `reminders.hoursAhead`, `reminders.thresholdsHours`

## If MSA changes its pages

The CSS selectors are in `src/selectors.default.json`. Override any of them in `%LOCALAPPDATA%\msa-elearning\selectors.json`. To map pages:

```powershell
msa-elearning discover
```

A visible browser opens. Every MSA page you open is saved as a structure map (form fields, buttons, no typed values) in `%LOCALAPPDATA%\msa-elearning\discovery\`. Give that folder to your AI and ask it to update `selectors.json`. The AI can also call `msa_discover_page` itself.

## Tools the AI gets

`msa_status`, `msa_open_private_setup`, `msa_login`, `msa_enter_verification_code`, `msa_list_courses`, `msa_upcoming_deadlines`, `msa_course_contents`, `msa_assignment_details`, `msa_grades`, `msa_download_resource`, `msa_open_page`, `msa_read_page`, `msa_fill`, `msa_click`, `msa_discover_page`, `msa_prepare_assignment_submission`, `msa_prepare_forum_post`, `msa_prepare_final_click`, `msa_reopen_approval`, `msa_execute_approved`, `msa_cancel_pending`.

## Development

```bash
npm test   # unit tests + end-to-end run against a fake Moodle (needs Chrome/Edge)
```

Tested against a local fake of MSA's pages and used on the real MSA site (Moodle 4.5 with email verification codes). If MSA changes its pages, see "If MSA changes its pages" above, and pull requests with selector fixes are welcome.

## License

MIT, see [LICENSE](LICENSE).
