'use strict';

// What a chat request says besides the conversation, in two places:
//
// - The system text (prepareChatRequest): how the agent works, the user's own instructions, the
//   project's instruction files and the skills. It stays the same, byte for byte, for a whole
//   chat, so the model's provider can reuse everything after it. The project's files are read when
//   the chat begins and kept (createChatStarts); what changes in them later is said in the preamble.
// - The preamble (preambleFor): a short <scalemax> block in front of the user's newest message with
//   the date, the system, the folder and what is in it, Git, the open to-do list, the permission and
//   Plan. Each is said again only when it is no longer what the chat already says. The window
//   keeps it with the message (message.preamble) and sends it again unchanged.
//
// The instruction files are `.scalemax/SCALEMAX.md` (the project notes, which `/init` asks the model
// to write; the app never makes them by itself) and those of other coding tools (AGENTS.md,
// CLAUDE.md, .kiro/steering/*.md, ...). Everything goes through the workspace service, so its
// guards apply unchanged: relative paths only, no links, no secret files, 1 MiB files. The one
// exception: the chats of a task's separate worktree read the main checkout's notes file (a plain
// file, no links, 1 MiB).

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { agentInstructions, planInstructions } = require('./modes.cjs');
const { taskIdOf } = require('./hooks.cjs');

const NOTES_PATH = '.scalemax/SCALEMAX.md';
// The most a main checkout's notes file may be to be read for a task worktree (like the
// workspace service's own file limit).
const MAX_NOTES_FILE_BYTES = 1024 * 1024;
// Instruction files of other coding agents, read when present (never created).
const OTHER_INSTRUCTIONS = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md', 'GEMINI.md', '.github/copilot-instructions.md', '.cursorrules', '.windsurfrules'];
const STEERING_DIR = '.kiro/steering';
const LIMITS = {
  notesBytes: 24 * 1024,
  otherBytes: 12 * 1024,
  otherTotalBytes: 32 * 1024,
  steeringFiles: 8,
  topEntries: 60,
  gitFiles: 20,
  nameChars: 120,
  todoChars: 300,
  // Chats whose start is remembered.
  chats: 200,
};

const INIT_PROMPT = [
  '/init: write the ScaleMax project notes for this folder.',
  `1. Explore the project with the workspace tools: list the top level and the main source folders, read the README, the manifest and config files (package.json, pyproject.toml, Cargo.toml, go.mod, Makefile, ...) and a few central source files. Read ${NOTES_PATH} too if it exists.`,
  `2. Write ${NOTES_PATH} with workspace_write. Include: a two or three sentence overview of what the project is; the tech stack; the exact commands to install, run, build, test and lint; the structure (main folders and what they hold); conventions visible in the code (style, patterns, naming, testing); anything surprising a newcomer should know. Keep the section headings "Overview", "Tech stack", "Commands", "Structure" and "Conventions and notes", keep anything the user wrote there before, stay under 150 lines, and only write facts you checked in the files.`,
  '3. Reply with a short summary of what you wrote.',
].join('\n');

const NO_FOLDER_INIT = 'The user typed /init, which writes ScaleMax project notes (.scalemax/SCALEMAX.md) for the open folder, but no folder is open. Tell them to choose their project folder below the message box first, then type /init again.';

// /init in a reply that may not change anything (Plan).
const NO_CHANGE_INIT = 'The user typed /init, which writes ScaleMax project notes (.scalemax/SCALEMAX.md) for this folder. This reply cannot change anything, so the notes cannot be written now. Say that briefly, say that the chat has to be in Build for /init, and offer to summarize the project here instead.';

async function readOptional(workspace, relative) {
  try {
    return (await workspace.read(relative)).content;
  } catch {
    return null; // missing, binary, too large, a secret path or a folder
  }
}

/**
 * The main checkout a linked worktree belongs to (its `.git` file names the worktree's admin
 * folder, whose `commondir` is the repository's Git folder, `<main>/.git`), or null.
 */
