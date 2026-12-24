// What 1.0.0-beta.12 left on a disk after some weeks of use: both products, Plan, schedules from
// before and after they had a permission, a summarized chat, pictures and a video, a separate
// worktree, versions of an answer, a stopped, a failed and a cut-off reply. Every value is one
// that version wrote itself, so reading it must give the same back (test/task-fields.test.mjs).

const HOUR = 3_600_000;
const T0 = 1_793_000_000_000;

const usage = (input, output, cached = 0) => ({ inputTokens: input, outputTokens: output, totalTokens: input + output, ...(cached ? { cachedTokens: cached } : {}) });
const PRICING = { currency: 'USD', inputPerMillion: 2, outputPerMillion: 10 };
const priced = (use) => {
  const nano = use.inputTokens * 2000 + use.outputTokens * 10_000;
  return { usage: use, pricing: PRICING, costNanoUsd: nano, costMicroUsd: Math.round(nano / 1000) };
};
const metrics = (use, rounds = 1) => ({
  model: 'model-a', ...priced(use), costStatus: 'priced',
  rounds: Array.from({ length: rounds }, () => ({ model: 'model-a', ...priced(usage(Math.floor(use.inputTokens / rounds), Math.floor(use.outputTokens / rounds))) })),
});

const CODE = { name: 'shop', path: '/Users/mia/shop' };
const DESK = { name: 'Desk', path: 'C:\\Users\\mia\\Desk' };

