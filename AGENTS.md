# AGENTS.md: MSA E-learning helper

This repo is a local MCP server + skill that lets AI agents use MSA University's Moodle (https://e-learning.msa.edu.eg) through Playwright, with the student's own session.

## Using it (any agent)
Follow `skills/msa-elearning/SKILL.md`. In short:
- Never ask for or handle the student's password: `msa_open_private_setup` opens a local page that saves it to the OS keychain.
- Login codes: after `msa_login` returns `verification_code_required`, read the code with your email connector using only the returned `email_filter`, then `msa_enter_verification_code`.
- Every hand-in is `msa_prepare_*` → the student clicks Approve on a local page → `msa_execute_approved`.
- Help the student do their own work; don't submit work you wrote as theirs or answer graded quizzes.

## Working on the code
- Node 20+, ESM, no build step. `npm install`, then `npm test` (unit + end-to-end against `test/mock-moodle.js`; needs Chrome or Edge).
- `src/browser.js` session, login and verification; `src/moodle.js` reading and actions; `src/secure-ui.js` local setup/approval pages; `src/server.js` MCP tools; `src/reminders.js` scheduled check; `bin/msa-elearning.js` CLI.
- CSS selectors live in `src/selectors.default.json`. Students override them in `%LOCALAPPDATA%\msa-elearning\selectors.json`. Prefer adding a selector over hard-coding one.
- Never log or return secrets. `src/log.js` redacts, but don't rely on it: don't pass secrets to it.
- Anything that changes data on MSA must go through `finalizePrepare` (approval). Keep `finalActionText` in sync if you add new final buttons.
- stdout is the MCP channel: log to the file or stderr only.
