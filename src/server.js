// MCP server: works with Claude (Desktop/Code), Codex, Antigravity and any MCP client.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { Session, MsaError } from './browser.js';
import * as m from './moodle.js';
import { openSetupPage, getApproval, approveFromChat, cancelApproval, requestApproval, pruneApprovals, ensureSecureUi } from './secure-ui.js';
import { secretStatus } from './secrets.js';
import { loadSettings, PATHS, readState } from './config.js';
import { log } from './log.js';

const VERSION = '0.1.0';

export async function startServer() {
  const session = new Session();
  const server = new McpServer({ name: 'msa-elearning', version: VERSION }, {
    instructions: 'Tools for MSA University\'s e-learning (Moodle) site, using the student\'s own browser session. Rules: never ask for or handle the student\'s password (use msa_open_private_setup); every submission, post or final click is prepared first and needs the student\'s approval; report deadlines in the student\'s local time.',
  });

  const ok = (data) => ({ content: [{ type: 'text', text: typeof data === 'string' ? data : JSON.stringify(data, null, 2) }] });
  const wrap = (fn, { locked = true } = {}) => async (args) => {
    try {
      const out = locked ? await session.run(() => fn(args || {})) : await fn(args || {});
      return ok(out);
    } catch (e) {
      log('error', 'tool failed', { code: e.code, msg: e.message });
      const body = e instanceof MsaError ? { error: e.code, message: e.message, ...e.extra } : { error: 'unexpected', message: e.message?.split('\n')[0] };
      return { ...ok(body), isError: true };
    }
  };
  const tool = (name, description, inputSchema, fn, opts) => server.registerTool(name, { description, inputSchema }, wrap(fn, opts));

  // ----- setup & login -----
  tool('msa_status', 'Check setup: whether a login is saved (yes/no only), whether the browser session is logged in, and non-secret settings.', {}, async () => ({
    saved: await secretStatus(),
    session: await session.state().catch((e) => `unknown (${e.message})`),
    site: loadSettings().baseUrl,
    verification_mode: loadSettings().verification.mode,
    confirmation_mode: loadSettings().confirmationMode,
    data_folder: PATHS.appDir,
    last_reminder_check: readState(PATHS.deadlinesCache, {}).checked_at || null,
  }), { locked: false });

  tool('msa_open_private_setup', 'Open a private page on the student\'s computer where THEY type their MSA username/password (and optional IMAP / Telegram settings). Values go to the OS keychain; you never see them. Use this whenever a login is missing or wrong. Never ask for passwords in chat.', {}, async () => {
    await openSetupPage();
    return { opened: true, message: 'A private setup page opened in the student\'s web browser. Ask them to fill it in and click "Save privately", then tell you when done. Then call msa_login.' };
  }, { locked: false });

  tool('msa_login', 'Log in to MSA E-learning with the saved credentials. May return verification_code_required with an email filter: then read the code using your email connector and call msa_enter_verification_code.', {}, () => session.login(), { locked: false });

  tool('msa_enter_verification_code', 'Type the verification code that MSA emailed to the student into the login page. Only use a code from the newest matching MSA email received after the login started.', {
    code: z.string().describe('The code from the email, e.g. "483920"'),
  }, ({ code }) => session.enterVerificationCode(code), { locked: false });

  tool('msa_logout', 'Sign out of MSA in the plugin\'s browser (clears its cookies). Use when the student asks to log out or wants to test the full login with the email code.', {}, () => session.logout(), { locked: false });

  // ----- reading -----
  tool('msa_list_courses', 'List the student\'s courses.', {
    which: z.enum(['current', 'inprogress', 'future', 'past', 'all']).optional().describe('Default current = in progress plus any course with upcoming deadlines'),
  }, ({ which }) => m.listCourses(session, which || 'current'));

  tool('msa_upcoming_deadlines', 'Upcoming deadlines (assignments, labs, portfolio items, quizzes…) sorted by soonest, with hours_left and local due time. needs_action=false means Moodle no longer lists it as to-do (usually already submitted); check msa_assignment_details if unsure.', {
    days: z.number().int().min(1).max(90).optional().describe('Look ahead, default 14'),
    include_overdue: z.boolean().optional().describe('Include items overdue in the last 14 days, default true'),
    course_id: z.number().int().optional(),
    include_done: z.boolean().optional().describe('Also list deadlines that need no action (e.g. already submitted). Default true'),
  }, ({ days, include_overdue, course_id, include_done }) => m.upcomingDeadlines(session, { days: days ?? 14, includeOverdue: include_overdue ?? true, courseId: course_id, includeDone: include_done ?? true }));

  tool('msa_course_contents', 'Sections and activities (with links and cmids) of one course.', {
    course_id: z.number().int(),
  }, ({ course_id }) => m.courseContents(session, course_id));

  tool('msa_assignment_details', 'Instructions, dates, attached files and submission status of an assignment.', {
    assignment: z.string().describe('Assignment URL or cmid'),
  }, ({ assignment }) => m.assignmentDetails(session, assignment));

  tool('msa_grades', 'The student\'s grade overview across courses.', {}, () => m.grades(session));

  tool('msa_download_resource', 'Download a course file (lecture slides, assignment brief…) from MSA into the student\'s Downloads\\MSA folder so you can read it.', {
    url: z.string(), dest_dir: z.string().optional(),
  }, ({ url, dest_dir }) => m.downloadResource(session, url, dest_dir));

  // ----- generic navigation -----
  tool('msa_open_page', 'Open any page on the MSA e-learning site in the student\'s session (other sites are refused).', {
    url: z.string(),
  }, async ({ url }) => { await session.requireLogin(); await session.goto(url); return m.readPage(session); });

  tool('msa_read_page', 'Read the current page: its text plus interactive elements tagged with refs (e1, e2…). Elements marked final:true hand something in and need msa_prepare_final_click.', {
    max_chars: z.number().int().optional(),
  }, ({ max_chars }) => m.readPage(session, { maxChars: max_chars }));

  tool('msa_fill', 'Fill a field, pick an option, or tick a box by ref (for quiz answers, choices, feedback forms…). Password and file fields are refused.', {
    ref: z.string(), value: z.union([z.string(), z.boolean(), z.number()]),
  }, ({ ref, value }) => m.fillField(session, ref, value));

  tool('msa_click', 'Click a link or non-final button by ref. Buttons that submit, post, send or finish are refused; use msa_prepare_final_click for those.', {
    ref: z.string(),
  }, ({ ref }) => m.clickElement(session, ref));

  tool('msa_discover_page', 'Describe the current page\'s structure (forms, field names, buttons, regions) to fix broken selectors. No values are included.', {}, () => m.discoverPage(session));

  // ----- actions that need approval -----
  tool('msa_prepare_assignment_submission', 'Prepare an assignment submission (files and/or online text). Nothing is uploaded yet: it returns a preview and asks the student to approve.', {
    assignment: z.string().describe('Assignment URL or cmid'),
    files: z.array(z.string()).optional().describe('Absolute paths of files on the student\'s computer'),
    online_text: z.string().optional(),
    submit_for_grading: z.boolean().optional().describe('Also press "Submit assignment" (final). Default false = saved as draft.'),
  }, ({ assignment, files, online_text, submit_for_grading }) => m.prepareAssignmentSubmission(session, { assignment, files: files || [], onlineText: online_text, submitForGrading: Boolean(submit_for_grading) }));

  tool('msa_prepare_forum_post', 'Prepare a forum post or reply (e.g. participation posts). Returns a preview for the student to approve.', {
    forum: z.string().optional().describe('Forum URL or cmid, to start a new discussion'),
    discussion: z.string().optional().describe('Discussion URL, to reply to its first post'),
    reply_to_post_id: z.number().int().optional(),
    subject: z.string().optional(),
    message: z.string(),
    files: z.array(z.string()).optional(),
  }, (a) => m.prepareForumPost(session, { forum: a.forum, discussion: a.discussion, replyToPostId: a.reply_to_post_id, subject: a.subject, message: a.message, files: a.files || [] }));

  tool('msa_prepare_final_click', 'Prepare clicking a final button (e.g. "Submit all and finish" in a quiz, "Save my choice"). Shows the student the current answers to approve.', {
    ref: z.string(), summary: z.string().describe('Plain words: what this click does'),
  }, ({ ref, summary }) => m.prepareFinalClick(session, ref, summary));

  tool('msa_reopen_approval', 'Open the approval page again for a pending action.', {
    pending_id: z.string(),
  }, async ({ pending_id }) => {
    const a = getApproval(pending_id);
    if (!a) throw new MsaError('not_found', 'No such pending action.');
    if (a.status !== 'pending') return { status: a.status };
    const again = await requestApproval(a.preview, a.execute);
    cancelApproval(pending_id);
    return { status: 'reopened', pending_id: again.id, message: 'Use this new pending_id.' };
  }, { locked: false });

  tool('msa_execute_approved', 'Carry out a prepared action after the student approved it. In browser mode it only runs if the student clicked Approve on the local page.', {
    pending_id: z.string(),
    student_said_yes: z.boolean().optional().describe('Chat mode only: true when the student explicitly said yes in chat'),
  }, async ({ pending_id, student_said_yes }) => {
    pruneApprovals();
    const a = getApproval(pending_id);
    if (!a) throw new MsaError('not_found', 'No such pending action (it may have expired). Prepare it again.');
    if (loadSettings().confirmationMode === 'chat' && a.status === 'pending' && student_said_yes === true) approveFromChat(pending_id);
    if (a.status === 'pending') return { status: 'waiting_for_student', message: 'The student has not approved yet on the approval page. Ask them to click Approve (or Cancel).' };
    if (a.status === 'rejected') return { status: 'cancelled', message: 'The student cancelled. Nothing was submitted.' };
    if (a.status === 'done') return { status: 'already_done', result: a.result };
    if (a.status === 'running') return { status: 'running' };
    a.status = 'running';
    try {
      a.result = await session.run(() => a.execute());
      a.status = 'done';
      return { status: 'done', result: a.result };
    } catch (e) { a.status = 'failed'; throw e; }
  }, { locked: false });

  tool('msa_cancel_pending', 'Cancel a prepared action.', { pending_id: z.string() }, async ({ pending_id }) => ({ status: cancelApproval(pending_id)?.status || 'not_found' }), { locked: false });

  await ensureSecureUi();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log('info', `MCP server started v${VERSION}`);
  const shutdown = async () => { await session.close(); process.exit(0); };
  process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
  process.stdin.on('close', shutdown);
}
