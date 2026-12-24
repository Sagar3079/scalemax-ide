/**
 * The app's keyboard shortcuts, in one place: which key does what (shortcutCommand), and the list
 * Settings > Shortcuts shows. Pure (no DOM): src/app.js listens for the keys and runs
 * the commands; the native menu (lib/app-branding.cjs) shows the same keys and sends the same
 * command names (test/shortcuts.test.mjs keeps the two in step).
 *
 * A shortcut never takes a key from what the user is typing in: plain "/" works only outside text
 * fields, and ⌘F and ⌘/ stay CodeMirror's find and comment inside the editor. ⌘ is Ctrl on Windows and Linux; on a
 * Mac, Ctrl keys are left alone (Ctrl+K, Ctrl+N and Ctrl+L edit text there).
 */

/** What the side panel shows, by name (src/side-panel-ui.js); its menu items have no key. */
export const SIDE_COMMANDS = Object.freeze(['side:files', 'side:changes', 'side:terminal', 'side:usage']);

/** ⌘1 … ⌘9: the open chats from the left, 9 the last one. In the window only, not in the menu. */
export const TAB_COMMANDS = Object.freeze([1, 2, 3, 4, 5, 6, 7, 8, 9].map((number) => `tab:${number}`));

/** The commands the keys and the native menu run (src/app.js runCommand). */
export const COMMANDS = Object.freeze([
  'new-task', 'close-tab', 'reopen-tab', 'preferences', 'search', 'recent-sessions', 'focus-composer', 'toggle-plan', 'find', 'next-task', 'previous-task',
  'shortcuts', 'toggle-side', ...SIDE_COMMANDS, 'view:home', 'view:automation', 'view:add-ons', ...TAB_COMMANDS,
]);

/** True for a command name the window runs (anything else from the menu is ignored). */
export function isCommand(name) {
  return typeof name === 'string' && COMMANDS.includes(name);
}

/**
 * The command a key press asks for, or '' for none.
 * @param {{ key: string, code?: string, metaKey?: boolean, ctrlKey?: boolean, shiftKey?: boolean, altKey?: boolean, isComposing?: boolean }} event
 * @param {{ mac?: boolean, typing?: boolean, inEditor?: boolean }} where
 *   typing: the focus is in a text field (input, textarea, select, contenteditable);
 *   inEditor: it is in the code editor (CodeMirror, or its fallback textarea).
 */
export function shortcutCommand(event, { mac = true, typing = false, inEditor = false } = {}) {
  if (!event || typeof event.key !== 'string' || event.isComposing) return '';
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  // Ctrl+Tab goes round the open chats on every system, as in a browser.
  if (key === 'Tab' && event.ctrlKey && !event.metaKey && !event.altKey) return event.shiftKey ? 'previous-task' : 'next-task';
  if (!mod) {
    // "/" focuses the message box, like a search field on the web: only while nothing is being typed.
    const plain = !event.metaKey && !event.ctrlKey && !event.altKey;
    return plain && key === '/' && !typing ? 'focus-composer' : '';
  }
  if (event.altKey) return '';
  // ⌘1–⌘9 by the digit key (code), with or without Shift: layouts such as AZERTY type the
  // digits with Shift.
  const digit = /^Digit([1-9])$/.exec(event.code || '')?.[1] || (/^[1-9]$/.test(key) ? key : '');
  if (digit) return `tab:${digit}`;
  if (event.shiftKey) {
    // By the key's place as well: with Shift, "]" types "}".
    if (event.code === 'BracketRight' || key === ']' || key === '}') return 'next-task';
    if (event.code === 'BracketLeft' || key === '[' || key === '{') return 'previous-task';
    return { o: 'recent-sessions', t: 'reopen-tab' }[key] || '';
  }
  switch (key) {
    case 'n':
    case 't': return 'new-task';
    case 'w': return 'close-tab';
    case 'b': return 'view:home';
    case 'j': return 'toggle-side';
    case ',': return 'preferences';
    case 'k': return 'search';
    case 'f': return inEditor ? '' : 'find';
    case '/': return inEditor ? '' : 'shortcuts';
    case 'l': return 'focus-composer';
    case '.': return inEditor ? '' : 'toggle-plan';
    default: return '';
  }
}

