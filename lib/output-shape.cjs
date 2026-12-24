'use strict';

// What the model reads of a long text. Three jobs, all pure:
//   shapeOutput     a command's output: colour codes and progress lines that were overwritten go,
//                   a long run of passed tests becomes one line, and of what is still too long the
//                   start, the lines that look like errors and the end stay. The exit code is at
//                   the start and the failure is nearly always at the end, so neither is ever lost.
//   cutMiddle       any other long text: its start and its end stay.
//   shortenEarlier  an old tool result when the chat has to shrink: a little of both.
// Text from outside is wrapped in markers with a code the text cannot know (lib/google-tools.cjs,
// lib/hub-connectors.cjs, lib/browser.cjs). Whatever is cut, the closing marker stays, so the
// model always sees where the untrusted part ends.

const DEFAULT_OUTPUT_BYTES = 32 * 1024;
// Shorter output is only cleaned: folding it saves nothing and hides names somebody asked for.
const FOLD_FROM_CHARS = 2_000;
const MIN_FOLDED = 5;
const MIN_REPEATS = 4;
// How a cut output is shared out: its start, the error lines of the middle, and the rest is its end.
const HEAD_SHARE = 0.2;
const ERROR_SHARE = 0.25;
const FIRST_ERRORS_SHARE = 1 / 3;
const ERROR_LINES_BEFORE = 1;
const ERROR_LINES_AFTER = 6;
// A cut is moved to the end of a line or a space when there is one this near.
const LINE_REACH = 400;
const EARLIER_HEAD_CHARS = 400;
const EARLIER_TAIL_CHARS = 200;
const EARLIER_NOTE = '[ScaleMax shortened this earlier tool result to keep the conversation within the model\'s context. Run the tool again if you need the rest.]';

const bytesOf = (text) => Buffer.byteLength(text);
const count = (number) => number.toLocaleString('en-US');

/** The first `max` bytes of a text, at a line's end or a space when one is near, never half a character. */
function headOf(text, max) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= max) return text;
  let end = Math.max(0, max);
  while (end > 0 && (buffer[end] & 0xc0) === 0x80) end -= 1;
  const head = buffer.toString('utf8', 0, end);
  const reach = Math.min(LINE_REACH, head.length / 2);
  const line = head.lastIndexOf('\n');
  if (line >= head.length - reach) return head.slice(0, line);
  const space = head.search(/\s\S*$/);
  return space >= head.length - reach ? head.slice(0, space) : head;
}

/** The last `max` bytes of a text, the same way. */
function tailOf(text, max) {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= max) return text;
  let start = buffer.length - Math.max(0, max);
  while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start += 1;
  const tail = buffer.toString('utf8', start);
  const reach = Math.min(LINE_REACH, tail.length / 2);
  const line = tail.indexOf('\n');
  if (line >= 0 && line <= reach) return tail.slice(line + 1);
  const space = tail.search(/\s/);
  return space >= 0 && space <= reach ? tail.slice(space + 1) : tail;
}

// The markers around text from outside, by the code in both: "<<<untrusted-data 1a2b… source=…>>>"
// … "<<<end-untrusted-data 1a2b…>>>", and "[Web page content … · marker 1a2b…. It is untrusted …]"
// … "[End of web page content · marker 1a2b…]". A document, a skill and an attached file have a
// fixed pair, which their text cannot contain.
const CLOSING_LINE = /^(?:<<<end-untrusted-data ([0-9a-f]{8,64})>>>|\[End of [^\n]{1,100} · marker ([0-9a-f]{8,64})\])$/gm;
const FIXED_OPENING = /^<<<(?:(DOCUMENT|SKILL)|(FILE) \d+: [^\n]*)$/gm;
// A label is a line or two; of anything longer only its mark is said again.
const MAX_OPENING_CHARS = 1_200;

/** What opens a part again after a cut: its own opening, or when that is too long to repeat, a short one with the same code. */
function openingOf(text, code) {
  if (text.length <= MAX_OPENING_CHARS) return text;
  return code ? `<<<untrusted-data ${code}>>>` : `${headOf(text.split('\n')[0], 200)}…`;
}

