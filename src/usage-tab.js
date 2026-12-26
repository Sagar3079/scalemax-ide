/**
 * Usage, the last tab of the side panel (#usage-tab): how full the context of the chat on screen is
 * and where it is summarised, what its tokens cost at the model maker's own price, and the newest
 * reply in figures. usageSections turns the figures (src/meter-ui.js) into rows of words; the rest
 * writes them into the page, only while the tab shows and only what changed.
 */
import { formatUsd } from './domain.mjs';
import { isMediaMessage } from './media-job.mjs';
import { belowCent, contextNote, modelTitle, onFigures, priceText, secondsText, speedText, tokenText } from './meter-ui.js';

const $ = (selector) => document.querySelector(selector);

/** Whether the tab is on screen: the side panel is open and shows it (src/side-panel-ui.js). */
export function usageShown() {
  const root = $('#usage-tab');
  return Boolean(root && !root.hidden && !$('#side-panel')?.hidden);
}

function element(tag, className = '', text = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const inFull = (value) => value.toLocaleString('en-US');

function contextSection(figures, name) {
  const { context, step, model } = figures;
  const size = context.limit ?? context.window;
  const share = context.tokens !== null && size ? Math.min(100, (context.tokens / size) * 100) : null;
  return {
    key: 'context', head: 'Context',
    aside: context.tokens === null ? null : { figure: tokenText(context.tokens), words: size ? ` of ${tokenText(size)}` : '', hint: `${inFull(context.tokens)}${size ? ` of ${inFull(size)}` : ''} tokens` },
    bar: share,
    notes: [
      { text: contextNote(figures, name) },
      ...(step ? [{ text: `${name(model)} costs more per token above ${tokenText(step)}.`, warn: context.tokens !== null && context.tokens > step }] : []),
    ],
  };
}

// Why the chat has no price. (Where a part of it has none, the row "Without a known price" says it.)
function gapNote({ ledger, price }) {
  if (price) return price.partial && !ledger.unpricedTokens && !ledger.unreported ? 'A part of this chat has no known price.' : '';
  if (!ledger.unpriced) return '';
  if (ledger.older === ledger.unpriced) return 'These replies are from an earlier version, which did not keep the official price.';
  return `The official price of ${ledger.models.length > 1 ? 'these models' : 'this model'} is not known.`;
}

// The cells of a row and the figures in full, for their hints. A chat of less than a cent shows its
// amounts to 1/10,000 of a dollar, all of them, so the rows say something and still line up.
function amounts(tokens, nano, price, thinking = 0) {
  const parts = [[tokens ? tokenText(tokens) : '', tokens ? `${inFull(tokens)} tokens${thinking ? `, ${inFull(thinking)} of them thinking` : ''}` : '']];
  if (price) parts.push([nano ? priceText(nano, { fine: belowCent(price.nano) }) : '', nano ? formatUsd(nano).exact : '']);
  return { cells: parts.map(([cell]) => cell), hints: parts.map(([, hint]) => hint) };
}

function priceSection(figures, name) {
  const { ledger, price, ownKey, model } = figures;
  if (!price && !ledger.total) return null;
  const models = ledger.models.filter((entry) => entry.id);
  const row = (key, label, tokens, nano, extra = {}) => ({
    key, label, ...amounts(tokens, nano, price, extra.thinking), ...(extra.total ? { total: true } : {}),
  });
  const tokens = price ? ledger.pricedTokens : ledger.tokens;
  const part = (key, label, kind) => (tokens[kind] ? [row(key, label, tokens[kind], ledger.split?.[kind], { thinking: kind === 'output' ? tokens.thinking : 0 })] : []);
  const stored = Boolean(ledger.total || ledger.priced);
  const rows = [
    ...part('fresh', 'New input', 'fresh'),
    ...part('cached', 'Cached input', 'cached'),
    ...part('output', 'Output', 'output'),
    ...part('other', 'Input and output', 'other'),
    ...(price && ledger.unfinished ? [row('unfinished', 'Unfinished replies', 0, ledger.unfinished)] : []),
    ...(price && ledger.unpricedTokens ? [row('unpriced', 'Without a known price', ledger.unpricedTokens, 0)] : []),
    // The reply that works says what it costs so far; its tokens by kind come when it ends.
    ...(price?.running && stored ? [row('running', 'Reply in progress', 0, price.running)] : []),
  ];
  const sum = row('total', 'This chat', ledger.total, price?.nano, { total: true });
  if (price?.partial) sum.cells[1] += '+';
  const notes = [
    price ? `What the model's maker charges for these tokens${ownKey ? '' : ', not what is taken from your balance'}.` : '',
    gapNote(figures),
    price?.estimated ? 'The price of unfinished replies is estimated.' : '',
    ledger.unreported === 1 ? 'One unfinished reply did not report all its tokens.'
      : ledger.unreported ? `${ledger.unreported} unfinished replies did not report all their tokens.` : '',
  ].filter(Boolean).join(' ');
  return {
    key: price ? 'price' : 'tokens', head: price ? 'Official API price' : 'Tokens',
    columns: ['Kind', 'Tokens', ...(price ? ['Price'] : [])],
    aside: { figure: '', words: models.length > 1 ? `${models.length} models` : name(models[0]?.id || model) },
    rows: [...rows, sum], notes: notes ? [{ text: notes }] : [],
  };
}

function modelSection({ ledger, price }, name) {
  if (ledger.models.length < 2) return null;
  return {
    key: 'models', head: 'By model', columns: ['Model', 'Tokens', ...(price ? ['Price'] : [])],
    rows: [...ledger.models].sort((one, two) => (two.official || 0) - (one.official || 0) || two.tokens - one.tokens).map((entry) => ({
      key: `model-${entry.id}`, label: entry.id ? name(entry.id) : 'Several models',
      ...amounts(entry.tokens, entry.official, price),
    })),
    notes: [],
  };
}

function replySection({ reply, running }) {
  const rows = [
    ['speed', 'Speed', reply.tps ? `${speedText(reply.tps)} tokens/s` : ''],
    ['first', 'First word after', reply.firstWordMs === null ? '' : secondsText(reply.firstWordMs)],
    ['time', 'Time', reply.elapsedMs === null ? '' : secondsText(reply.elapsedMs, { whole: running })],
  ].filter(([, , value]) => value).map(([key, label, value]) => ({ key, label, cells: [value] }));
  return rows.length ? { key: 'reply', head: 'This reply', rows, notes: [] } : null;
}

/**
 * What the tab says: [{ key, head, aside?: { figure, words, hint? }, bar?: percent|null, columns?: names for a
 * screen reader, rows?: [{ key, label, cells, hints?, total? }], notes: [{ text, warn? }] }]. `name(id)`: a
 * model's name. Empty for a chat that used nothing yet.
 */
export function usageSections(figures, name = (id) => id) {
  const parts = [priceSection(figures, name), modelSection(figures, name), replySection(figures)].filter(Boolean);
  if (!parts.length && figures.context.tokens === null) return [];
  return [contextSection(figures, name), ...parts];
}

// ---- In the page ---------------------------------------------------------------------------------------

// The nodes of the sections on show, by what they are: a figure that changes is one text, and the
// page is built again only when a section, a row or a note came or went.
let shape = '';
let nodes = [];
let width = 0;

function build(sections) {
  nodes = [];
  const parts = [];
  for (const section of sections) {
    const node = { rows: [], notes: [] };
    const head = element('h3', 'group-head');
    head.append(element('span', '', section.head));
    if (section.aside) {
      const aside = element('span', 'usage-aside');
      node.aside = aside;
      node.figure = section.aside.figure ? element('span', 'usage-figure') : null;
      node.words = element('span');
      aside.append(...(node.figure ? [node.figure] : []), node.words);
      head.append(aside);
    }
    parts.push(head);
    if (section.bar !== undefined && section.bar !== null) {
      const bar = element('div', 'usage-bar');
      bar.setAttribute('role', 'meter');
      bar.setAttribute('aria-label', section.head);
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      node.bar = element('span');
      bar.append(node.bar);
      node.meter = bar;
      parts.push(bar);
    }
    if (section.rows) {
      const table = element('table', 'usage-table');
      table.setAttribute('aria-label', section.head);
      if (section.columns) {
        const names = element('tr', 'usage-columns');
        for (const column of section.columns) {
          const cell = element('th');
          cell.setAttribute('scope', 'col');
          cell.append(element('span', 'sr-only', column));
          names.append(cell);
        }
        const top = element('thead');
        top.append(names);
        table.append(top);
      }
      const body = element('tbody');
      for (const row of section.rows) {
        const line = element('tr', row.total ? 'usage-row is-total' : 'usage-row');
        const label = element('th', '');
        label.setAttribute('scope', 'row');
        const cells = row.cells.map((_, index) => element('td', index < row.cells.length - 1 ? 'usage-tokens' : ''));
        line.append(label, ...cells);
        body.append(line);
        node.rows.push({ label, cells, hints: [] });
      }
      table.append(body);
      parts.push(table);
    }
    for (const _ of section.notes) {
      const note = element('p', 'usage-note');
      node.notes.push(note);
      parts.push(note);
    }
    nodes.push(node);
  }
  return parts;
}

const setText = (node, text) => {
  if (node.textContent === text) return false;
  node.textContent = text;
  return true;
};
// The page takes a hint out of `title` again (src/tooltip-ui.js), so what was set is kept here.
const hints = new WeakMap();
function setHint(node, text) {
  if ((hints.get(node) || '') === text) return;
  hints.set(node, text);
  node.title = text;
}

/** Writes `sections` into `root`, or `empty`, one line, when there are none. */
export function drawUsage(root, sections, empty = 'Figures appear here after the first reply.') {
  const next = JSON.stringify([sections.length ? '' : empty, sections.map((section) => [section.key, section.aside ? Boolean(section.aside.figure) : null, typeof section.bar === 'number',
    (section.rows || []).map((row) => [row.key, row.cells.length]), section.columns?.length, section.notes.length])]);
  let parts = null;
  if (next !== shape || !root.firstChild) {
    shape = next;
    parts = sections.length ? build(sections) : [element('p', 'usage-note usage-empty', empty)];
  }
  let look = Boolean(parts);
  sections.forEach((section, index) => {
    const node = nodes[index];
    if (section.aside) {
      if (node.figure) setText(node.figure, section.aside.figure);
      if (setText(node.words, section.aside.words)) look = true;
      if (section.aside.figure) setHint(node.aside, section.aside.hint || '');
    }
    if (node.bar) {
      const share = `${Math.round(section.bar * 10) / 10}%`;
      if (node.width !== share) {
        node.width = share;
        node.bar.style.width = share;
        node.meter.setAttribute('aria-valuenow', String(Math.round(section.bar)));
      }
      const words = `${section.aside.figure}${section.aside.words}`;
      if (node.meter.getAttribute('aria-valuetext') !== words) node.meter.setAttribute('aria-valuetext', words);
    }
    (section.rows || []).forEach((row, at) => {
      const line = node.rows[at];
      if (setText(line.label, row.label)) look = true;
      row.cells.forEach((cell, column) => {
        setText(line.cells[column], cell);
        setHint(line.cells[column], row.hints?.[column] || '');
      });
    });
    section.notes.forEach((note, at) => {
      setText(node.notes[at], note.text);
      node.notes[at].classList.toggle('is-warn', note.warn === true);
    });
  });
  // Written first, then put into the page.
  if (parts) root.replaceChildren(...parts);
  // A name that is cut has the whole of it as its hint: looked at when the names or the room changed.
  if (!look && width === root.clientWidth) return;
  width = root.clientWidth;
  for (const [index, section] of sections.entries()) {
    const names = [...(section.aside && !section.aside.figure ? [nodes[index].aside] : []), ...nodes[index].rows.map((line) => line.label)];
    for (const node of names) setHint(node, node.scrollWidth > node.clientWidth ? node.textContent : '');
  }
}

onFigures((app, figures) => {
  const root = $('#usage-tab');
  if (!root || !usageShown()) return undefined;
  const answers = (app.currentTask?.()?.messages || []).filter((message) => message?.role === 'assistant');
  const why = !answers.length ? undefined : answers.some(isMediaMessage) ? 'Pictures and videos are not counted here.'
    : 'No figures were kept for the replies in this chat. New replies are counted.';
  drawUsage(root, usageSections(figures, (id) => modelTitle(app, id)), why);
  // The time of a running reply goes on between two events.
  return figures.running && figures.reply.elapsedMs !== null ? 1000 - (figures.reply.elapsedMs % 1000) : undefined;
});