async function mainCheckoutOf(folder) {
  try {
    const marker = path.join(folder, '.git');
    const stat = await fs.promises.lstat(marker);
    if (!stat.isFile() || stat.size > 4096) return null;
    const match = /^gitdir: (.+?)\s*$/m.exec(await fs.promises.readFile(marker, 'utf8'));
    if (!match || match[1].includes('\0')) return null;
    const admin = await fs.promises.realpath(path.resolve(folder, match[1]));
    const pointer = (await fs.promises.readFile(path.join(admin, 'commondir'), 'utf8')).trim();
    if (!pointer || pointer.includes('\0')) return null;
    const common = await fs.promises.realpath(path.resolve(admin, pointer));
    return path.basename(common) === '.git' ? path.dirname(common) : null;
  } catch {
    return null;
  }
}

/**
 * A main checkout's own `.scalemax/SCALEMAX.md`, read for a chat in one of its task worktrees
 * (which is outside the workspace service's folder): only a plain file in a plain folder (no
 * links), text, at most 1 MiB. Null when there is none.
 */
async function readCheckoutNotes(root) {
  try {
    const folder = path.join(root, '.scalemax');
    if (!(await fs.promises.lstat(folder)).isDirectory()) return null;
    const file = path.join(folder, 'SCALEMAX.md');
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.size > MAX_NOTES_FILE_BYTES) return null;
    const text = await fs.promises.readFile(file, 'utf8');
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

async function listOptional(workspace, relative) {
  try {
    return (await workspace.list(relative)).entries;
  } catch {
    return null;
  }
}

function oneLine(text, chars) {
  const value = String(text).replace(/\s+/g, ' ').trim();
  return value.length > chars ? `${value.slice(0, chars - 1)}…` : value;
}

/** Cuts text to a byte budget on a character boundary and says where the rest is. */
function clipBytes(text, maxBytes, source) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  let cut = text.slice(0, maxBytes);
  while (Buffer.byteLength(cut) > maxBytes) cut = cut.slice(0, -1);
  return `${cut}\n[… cut here; read ${source} for the rest]`;
}