export const BETA_12 = () => structuredClone({
  settings: {
    mode: 'coding', systemPrompt: 'Answer in short sentences.', temperature: 0.4, temperatureEnabled: true, expertId: null, skillId: null,
    theme: 'dark', permission: 'plan', bypassConsent: false, thinking: true, reasoningEffort: 'high', projectNotes: true, sandbox: true,
    sandboxNetwork: true, autoCompact: true, automationsInBackground: true, longTaskHours: 12, repliesInBackground: true, replyNotifications: true,
    preventSleep: true, companion: true, prePlanPermission: 'manual', composerMode: 'image', imageModel: 'image-1', videoModel: '',
    imageOptions: { size: '1024x1024', n: 2 }, videoOptions: {}, voiceId: '', voiceSpeed: 1, voiceAutoSend: false, voiceReadAloud: false, voiceShortcut: 'default',
  },
  tasks: [
    {
      id: 'task-code-1', title: 'Fix the cart total', createdAt: T0, updatedAt: T0 + 5 * HOUR, folder: CODE, named: true, pinned: T0 + HOUR, mode: 'coding',
      worktree: { path: '/Users/mia/.scalemax/worktrees/shop-1', branch: 'scalemax/cart-total', base: 'main', mainRoot: '/Users/mia/shop', mainName: 'shop', createdAt: T0 },
      messages: [
        { role: 'user', text: 'The cart total is wrong with a coupon', time: T0, images: [{ id: 'm-0123456789abcdef', name: 'cart.png' }], files: [{ id: 'a-0123456789abcdef', name: 'orders.csv', bytes: 900, read: 900, facts: '20 rows' }] },
        {
          role: 'assistant', text: '1. Round after the discount\n2. Add a test', time: T0 + 60_000, plan: true, planRun: true, thinkingMs: 4200, elapsedMs: 58_000, reasoning: 'The discount comes first…',
          tools: [{ server: 'Workspace', tool: 'read_file', ok: true }],
          steps: [{ type: 'note', text: 'I look at the cart first.' }, { type: 'tool', title: 'Read src/cart.js', ok: true, server: 'Workspace', tool: 'read_file', preview: 'export function total', durationMs: 12 }],
          metrics: metrics(usage(12_000, 400, 9000), 3), run: 'chat-task-code-1-1793000000000',
        },
        { role: 'user', text: 'Run the plan you just proposed.', time: T0 + 2 * 60_000, typed: '' },
        {
          role: 'assistant', text: 'Done, the test passes.', time: T0 + 6 * 60_000, elapsedMs: 240_000, main: true, run: 'chat-task-code-1-1793000120000',
          steps: [
            { type: 'tool', title: 'Edited src/cart.js', ok: true, server: 'Workspace', tool: 'edit_file' },
            { type: 'tool', title: 'Ran npm test', ok: false, server: 'Workspace', tool: 'run_command', output: '1 failing', stopped: true },
            { type: 'tool', title: 'Ran a subagent', ok: true, server: 'Agents', tool: 'agent_task', agent: { kind: 'explore', status: 'done', steps: [{ type: 'tool', title: 'Searched the project', ok: true, server: 'Workspace', tool: 'search' }], metrics: metrics(usage(3000, 90)), rounds: 2 } },
          ],
          changes: { id: 'chat-task-code-1-1793000120000', folderName: 'shop', files: [{ path: 'src/cart.js', kind: 'modified', added: 4, removed: 2, status: 'changed' }, { path: 'test/cart.test.js', kind: 'created', added: 20, removed: 0, status: 'kept', partly: { changes: 1, lines: [3] } }] },
          todos: [{ content: 'Fix the total', status: 'completed' }, { content: 'Tell Bo', status: 'pending' }],
          metrics: metrics(usage(90_000, 3000, 70_000), 64), limit: { reason: 'rounds', rounds: 400 }, files: [{ path: 'report.pdf', size: 1200 }],
          notice: 'Created .scalemax/SCALEMAX.md: project notes ScaleMax reads in every chat in this folder.',
        },
      ],
      versions: [{ at: 3, current: 1, tails: [
        { messages: [{ role: 'assistant', text: 'An earlier answer.', time: T0 + 4 * 60_000, metrics: metrics(usage(500, 20)) }] },
        null,
      ] }],
    },
    {
      id: 'task-work-1', title: 'Compare three printers', createdAt: T0 - HOUR, updatedAt: T0, folder: DESK, unread: true, mode: 'working',
      messages: [
        ...Array.from({ length: 6 }, (_, index) => ({ role: index % 2 ? 'assistant' : 'user', text: `turn ${index}`, time: T0 - HOUR + index })),
        { role: 'user', text: 'And a fourth one', time: T0 - 5000 },
        { role: 'assistant', text: 'The fourth', time: T0 - 4000, interrupted: 'stopped', notice: 'Stopped before the reply was finished.', metrics: { model: 'model-a', usage: usage(900, 10), costStatus: 'incomplete', unreportedCalls: 1 } },
      ],
      compaction: { summary: 'Three printers were compared.', through: 4, model: 'model-a', time: T0 - 6000, metrics: metrics(usage(4000, 200)), priorMetrics: [metrics(usage(3000, 150))] },
    },
    {
      id: 'task-media-1', title: 'A red boat', createdAt: T0, updatedAt: T0 + 9, archived: T0 + 10, mode: 'working', folder: DESK,
      messages: [
        { role: 'user', text: 'A red boat at dawn', time: T0, mediaRequest: 'Picture · Square · 1024 × 1024' },
        { role: 'assistant', text: '2 images · Image One', time: T0 + 9, media: [{ id: 'm-00000000000000aa', kind: 'image', mime: 'image/png', width: 1024, height: 1024 }], mediaJob: { kind: 'image', model: 'image-1', modelName: 'Image One', mode: 'generate', prompt: 'A red boat at dawn', options: { size: '1024x1024', n: 2 } } },
        { role: 'assistant', text: 'The video could not be made.', time: T0 + 10, mediaJob: { kind: 'video', model: 'video-1', modelName: 'Video One', mode: 'animate', prompt: 'It moves', options: { duration: 5 }, sourceId: 'm-00000000000000aa', taskId: 'vid-1', failed: true, code: 'TIMEOUT', error: 'Too long' } },
      ],
    },
    {
      id: 'task-run-1', title: 'Scheduled task · Morning mail', createdAt: T0, updatedAt: T0 + 3, automationId: 'auto-1', folder: DESK, mode: 'working',
      messages: [
        { role: 'user', text: 'Sum up my mail', time: T0 + 1, run: 'automation-auto-1-1793000000001', command: 'mail:sum' },
        { role: 'assistant', text: 'Two new mails.', time: T0 + 3, run: 'automation-auto-1-1793000000001', interrupted: 'failed' },
      ],
    },
  ],
  automations: [
    // Made before schedules had a folder, a permission or an edit time: it follows the chat permission.
    { id: 'auto-old', name: 'Old one', prompt: 'Look at the shop', schedule: 'weekly', time: '08:30', dayOfWeek: 1, dayOfMonth: 1, intervalMinutes: null, runAt: null, active: true, createdAt: T0, nextRun: T0 + 400 * HOUR, pendingCatchUp: false, lastRun: null, lastStatus: 'idle', lastError: '', history: [], mode: null, schemaVersion: 2 },
    { id: 'auto-1', name: 'Morning mail', prompt: 'Sum up my mail', schedule: 'daily', time: '09:00', dayOfWeek: 1, dayOfMonth: 1, intervalMinutes: null, runAt: null, active: false, createdAt: T0, nextRun: null, pendingCatchUp: false, lastRun: T0 + 3, lastStatus: 'denied', lastError: '', history: [{ time: T0 + 3, status: 'denied', preview: 'Two new mails.', note: '1 tool call denied: by you' }], folder: DESK, mode: 'working', permission: 'bypass', bypassConsent: true, editedAt: T0, schemaVersion: 2 },
  ],
});
