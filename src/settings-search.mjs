/**
 * Every setting by its words, for the search of the app (Ctrl/Cmd+K): the section it stands in and
 * the control the search opens. `also`: other words people look for, the names of earlier versions
 * among them. test/settings-search.test.mjs compares the list with the page.
 */
const S = (section, control, title, also = '') => Object.freeze({ section, control, title, also });

export const SETTINGS_INDEX = Object.freeze([
  S('general', 'about-you', 'What it should know about you', 'about you personal instructions memory'),
  S('general', 'reply-style', 'How it should reply', 'style tone language personal'),
  S('general', 'long-task-hours', 'Longest a reply may work', 'hours limit time long replies tasks'),
  S('general', 'replies-background-toggle', 'Keep replies working when the window is closed', 'background long tasks'),
  S('general', 'reply-notifications-toggle', 'Notify me about long replies', 'notifications alerts'),
  S('general', 'prevent-sleep-toggle', 'Keep the computer awake while replies work', 'sleep'),
  S('appearance', 'theme-select', 'Theme', 'dark light system mode colours colors appearance'),
  S('appearance', 'companion-toggle', 'Show the companion', 'mascot character pixel'),
  S('shortcuts', 'shortcuts-list', 'Shortcuts', 'keyboard keys'),
  S('models', 'profile-add', 'Add another provider', 'saved providers profile account second key'),
  S('models', 'provider-kind', 'Provider', 'endpoint openai compatible custom model'),
  S('models', 'provider-api-key', 'API key', 'token secret sm_live'),
  S('models', 'provider-model', 'Model for chat', 'model id'),
  S('models', 'system-prompt', 'System prompt', 'instructions behaviour behavior'),
  S('models', 'temperature', 'Temperature', 'creativity random'),
  S('permissions', 'permission-select', 'Ask for permission', 'approve approval basic manual bypass never ask autonomous'),
  S('permissions', 'start-in-plan-toggle', 'Start new chats in Plan', 'plan read only build'),
  S('long-chats', 'auto-compact-toggle', 'Summarise older messages', 'compact compaction summarize shorten context automatic'),
  S('long-chats', 'compact-tokens', 'Summarise at this many tokens', 'compact limit context window 400k 1m'),
  S('voice', 'voice-select', 'Voice', 'speak read aloud sound'),
  S('voice', 'voice-speed', 'Voice speed', 'fast slow'),
  S('voice', 'voice-autosend-toggle', 'Send what I say at once', 'dictation microphone'),
  S('voice', 'voice-readaloud-toggle', 'Read answers aloud from the start', 'speaker sound'),
  S('voice', 'voice-shortcut', 'Push-to-talk keys', 'dictation microphone shortcut'),
  S('commands', 'sandbox-toggle', 'Run commands in a sandbox', 'safety protect terminal'),
  S('commands', 'sandbox-network-toggle', 'Network in the sandbox', 'internet install download'),
  S('commands', 'vm-enabled-toggle', 'Run commands in a virtual machine', 'vm linux wsl lima isolation'),
  S('commands', 'hooks-panel', 'Hooks', 'pretooluse posttooluse events automation'),
  S('updates', 'updates-check', 'Check for updates', 'version new release download'),
  S('updates', 'updates-auto-toggle', 'Check for updates automatically', 'github'),
  S('privacy', 'export-data-btn', 'Export local data', 'backup save download json'),
  S('privacy', 'count-toggle', 'Count this copy', 'telemetry statistics tracking'),
  S('about', 'about-version', 'Version', 'about information build'),
]);

/** The settings every word of `query` is found in, as search results: [{ kind: 'setting', id, title, description }]. */
export function searchSettings(query, labels = {}) {
  const words = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  return SETTINGS_INDEX.filter((item) => {
    const text = `${item.title} ${item.also} ${labels[item.section] || ''} settings`.toLowerCase();
    return words.every((word) => text.includes(word)) && words.some((word) => `${item.title} ${item.also} ${labels[item.section] || ''}`.toLowerCase().includes(word));
  }).map((item) => ({ kind: 'setting', id: item.control, title: item.title, description: `Settings, ${labels[item.section] || item.section}` }));
}

/** Where a found setting stands, by the id of its control; null for no such setting. */
export const settingById = (id) => SETTINGS_INDEX.find((item) => item.control === id) || null;
