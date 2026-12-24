'use strict';

// Replies that ScaleMax could not end: the computer lost power, or the app was killed or crashed
// while they worked. What each has written and done so far is kept in a small file of its own, next
// to the state file, while it works: as it begins and every few seconds after that. At the next
// start what the file still holds goes into the chats, marked as cut off, so a question never
// stands there without a word about its answer.
//
// Only a reply that is still in the file counts. One that ended (finished, stopped, failed) leaves
// it at once, and a chat whose last message is an answer is left alone.

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const EVERY_MS = 3000;
const MAX_BYTES = 16 * 1024 * 1024;

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * @param {{ file: string, running: () => { taskId: string, message: object }[], every?: number,
 *   setTimer?: Function, io?: object }} options
 *   running: the chat replies that work now, each as the message main would save if it ended here
 */
function createCutReplies({ file, running, every = EVERY_MS, setTimer = setTimeout, io = fs }) {
  const fsp = io.promises;
  let timer = null;
  let writing = null;
  let again = false;
  let empty = false;
  // Counts clear(): a write that was under way then leaves nothing behind.
  let cleared = 0;

  async function write() {
    const list = running().filter((item) => item.taskId && isRecord(item.message));
    if (!list.length) {
      if (!empty) await fsp.unlink(file).catch(() => {});
      empty = true;
      return;
    }
    const before = cleared;
    const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${randomUUID()}.tmp`);
    try {
      // Not waited for until it is on the disk: that takes seconds on a busy one, and what a reply
      // wrote meanwhile would be missing after a kill. After a power cut an older or an empty file
      // may be there; an empty one is nothing (left).
      await fsp.writeFile(temporary, JSON.stringify(list), { mode: 0o600, flag: 'wx' });
      if (cleared !== before) throw Object.assign(new Error('Nothing works any more.'), { code: 'CLEARED' });
      await fsp.rename(temporary, file);
      empty = false;
    } catch (error) {
      await fsp.unlink(temporary).catch(() => {});
      throw error;
    }
  }

  async function writeAll() {
    do {
      again = false;
      try {
        await write();
      } catch (error) {
        if (error?.code !== 'CLEARED') console.warn('[ScaleMax] Running replies could not be kept for a crash:', error?.code || error?.message);
      }
    } while (again);
  }

  function save() {
    if (writing) again = true;
    else writing = writeAll().finally(() => { writing = null; });
    return writing;
  }

  return {
    /** A reply began or ended: written now. */
    save,
    /** A reply went on: written within a few seconds. */
    touch() {
      if (timer) return;
      timer = setTimer(() => { timer = null; void save(); }, every);
      timer?.unref?.();
    },
    /** Quitting, or what was left is in the chats now: nothing works any more. */
    clear() {
      cleared += 1;
      try { io.unlinkSync(file); } catch { /* there was none */ }
      empty = true;
    },
    /** What the last run left, at the start and before anything works: [{ taskId, message }]. */
    left() {
      try {
        if (io.statSync(file).size > MAX_BYTES) return [];
        const list = JSON.parse(io.readFileSync(file, 'utf8'));
        return (Array.isArray(list) ? list : []).filter((item) => isRecord(item) && typeof item.taskId === 'string' && isRecord(item.message) && item.message.role === 'assistant');
      } catch {
        return [];
      }
    },
  };
}

/** Puts what was left into the chats that still wait for an answer. Returns the ids of those chats. */
function addCutReplies(tasks, left) {
  const added = [];
  for (const { taskId, message } of left) {
    const task = (Array.isArray(tasks) ? tasks : []).find((item) => isRecord(item) && item.id === taskId);
    if (!task || !Array.isArray(task.messages) || task.messages.at(-1)?.role !== 'user') continue;
    task.messages.push(message);
    added.push(taskId);
  }
  return added;
}

module.exports = { createCutReplies, addCutReplies, EVERY_MS };