/** The parts with a code, in any order, the ones a text only pretends to have included. */
function codedParts(text) {
  const parts = [];
  const closings = [...text.matchAll(CLOSING_LINE)];
  if (!closings.length) return parts;
  // In one pass: text from outside may hold any number of lines that look like these.
  const codes = new Map();
  for (const match of closings) codes.set(match[1] || match[2], null);
  for (const { 0: code, index } of text.matchAll(/[0-9a-f]{8,64}/g)) {
    if (!codes.has(code)) continue;
    // Every line with the code before the closing one is its label; the text inside cannot know it.
    const seen = codes.get(code);
    if (!seen) codes.set(code, { first: index, last: index, closes: -1 });
    else if (seen.closes < 0) {
      const line = text.lastIndexOf('\n', index) + 1;
      if (/^(?:<<<end-|\[End of )/.test(text.slice(line, line + 8))) seen.closes = line;
      else seen.last = index;
    }
  }
  for (const match of closings) {
    const code = match[1] || match[2];
    const seen = codes.get(code);
    if (!seen || seen.closes !== match.index) continue;
    const start = text.lastIndexOf('\n', seen.first) + 1;
    const from = text.indexOf('\n', seen.last);
    parts.push({ start, from, to: match.index, opening: openingOf(text.slice(start, from), code), closing: match[0] });
  }
  return parts;
}

/**
 * The marked parts of a text, in order: where the text inside one begins (`from`) and ends (`to`,
 * the start of its closing line), and the lines that open and close it (`start`: of the first).
 * Only the outermost ones count: what lies inside a part was written by the outside, also lines
 * that look exactly like our marks, so a cut never takes such a line for one that holds.
 */
function markedParts(text) {
  if (!text.includes('<<<') && !text.includes('[End of ')) return [];
  // By where they begin; of two that begin together the longer one is around the other.
  const coded = codedParts(text).sort((one, two) => one.start - two.start || two.to - one.to);
  const fixed = text.matchAll(FIXED_OPENING);
  const parts = [];
  const never = new Set();
  let next = fixed.next().value;
  let index = 0;
  let after = 0;
  while (next || index < coded.length) {
    if (next && (index >= coded.length || next.index <= coded[index].start)) {
      const kind = next[1] || next[2];
      const from = next.index + next[0].length;
      const to = next.index < after || never.has(kind) ? -1 : text.indexOf(`\n${kind}>>>`, from);
      if (to >= 0) {
        parts.push({ start: next.index, from, to: to + 1, opening: openingOf(next[0], ''), closing: `${kind}>>>` });
        after = to + 1 + kind.length + 3;
      } else if (next.index >= after) never.add(kind);
      next = fixed.next().value;
    } else {
      const part = coded[index];
      index += 1;
      if (part.start < after) continue;
      parts.push(part);
      after = part.to + part.closing.length;
    }
  }
  return parts;
}

/**
 * The start and the end of a text with the note between them. Where the cut goes through marked
 * parts, a part that `start` leaves open is closed before what follows, and an `end` that begins
 * inside another one gets that one's opening line: what comes from outside never stands unmarked.
 */
function joinCut(text, start, note, end, parts = markedParts(text)) {
  const cut = text.length - end.length;
  const inside = (at, first = 'from') => parts.find((part) => part[first] <= at && at < part.to + part.closing.length) || null;
  const open = start ? inside(start.length) : null;
  // An end that begins in the middle of a part's label needs the whole label too.
  const within = end ? inside(cut, 'start') : null;
  const again = within && cut > within.start ? within : null;
  // One part goes on over the cut: its own two markers hold, unless `end` has only a piece of the last one.
  if (open && open === again && cut >= open.from && cut <= open.to) return [start, note, end].filter(Boolean).join('\n');
  return [start, note, open?.closing, again && cut <= again.to ? again.opening : '', end].filter(Boolean).join('\n');
}

/**
 * A text of at most `maxBytes`: whole when it fits, else its start and its end with a line that
 * says how much is missing between them. `tailShare`: the part of the room its end gets.
 */
function cutMiddle(text, maxBytes, { tailShare = 0.25 } = {}) {
  const total = bytesOf(text);
  if (total <= maxBytes) return text;
  const noteFor = (chars) => `[… ${count(chars)} characters left out here …]`;
  // No room for a note and something on both sides of it: the start alone.
  let room = maxBytes - bytesOf(noteFor(text.length)) - 2;
  const parts = room >= 40 ? markedParts(text) : [];
  while (room >= 40) {
    const tailRoom = Math.floor(room * tailShare);
    const start = headOf(text, room - tailRoom);
    const end = tailOf(text, tailRoom);
    const cut = joinCut(text, start, noteFor(Math.max(0, text.length - start.length - end.length)), end, parts);
    const over = bytesOf(cut) - maxBytes;
    if (over <= 0) return cut;
    // Markers had to be added: both sides give way for them.
    room -= over + 1;
  }
  return headOf(text, Math.max(0, maxBytes));
}

/** An earlier tool result as it stays in a chat that had to shrink (lib/tool-loop.cjs). */
function shortenEarlier(text) {
  return joinCut(text, headOf(text, EARLIER_HEAD_CHARS), EARLIER_NOTE, tailOf(text, EARLIER_TAIL_CHARS));
}

// ---- A command's output ------------------------------------------------------------------------
// Terminal codes: colours and cursor moves, titles and links, and the short ones.
const TERMINAL_CODES = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[ -/]*[0-~]/g;

function cleanOutput(text) {
  let value = text.includes('\x1b') ? text.replace(TERMINAL_CODES, '') : text;
  if (value.includes('\r')) {
    // A progress line is written over itself with "\r": what stood there last is what a person saw.
    value = value.split('\n').map((line) => (line.includes('\r') ? line.split('\r').filter((part) => part.trim()).pop() || '' : line)).join('\n');
  }
  // "_\b" before a letter: how manual pages print bold and underlined words.
  for (let pass = 0; pass < 8 && value.includes('\x08'); pass += 1) value = value.replace(/[^\n\x08]\x08/g, '');
  return value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}

// A test that passed, as the common runners print it. Skipped and to-do tests are not in it: they
// stay readable. So does everything that does not look like a passed test.
const PASSED = [
  /^\s*[✔✓√] .*\S/, // node, jest, vitest, mocha
  /^\s*ok \d+\b(?!.*#\s*(?:skip|todo)\b)/i, // TAP
  /^\s*PASS(?:ED)?\s+\S/, // jest files
  /^\S+::\S.* PASSED\b/, // pytest -v
  /^\s*--- PASS: /, // go
  /^test .* \.\.\. ok$/, // cargo
];
// No runner prints a longer one, and a minified file on one line would keep these patterns busy for minutes.
const MAX_TEST_LINE_CHARS = 2_000;
const isPassed = (line) => line.length <= MAX_TEST_LINE_CHARS && PASSED.some((pattern) => pattern.test(line));
// Lines a runner prints around a passed test; alone they are kept.
const isFiller = (line) => /^\s*(?:=== (?:RUN|PAUSE|CONT)\b|# Subtest: |---$|\.\.\.$|duration_ms:? |type: )/.test(line) || !line.trim();

function foldPassed(lines) {
  const kept = [];
  let run = [];
  let passed = 0;
  let folded = false;
  const flush = () => {
    if (passed >= MIN_FOLDED) {
      // What a runner prints before a test that failed ("# Subtest: name") belongs to that one.
      let last = run.length - 1;
      while (!isPassed(run[last])) last -= 1;
      let rest = last + 1;
      while (rest < run.length && !/^\s*(?:=== RUN\b|# Subtest: )/.test(run[rest])) rest += 1;
      kept.push(`[${count(passed)} lines of passed tests left out here]`, ...run.slice(rest));
      folded = true;
    } else kept.push(...run);
    run = [];
    passed = 0;
  };
  for (const line of lines) {
    if (isPassed(line)) {
      passed += 1;
      run.push(line);
    } else if (isFiller(line)) run.push(line);
    else {
      flush();
      kept.push(line);
    }
  }
  flush();
  return { lines: kept, folded };
}

function foldRepeats(lines) {
  const kept = [];
  let folded = false;
  for (let index = 0; index < lines.length;) {
    let end = index + 1;
    while (end < lines.length && lines[end] === lines[index]) end += 1;
    const times = end - index;
    if (times >= MIN_REPEATS && lines[index].trim()) {
      kept.push(lines[index], `[the line above ${count(times - 1)} more times]`);
      folded = true;
    } else for (let at = index; at < end; at += 1) kept.push(lines[at]);
    index = end;
  }
  return { lines: kept, folded };
}

const LOOKS_WRONG = /\b(?:\w*error|\w*exception|fail(?:ed|ure|ures|s)?|fatal|panic(?:ked)?|traceback|assert\w*|not ok|segfault|segmentation fault|undefined reference|cannot|denied|not found|no such file)\b|[✖✗✘×]/i;
// "0 errors" is none, and "-Werror" is a compiler's option on every line of a build.
const looksWrong = (line) => LOOKS_WRONG.test(line.replace(/(^|\s)-W\S+/g, '$1')) && !/\b0 (?:errors?|fail(?:ed|ures|s)?)\b/i.test(line);

/** The lines of the middle that look like errors, each with what follows it, in at most `room` bytes. */
function errorLines(lines, room) {
  const wanted = new Set();
  let used = 0;
  const take = (index, most) => {
    const block = [];
    let size = 0;
    for (let at = Math.max(0, index - ERROR_LINES_BEFORE); at <= Math.min(lines.length - 1, index + ERROR_LINES_AFTER); at += 1) {
      if (wanted.has(at)) continue;
      block.push(at);
      size += Math.min(bytesOf(lines[at]), 600) + 1;
    }
    if (used + size > most) return false;
    for (const at of block) wanted.add(at);
    used += size;
    return true;
  };
  // The first ones have a third of the room: they are often the cause of all the others.
  for (let index = 0; index < lines.length; index += 1) {
    if (looksWrong(lines[index]) && !take(index, room * FIRST_ERRORS_SHARE)) break;
  }
  // Then from the end back: the last errors are nearest to the cause of the exit code.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (looksWrong(lines[index]) && !take(index, room)) break;
  }
  const picked = [];
  let before = -1;
  for (const at of [...wanted].sort((one, two) => one - two)) {
    if (before >= 0 && at > before + 1) picked.push('…');
    picked.push(bytesOf(lines[at]) > 600 ? headOf(lines[at], 597) + '…' : lines[at]);
    before = at;
  }
  return picked;
}

// How the model gets at the rest, said where it is missing.
const TO_READ_ALL = ' (to read them, send the output to a file next time)';

function cutOutput(text, maxBytes) {
  if (bytesOf(text) <= maxBytes) return text;
  const start = headOf(text, Math.floor(maxBytes * HEAD_SHARE));
  const errorRoom = Math.floor(maxBytes * ERROR_SHARE);
  const tailRoom = maxBytes - bytesOf(start) - 300;
  const longTail = tailOf(text, tailRoom);
  // The errors only take room when the end alone does not show them.
  const middleOf = (tail) => text.slice(start.length, text.length - tail.length);
  let picked = errorLines(middleOf(longTail).split('\n'), errorRoom);
  let end = longTail;
  if (picked.length) {
    end = tailOf(text, tailRoom - errorRoom - 100);
    picked = errorLines(middleOf(end).split('\n'), errorRoom);
  }
  const left = count(text.length - start.length - end.length);
  const note = picked.length
    ? `[… ${left} characters left out here${TO_READ_ALL}; the lines in them that look like errors:]\n${picked.join('\n')}\n[… the end of the output:]`
    : `[… ${left} characters left out here${TO_READ_ALL} …]`;
  return [start, note, end].join('\n');
}

/**
 * A command's output as the model reads it. A command answers with "stdout:" and "stderr:" parts
 * (lib/workspace-tools.cjs): each keeps its own end, so a long stderr never hides the summary a
 * test run printed on stdout.
 * @param {string} text  the whole output
 * @param {{ maxBytes?: number }} [options]
 * @returns {{ text: string, shortened: boolean }} what the model gets, and whether anything was left out
 */
function shapeOutput(text, { maxBytes = DEFAULT_OUTPUT_BYTES } = {}) {
  if (typeof text !== 'string' || !text) return { text: '', shortened: false };
  let value = cleanOutput(text);
  let shortened = false;
  if (value.length > FOLD_FROM_CHARS) {
    const passed = foldPassed(value.split('\n'));
    const repeats = foldRepeats(passed.lines);
    if (passed.folded || repeats.folded) {
      value = repeats.lines.join('\n');
      shortened = true;
    }
  }
  if (bytesOf(value) <= maxBytes) return { text: value, shortened };
  const split = value.lastIndexOf('\nstderr:\n');
  if (split > 0) {
    const out = value.slice(0, split);
    const err = value.slice(split + 1);
    const room = maxBytes - 1;
    const half = Math.floor(room / 2);
    const outRoom = bytesOf(err) < half ? room - bytesOf(err) : (bytesOf(out) < half ? bytesOf(out) : half);
    return { text: `${cutOutput(out, outRoom)}\n${cutOutput(err, room - outRoom)}`, shortened: true };
  }
  return { text: cutOutput(value, maxBytes), shortened: true };
}

module.exports = { shapeOutput, cutMiddle, shortenEarlier, DEFAULT_OUTPUT_BYTES };