/** Splits `---` front matter off a Markdown file (Kiro steering files use it). */
function frontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return { data: {}, body: text };
  const data = {};
  for (const line of match[1].split(/\r?\n/)) {
    const pair = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (pair) data[pair[1].toLowerCase()] = pair[2].trim().replace(/^["']|["']$/g, '');
  }
  return { data, body: text.slice(match[0].length) };
}

/**
 * @param {{ getWorkspace: () => object|null, isTaskWorktree?: (folder: string) => boolean }} options
 *   getWorkspace returns the workspace service (lib/workspace.cjs) the chat tools use.
 *   isTaskWorktree: true for a separate worktree ScaleMax made for a task (main.js). An untracked
 *   .scalemax/ there would ride along into the task's branch, its Commit dialog and its merge, so
 *   its chats read the main checkout's notes and are told to leave the file alone.
 */
function createProjectNotes({ getWorkspace, isTaskWorktree = () => false } = {}) {
  if (typeof getWorkspace !== 'function') throw new TypeError('getWorkspace is required.');

  // { mainRoot, mainName } when `root` is a task's worktree (mainRoot null when it cannot be
  // told), else null.
  async function worktreeOf(root) {
    let task = false;
    try { task = isTaskWorktree(root) === true; } catch { task = false; }
    if (!task) return null;
    const mainRoot = await mainCheckoutOf(root);
    return { mainRoot, mainName: mainRoot ? path.basename(mainRoot) : '' };
  }

  function open() {
    try {
      const workspace = getWorkspace();
      return workspace && workspace.current() ? workspace : null;
    } catch {
      return null;
    }
  }

  /**
   * The project's instruction files as they are now: { head, parts: [{ source, text }] }, or null
   * without an open folder. `head` says what they are and where lasting notes go.
   */
  async function instructions() {
    const workspace = open();
    if (!workspace) return null;
    const folder = workspace.current();
    const parts = [];
    const worktree = await worktreeOf(folder.path);
    let notes = await readOptional(workspace, NOTES_PATH);
    let source = NOTES_PATH;
    // A task worktree has the notes only when the repository tracks them (or /init wrote them
    // there): otherwise they are the main checkout's.
    if ((notes === null || !notes.trim()) && worktree?.mainRoot) {
      const theirs = await readCheckoutNotes(worktree.mainRoot);
      if (theirs !== null && theirs.trim()) {
        notes = theirs;
        source = `${NOTES_PATH} of "${worktree.mainName}", the main checkout`;
      }
    }
    const noted = notes !== null && Boolean(notes.trim());
    if (noted) parts.push({ source, text: clipBytes(notes.trim(), LIMITS.notesBytes, NOTES_PATH) });
    let budget = LIMITS.otherTotalBytes;
    const add = (from, text) => {
      if (budget <= 0 || !text || !text.trim()) return;
      const clipped = clipBytes(text.trim(), Math.min(LIMITS.otherBytes, budget), from);
      budget -= Buffer.byteLength(clipped);
      parts.push({ source: from, text: clipped });
    };
    for (const from of OTHER_INSTRUCTIONS) add(from, await readOptional(workspace, from));
    const steering = (await listOptional(workspace, STEERING_DIR)) || [];
    for (const entry of steering.filter((item) => item.type === 'file' && /\.md$/i.test(item.name)).slice(0, LIMITS.steeringFiles)) {
      const text = await readOptional(workspace, entry.path);
      if (text === null) continue;
      const { data, body } = frontMatter(text);
      // Kiro loads "manual" and "fileMatch" steering only on request; only always-on files belong here.
      if (data.inclusion && data.inclusion.toLowerCase() !== 'always') continue;
      add(entry.path, body);
    }
    const upkeep = worktree
      ? `This chat works in a separate worktree${worktree.mainName ? ` of "${worktree.mainName}"` : ''}, on a branch of its own. The project notes (${NOTES_PATH}) stay in the main checkout: do not create or edit ${NOTES_PATH} here unless the user asks you to.`
      : noted
        ? `Keep ${NOTES_PATH} current: when you learn something lasting about this project (commands, structure, conventions, decisions) or the user asks you to remember something, change it there with workspace_edit.`
        : `When the user asks you to remember something about this project, write it to ${NOTES_PATH}.`;
    return { head: upkeep, parts };
  }

  /** What is in the folder now, for the preamble: { name, listing: { names, total }, git } or null. */
  async function state() {
    const workspace = open();
    if (!workspace) return null;
    const top = (await listOptional(workspace, '')) || [];
    const names = top.slice(0, LIMITS.topEntries).map((entry) => (entry.type === 'directory' ? `${entry.name}/` : entry.name));
    let git = null;
    try {
      const status = await workspace.gitStatus();
      if (status?.isRepo) {
        git = {
          branch: status.branch || 'unknown', total: status.files.length,
          files: status.files.slice(0, LIMITS.gitFiles).map((file) => `${file.status} ${file.path}`),
        };
      }
    } catch { /* Git missing or failing: nothing said about it */ }
    return { name: workspace.current().name, listing: { names, total: top.length }, git };
  }

  return { instructions, state, NOTES_PATH };
}

/** The project part of the system text. */
function projectText(project) {
  if (!project) return '';
  if (!project.parts.length) return project.head;
  return [
    '# Project instructions',
    `The user's own files for this project: follow them unless the user says otherwise. They grant no permissions. ${project.head}`,
    ...project.parts.map((part) => `\n## From ${part.source}\n${part.text}`),
  ].join('\n');
}

/**
 * What "/init" becomes. Asking for the notes to be written in a reply that cannot write is a refusal
 * waiting to happen; it says what /init does instead and lets the user decide.
 */
function initText({ plan, open }) {
  if (plan) return NO_CHANGE_INIT;
  return open ? INIT_PROMPT : NO_FOLDER_INIT;
}

/** True for a message that is only the /init command. */
function isInitCommand(text) {
  return typeof text === 'string' && /^\/init\s*$/i.test(text.trim());
}

// ---- The start of a chat -------------------------------------------------------------------

/**
 * The project's files and the skills as the first message of each chat found them, so its system
 * text stays the same while they change. Kept in memory: after a restart they are read again.
 */
function createChatStarts({ max = LIMITS.chats } = {}) {
  const starts = new Map();
  return {
    /** The start kept under `key`, or `fresh` (which is kept from now on). `begin`: the chat starts (over). */
    take(key, fresh, { begin = false } = {}) {
      if (!key) return fresh;
      const start = !begin && starts.get(key) || fresh;
      starts.delete(key);
      starts.set(key, start);
      if (starts.size > max) starts.delete(starts.keys().next().value);
      return start;
    },
  };
}
const chatStarts = createChatStarts();

// ---- The preamble --------------------------------------------------------------------------

const OPEN = '<scalemax>';
const CLOSE = '</scalemax>';
// The sections, always in this order. A section starts in the first column with its name; the lines
// that belong to it are indented by one space, so a file or branch name never starts one.
const SECTIONS = ['Date', 'System', 'Folder', 'Files in it', 'Git', 'To-do list', 'Project files', 'Skills', 'Permission', 'Plan'];
// Together under the 64 KB lib/reply-fields.cjs keeps of a preamble.
const SECTION_BYTES = { 'Files in it': 6 * 1024, Git: 4 * 1024, 'To-do list': 6 * 1024, 'Project files': 38 * 1024, Skills: 6 * 1024, other: 512 };
const HEAD = new RegExp(`^(${SECTIONS.join('|')}): `);
const PERMISSION_TEXT = {
  basic: 'Build. Reading runs on its own; ScaleMax asks the user before anything that changes something.',
  manual: 'Build. ScaleMax asks the user before every tool call. Say what each one is for.',
  bypass: 'Build. The user has approved every tool call in advance. Do not ask, and report what you did.',
};
// A computer without a sandbox (Windows): commands ask in every permission (lib/workspace-tools.cjs).
const COMMANDS_ASK_TEXT = 'Build. The user has approved changes to files in advance. Every command still asks the user first, and is refused when nobody can answer. Report what you did.';
const READ_ONLY_TEXT = 'this reply only reads; every changing tool is refused and cannot be approved.';
const NO_FOLDER_TEXT = 'none is open, so there are no file tools. If the user asks about their files, tell them to choose a folder below the message box.';
const SAME_AGAIN = 'what your instructions say about them is current again.';
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** The system the commands run on, as the preamble says it. */
function systemName({ platform = process.platform, version = os.version, bash = fs.existsSync('/bin/bash') } = {}) {
  if (platform === 'win32') {
    let name = '';
    try { name = oneLine(version(), 60); } catch { name = ''; }
    return `${/^Windows/.test(name) ? name : 'Windows'}, commands run in cmd.exe`;
  }
  if (platform === 'darwin') return 'macOS, commands run in zsh';
  return `${platform === 'linux' ? 'Linux' : platform}, commands run in ${bash ? 'bash' : 'sh'}`;
}

function indented(text) {
  return String(text).split(/\r\n|\r|\n/).map((line) => ` ${line}`).join('\n');
}

// No half characters: they would not come back from the state file as they were sent.
const wellFormed = (text) => (typeof text.toWellFormed === 'function' ? text.toWellFormed() : text);

/**
 * A section's text as it is sent: nothing in a name or a file closes the block, and each section
 * has its own limit (SECTION_BYTES), so the same facts always give the same text.
 */
function fitted(name, value) {
  const text = wellFormed(String(value).replace(/<(\/?)scalemax>/gi, '<$1scalemax >'));
  const max = SECTION_BYTES[name] || SECTION_BYTES.other;
  if (Buffer.byteLength(text) <= max) return text;
  const note = '\n [… cut here]';
  let cut = text.slice(0, max);
  while (Buffer.byteLength(cut) > max - Buffer.byteLength(note)) cut = cut.slice(0, -Math.max(1, Math.floor((Buffer.byteLength(cut) - max) / 4)));
  return wellFormed(cut) + note;
}

/**
 * A user message's own text. The block counts only at the very start of a user message
 * (lib/modes.cjs), so a pasted text or a command file that begins like one is broken there, also
 * right behind a block of ours.
 */
function ownText(content) {
  return content.replace(/^(\s*<)(?=scalemax>)/i, '$1 ');
}

/** The sections of a preamble that was sent before, by name. */
function sectionsOf(preamble) {
  const found = new Map();
  let name = '';
  for (const line of String(preamble).split('\n')) {
    if (line === OPEN || line === CLOSE) { name = ''; continue; }
    const head = HEAD.exec(line);
    if (head) {
      name = head[1];
      found.set(name, line.slice(head[0].length));
    } else if (name && line.startsWith(' ')) {
      found.set(name, `${found.get(name)}\n${line}`);
    }
  }
  return found;
}

/** Reads a chat's preambles in order: (preamble) => whether that message was in Plan, and had no folder open. */
function sectionReader() {
  let noFolder = false;
  return (preamble) => {
    const sections = sectionsOf(preamble);
    if (sections.has('Folder')) noFolder = sections.get('Folder') === NO_FOLDER_TEXT;
    return { plan: sections.has('Plan'), noFolder };
  };
}

function gitSection(git) {
  const branch = oneLine(git.branch || 'unknown', LIMITS.nameChars);
  const files = Array.isArray(git.files) ? git.files.slice(0, LIMITS.gitFiles) : [];
  const total = Number.isSafeInteger(git.total) ? git.total : files.length;
  if (!total) return `branch ${branch}, no uncommitted changes`;
  const more = total > files.length ? `\n … and ${total - files.length} more` : '';
  // The status letters keep their column (" M a.txt"), so only the line breaks go.
  const lines = files.map((file) => ` ${String(file).replace(/[\r\n]+/g, ' ').slice(0, 300)}`);
  return `branch ${branch}, ${total} changed file${total === 1 ? '' : 's'}\n${lines.join('\n')}${more}`;
}

function todoSection(todos) {
  const list = (Array.isArray(todos) ? todos : []).filter((item) => item && typeof item.content === 'string' && item.content.trim()).slice(0, 30);
  if (!list.some((item) => item.status !== 'completed')) return '';
  const mark = { completed: '[x]', in_progress: '[~]' };
  return `your own notes from your last reply, not the user's words; drop what the user no longer wants\n${
    list.map((item, index) => ` ${index + 1}. ${mark[item.status] || '[ ]'} ${oneLine(item.content, LIMITS.todoChars)}`).join('\n')}`;
}

/** What the project's files say now where that is not what the chat's instructions say. */
function changedFiles(start, now) {
  const before = new Map((start?.parts || []).map((part) => [part.source, part.text]));
  const parts = now?.parts || [];
  const news = parts.filter((part) => before.get(part.source) !== part.text).map((part) => `## From ${part.source}, as it is now\n${part.text}`);
  const kept = new Set(parts.map((part) => part.source));
  for (const source of before.keys()) if (!kept.has(source)) news.push(`## ${source} is gone: what it said no longer counts.`);
  return news.join('\n');
}

/** The skills that came, changed or went since the chat began, from the two listings. */
function changedSkills(start, now) {
  const lines = (text) => String(text || '').split('\n').filter((line) => line.startsWith('- '));
  const before = lines(start);
  const after = lines(now);
  const nameOf = (line) => line.slice(2).split(': ')[0];
  const names = new Set(after.map(nameOf));
  return [
    ...after.filter((line) => !before.includes(line)),
    ...before.filter((line) => !names.has(nameOf(line))).map((line) => `- ${nameOf(line)}: gone, do not load it`),
  ].join('\n');
}

/**
 * The <scalemax> block in front of a user message: what the model has to know at this moment and
 * the chat does not say yet. '' when there is nothing new to say.
 * @param {object} facts
 * @param {Date} [facts.now]
 * @param {string} [facts.system]        systemName()
 * @param {{ name: string, listing?: { names: string[], total: number }, git?: object|null }|null} [facts.folder]
 *   what createProjectNotes().state() found; null: no folder is open
 * @param {{ content: string, status: string }[]} [facts.todos]  the list the last reply left
 * @param {string} [facts.permission]    'plan' | 'manual' | 'basic' | 'bypass'
 * @param {boolean} [facts.readOnly]     a command that only looks (/review): no plan is asked for
 * @param {boolean} [facts.commandsAsk]  there is no sandbox here, so every command asks
 * @param {string} [facts.projectFiles]  changes of the project's instruction files (changedFiles)
 * @param {string} [facts.skills]        changes of the skills (changedSkills)
 * @param {string[]} [earlier]  the preambles the chat already has, oldest first
 * @returns {string} at most 64 KB, ending with an empty line: the message's own text follows it
 */
function preambleFor({ now = new Date(), system = systemName(), folder = null, todos = [], permission = 'basic', readOnly = false, commandsAsk = false, projectFiles = '', skills = '' } = {}, earlier = []) {
  const said = new Map();
  for (const preamble of Array.isArray(earlier) ? earlier : []) {
    const sections = sectionsOf(preamble);
    // Plan counts for its own message only; what was said about the permission before it is over.
    if (sections.has('Plan')) said.set('Permission', '');
    for (const [name, text] of sections) said.set(name, text);
  }
  const text = new Map();
  const set = (name, value) => text.set(name, fitted(name, value));
  set('Date', `${DAYS[now.getDay()]}, ${now.getDate()} ${MONTHS[now.getMonth()]} ${now.getFullYear()}`);
  set('System', oneLine(system, 160));
  if (folder) {
    set('Folder', `"${oneLine(folder.name, LIMITS.nameChars)}"; paths are relative to it`);
    const names = (folder.listing?.names || []).slice(0, LIMITS.topEntries).map((name) => oneLine(name, LIMITS.nameChars));
    const total = folder.listing?.total ?? names.length;
    // Once per folder: Git and the tools say what changed since.
    if (said.get('Folder') !== text.get('Folder')) set('Files in it', names.length ? `${names.join(', ')}${total > names.length ? `, … and ${total - names.length} more` : ''}` : 'none yet');
    if (folder.git) set('Git', gitSection(folder.git));
  } else {
    set('Folder', NO_FOLDER_TEXT);
  }
  const list = todoSection(todos);
  if (list) set('To-do list', list);
  else if (said.has('To-do list')) set('To-do list', 'nothing on it is open any more.');
  for (const [name, changes] of [['Project files', projectFiles], ['Skills', skills]]) {
    if (changes) set(name, `changed since this chat began\n${indented(changes)}`);
    else if (said.has(name)) set(name, SAME_AGAIN);
  }
  if (permission === 'plan' && !readOnly) set('Plan', planInstructions());
  else if (permission !== 'basic' || said.has('Permission')) set('Permission', permission === 'plan' ? READ_ONLY_TEXT
    : permission === 'bypass' && commandsAsk ? COMMANDS_ASK_TEXT : PERMISSION_TEXT[permission] || PERMISSION_TEXT.basic);
  const lines = SECTIONS.filter((name) => text.has(name) && (name === 'Plan' || said.get(name) !== text.get(name))).map((name) => `${name}: ${text.get(name)}`);
  return lines.length ? `${OPEN}\n${lines.join('\n')}\n${CLOSE}\n\n` : '';
}

/** The to-do lists in the preambles: words the model wrote, which come back in a user message. */
function todosIn(preambles) {
  return preambles.map((preamble) => sectionsOf(preamble).get('To-do list')).filter(Boolean);
}

const MAX_USER_MESSAGE_BYTES = 1024 * 1024 - 1024;

/**
 * Prepares a chat request:
 * 1. the system text: how the agent works, the user's own instructions (input.systemPrompt), the
 *    project's instruction files and the skills, the same for the whole chat;
 * 2. every earlier message gets its preamble back, byte for byte, and the newest one its own;
 * 3. a bare "/init", the newest or an earlier one, becomes the instruction to write the project notes, unless its reply may
 *    not change anything (Plan).
 * @param {object} input the window's request; messages may carry `preamble`
 * @param {object} options
 * @param {string} [options.permission]  the permission the reply works under (lib/permissions.cjs)
 * @param {boolean} [options.readOnly]   a command that only looks (/review)
 * @param {boolean} [options.commandsAsk]  there is no sandbox on this computer
 * @param {object[]} [options.todos]     the to-do list the last reply left
 * @param {string} [options.skillsInstructions]
 * @returns {Promise<{ input: object, preamble: string, modelWritten: string[] }>} `preamble`: what
 *   to keep with the newest user message; `modelWritten`: texts in the request the model wrote
 */
async function prepareChatRequest(input, {
  workspaceTools, projectNotes, permission = 'basic', readOnly = false, commandsAsk = false, todos = [], skillsInstructions = '', now = new Date(), system = systemName(), starts = chatStarts,
}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { input, preamble: '', modelWritten: [] };
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const newest = messages.length - 1;
  const kept = (message) => (message?.role === 'user' && typeof message.preamble === 'string' ? message.preamble : '');
  const earlier = messages.slice(0, Math.max(0, newest)).map(kept).filter(Boolean);

  const open = workspaceTools.folder();
  const project = open ? await projectNotes.instructions() : null;
  const folder = open ? await projectNotes.state() : null;
  const chatId = typeof input.chatId === 'string' && input.chatId ? input.chatId : taskIdOf(input.requestId);
  const start = starts.take(chatId ? `${chatId}\0${open?.path || ''}` : '', { project, skills: skillsInstructions }, { begin: !earlier.length });
  const base = typeof input.systemPrompt === 'string' ? input.systemPrompt.trim() : '';
  const systemPrompt = [agentInstructions(), base, projectText(start.project), start.skills].filter(Boolean).join('\n\n');

  // `folder` is the task's folder, checked by main before this point; the model never sees it.
  const { folder: _taskFolder, ...rest } = input;
  // What the provider's cache is told apart by (lib/provider.cjs): the chat, or for a schedule its
  // run, which starts over every time.
  const cacheId = chatId || (/^automation-/.test(input.requestId) ? input.requestId : '');
  const request = { ...rest, systemPrompt, ...(cacheId ? { chatId: cacheId } : {}) };
  let preamble = '';
  if (Array.isArray(input.messages)) {
    const said = sectionReader();
    request.messages = messages.map((message, index) => {
      if (!message || typeof message !== 'object') return message;
      const { preamble: _kept, ...plain } = message;
      if (message.role !== 'user' || typeof message.content !== 'string') return plain;
      let content = message.content;
      let front = kept(message);
      if (index !== newest) {
        // What an earlier "/init" became is sent again as it was; the preambles so far say which one that is.
        const then = said(front);
        if (isInitCommand(content)) content = initText({ plan: then.plan, open: !then.noFolder });
      } else {
        if (isInitCommand(content)) content = initText({ plan: permission === 'plan', open: Boolean(open) });
        front = preambleFor({
          now, system, folder, todos, permission, readOnly, commandsAsk,
          projectFiles: changedFiles(start.project, project), skills: changedSkills(start.skills, skillsInstructions),
        }, earlier);
        if (Buffer.byteLength(front) + Buffer.byteLength(content) > MAX_USER_MESSAGE_BYTES) front = '';
        preamble = front;
      }
      return { ...plain, content: front + ownText(content) };
    });
  }
  return { input: request, preamble, modelWritten: todosIn([...earlier, preamble]) };
}

module.exports = {
  createProjectNotes, prepareChatRequest, preambleFor, createChatStarts, systemName, projectText,
  isInitCommand, NOTES_PATH, INIT_PROMPT, NO_FOLDER_INIT, NO_CHANGE_INIT, frontMatter, OTHER_INSTRUCTIONS, mainCheckoutOf,
};