/**
 * Mac key names in a text as they are written elsewhere: "⌘⇧O" → "Ctrl+Shift+O", "⌘↩" →
 * "Ctrl+Enter", "↩" → "Enter". The page's hints and tooltips are written for the Mac; the app
 * rewrites them once on other systems (src/app.js applyPlatform).
 */
export function otherKeys(text) {
  return String(text)
    .replace(/([⌘⇧]+)(↩|[^\s⌘⇧↩·)]+)?/g, (_all, mods, key = '') => [
      mods.includes('⌘') ? 'Ctrl' : '', mods.includes('⇧') ? 'Shift' : '', key === '↩' ? 'Enter' : key,
    ].filter(Boolean).join('+'))
    .replace(/↩/g, 'Enter');
}

/** How a key combination is written: "⌘K" on a Mac, "Ctrl+K" elsewhere. */
export function keyLabel(keys, { mac = true } = {}) {
  const { mod = false, shift = false, key } = keys;
  if (mac) return `${mod ? '⌘' : ''}${shift ? '⇧' : ''}${key}`;
  return [mod ? 'Ctrl' : '', shift ? 'Shift' : '', key].filter(Boolean).join('+');
}

/**
 * Settings > Shortcuts: [{ label, keys: [label, …] }], each entry's keys as written on
 * this platform. Keys that belong to one view say where. `talk`: the push-to-talk keys as written
 * (src/voice.mjs pttLabel), when voice works; '' leaves them out.
 */
export function shortcutList({ mac = true, talk = '' } = {}) {
  const k = (key, extra = {}) => keyLabel({ mod: true, key, ...extra }, { mac });
  return [
    { label: 'New chat', keys: [k('T'), k('N')] },
    { label: 'Close the tab', keys: [k('W')], note: 'The chat stays on Home' },
    { label: 'Open the closed tab again', keys: [k('T', { shift: true })] },
    { label: 'Go to a tab', keys: [`${k('1')}–${k('9')}`], note: `${k('9')} is the last one` },
    { label: 'Next tab', keys: [k(']', { shift: true }), mac ? '⌃Tab' : 'Ctrl+Tab'] },
    { label: 'Previous tab', keys: [k('[', { shift: true }), mac ? '⌃⇧Tab' : 'Ctrl+Shift+Tab'] },
    { label: 'Move the tab', keys: [mac ? '⌃⇧Page Up' : 'Ctrl+Shift+Page Up', mac ? '⌃⇧Page Down' : 'Ctrl+Shift+Page Down'], note: 'Left and right; or drag it' },
    { label: 'Home', keys: [k('B')], note: 'With the cursor in its search field' },
    { label: 'Search everything', keys: [k('K')] },
    { label: 'Find in this chat', keys: [k('F')], note: 'In a file it finds in that file' },
    { label: 'Recent chats', keys: [k('O', { shift: true })] },
    { label: 'Focus the message box', keys: [k('L'), '/'], note: '/ works while you are not typing in a field' },
    { label: 'Build or Plan', keys: [k('.')], note: 'For this chat' },
    { label: 'Side panel', keys: [k('J')], note: 'Files, changes, terminal and usage' },
    { label: 'From the chat to the side panel', keys: ['F6'], note: 'And back' },
    { label: 'Rename a chat', keys: ['F2'], note: 'On its tab, or in the list on Home' },
    { label: 'Settings', keys: [k(',')] },
    { label: 'Send the message', keys: [mac ? '↩' : 'Enter'], note: `${mac ? '⇧↩' : 'Shift+Enter'} starts a new line` },
    { label: 'Stop the reply', keys: ['Esc'], note: 'In the message box' },
    ...(talk ? [{ label: 'Talk to ScaleMax', keys: [talk], note: 'Hold and talk; let go to write it down. Settings > Voice changes the keys' }] : []),
    { label: 'Save the file', keys: [k('S')], note: 'While the side panel shows Files' },
    { label: 'Leave the editor', keys: ['Esc, then Tab'], note: 'Tab alone indents there' },
    { label: 'Make everything bigger', keys: [k('+')] },
    { label: 'Make everything smaller', keys: [k('−')] },
    { label: 'Back to normal size', keys: [k('0')] },
    { label: 'Full screen', keys: [mac ? '⌃⌘F' : 'F11'] },
    { label: 'This list', keys: [k('/')] },
  ];
}
