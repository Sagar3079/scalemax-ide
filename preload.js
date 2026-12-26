const { contextBridge, ipcRenderer } = require('electron');

// Questions from main (the `questions` part of the bridge): the page's handler, and the ones
// that came before the page had one.
let questionHandler = null;
const waitingQuestions = [];

/**
 * Secure bridge exposed to the renderer.
 *
 * Renderer: contextIsolation: true, nodeIntegration: false (set in main.js),
 * so `window.scalemaxAPI` is the only window into the main process.
 */
contextBridge.exposeInMainWorld('scalemaxAPI', {
  app: {
    /** @returns {Promise<string>} */
    getVersion: () => ipcRenderer.invoke('app:get-version'),

    /** @returns {Promise<void>} */
    quit: () => ipcRenderer.invoke('app:quit'),

    /** Writes what the page put in localStorage to the disk now, not some seconds later. */
    keepStorage: () => ipcRenderer.invoke('app:keep-storage')
  },

  /** The window (lib/window-setup.cjs): its zoom and full screen, the badge, and what its right-click menu asks of the page. */
  appWindow: {
    state: () => ipcRenderer.invoke('window:state'),
    /** @param {{count: number}} input replies not yet seen */
    badge: (input) => ipcRenderer.invoke('window:badge', input),
    /** Windows: the app's menu, at a point of the page ({ x, y }: under the strip's menu button). */
    menu: (input) => ipcRenderer.invoke('window:menu', input),
    onEvent: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, event) => callback(event);
      ipcRenderer.on('window:event', listener);
      return () => ipcRenderer.removeListener('window:event', listener);
    }
  },

  /**
   * Updates (lib/updates.cjs): a newer release on GitHub, and Update now, which installs it on
   * Windows and opens its .dmg on macOS. State: { status, current, release, progress, error }.
   */
  updates: {
    get: () => ipcRenderer.invoke('updates:get'),
    check: () => ipcRenderer.invoke('updates:check'),
    install: () => ipcRenderer.invoke('updates:install'),
    /** Opens the release's page on GitHub in the browser. */
    openPage: () => ipcRenderer.invoke('updates:open-page'),
    onChanged: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('updates:changed', listener);
      return () => ipcRenderer.removeListener('updates:changed', listener);
    }
  },

  /**
   * Bug reports (lib/bug-report.cjs): the message, with the app's version and the system, to the
   * developer. get() → { available, osLabel }; send(message) → { sent, remaining?, resetAt?, code? }.
   */
  report: {
    get: () => ipcRenderer.invoke('report:get'),
    send: (message) => ipcRenderer.invoke('report:send', message)
  },

  store: {
    /** @param {string} key @returns {Promise<any>} */
    get: (key) => ipcRenderer.invoke('store:get', key),

    /** @param {string} key @param {any} value @returns {Promise<void>} */
    set: (key, value) => ipcRenderer.invoke('store:set', key, value)
  },

  provider: {
    /** @returns {Promise<{ok: boolean, data?: object, error?: object}>} metadata only, never the key */
    get: () => ipcRenderer.invoke('provider:get'),

    /**
     * Saves the provider in use, or with `add` a new one, which is the one in use from then on.
     * Without `apiKey` the saved key stays for the same endpoint, without `models` its saved list.
     * @param {{kind?: string, baseUrl: string, model: string, apiKey?: string, models?: Array<object>, add?: boolean, name?: string}} input
     * @returns {Promise<{ok: boolean, data?: object, error?: object}>}
     */
    save: (input) => ipcRenderer.invoke('provider:save', input),

    /** @returns {Promise<{ok: boolean, data?: object, error?: object}>} */
    test: () => ipcRenderer.invoke('provider:test'),

    /**
     * Verifies a key and loads the model catalog without saving. Without `apiKey` the saved key is
     * asked with, unless it is for a new provider (`add`). A test that still runs ends (CANCELLED).
     * @param {{kind?: string, baseUrl?: string, apiKey?: string, add?: boolean}} input
     * @returns {Promise<{ok: boolean, data?: {kind: string, baseUrl: string, models: Array<object>}, error?: object}>}
     */
    discover: (input) => ipcRenderer.invoke('provider:discover', input),

    /**
     * `plan`: the chat is in Plan (only ever stricter than the settings). `addOns`: what this chat
     * switched off, on and uses already (src/task-fields.mjs requestAddOns). A user message goes with
     * the `preamble` main answered for it; the answer has the newest one's, to be kept with it.
     * @param {{requestId: string, messages: Array<{role: string, content: string, preamble?: string}>, systemPrompt?: string, temperature?: number, plan?: boolean, addOns?: {off: string[], on: string[], loaded: Array<{id: string, tools?: string[]}>}}} input
     * @returns {Promise<{ok: boolean, data?: object, error?: object}>}
     */
    send: (input) => ipcRenderer.invoke('provider:send', input),

    /** @param {string} requestId @returns {Promise<{ok: boolean, data?: boolean}>} */
    cancel: (requestId) => ipcRenderer.invoke('provider:cancel', requestId),

    /**
     * Makes a reply that works stricter at once (Plan, or a stricter "Ask for permission"); it never
     * gets looser than it began. `accepted`: it is at least that strict now.
     * @param {{requestId: string, permission: 'plan'|'manual'|'basic'}} input
     * @returns {Promise<{ok: boolean, data?: {accepted: boolean, permission: string}, error?: object}>}
     */
    restrict: (input) => ipcRenderer.invoke('provider:restrict', input),

    /**
     * Summarizes bounded historical user/assistant turns in a separate no-tools provider call.
     * `/compact` is handled by the app before ordinary chat, so the command never becomes a user
     * prompt for the normal tool loop.
     * @param {{requestId: string, messages: Array<{role: 'user'|'assistant', content: string}>}} input
     * @returns {Promise<{ok: boolean, data?: {summary: string, model: string, metrics?: object}, error?: object}>}
     */
    compact: (input) => ipcRenderer.invoke('provider:compact', input),

    /** @returns {Promise<{ok: boolean, data?: object, error?: object}>} */
    clear: () => ipcRenderer.invoke('provider:clear'),

    /**
     * Switches the chat model (composer model menu); the endpoint and key stay as they are.
     * @param {{model: string}} input
     * @returns {Promise<{ok: boolean, data?: object, error?: object}>} provider metadata
     */
    setModel: (input) => ipcRenderer.invoke('provider:set-model', input),

    /**
     * Reloads the model list (with chat/reasoning capabilities) using the stored key. When the chat
     * model is no longer on it, another one is in use: data.replaced ({id, name, by, gone}) says so.
     * @returns {Promise<{ok: boolean, data?: object, error?: object}>} provider metadata
     */
    refreshModels: () => ipcRenderer.invoke('provider:refresh-models'),

    /**
     * What a reply in progress is doing: the model is thinking, a tool runs, or a tool call waits
     * for approval. Events carry the requestId of the send they belong to. A subagent (agent_task,
     * lib/subagents.cjs) reports as { phase: 'subagent', callId, status, description, kind } and
     * { phase: 'subagent', callId, event }, nested under the step of its call. While it writes (at
     * most every 250 ms) and at the end of each request: { phase: 'meter', tps, writing, context,
     * contextEstimated, limit, window, official, officialEstimated, officialPartial }
     * (lib/live-meter.cjs). { phase: 'add-ons', items } lists every add-on the reply uses.
     * @param {(progress: {requestId: string, phase: 'thinking'|'tool'|'approval'|'subagent', serverId?: string, toolName?: string}) => void} callback
     * @returns {() => void} unsubscribe
     */
    onProgress: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, progress) => callback(progress);
      ipcRenderer.on('provider:progress', listener);
      return () => ipcRenderer.removeListener('provider:progress', listener);
    },

    /**
     * Every saved provider (the active one is what chat and generation use), with its models.
     * Keys are never returned, only whether one is stored.
     * @returns {Promise<{ok: boolean, data?: {activeId: string, profiles: Array<{id: string, name: string, active: boolean, kind: string, baseUrl: string, model: string, configured: boolean, hasKey: boolean, models: Array<object>}>}, error?: object}>}
     */
    profiles: () => ipcRenderer.invoke('provider:profiles'),

    /** Makes a saved provider active, optionally with one of its models. @param {{id: string, model?: string}} input */
    selectProfile: (input) => ipcRenderer.invoke('provider:profile-select', input),

    /** @param {{id: string, name: string}} input */
    renameProfile: (input) => ipcRenderer.invoke('provider:profile-rename', input),

    /** Deletes a saved provider and its key (not the last one). @param {{id: string}} input */
    removeProfile: (input) => ipcRenderer.invoke('provider:profile-remove', input)
  },

  media: {
    /**
     * Generates images or a video with the active provider. Every option is checked against the
     * model's advertised capabilities first. Results are stored by the app and shown through
     * scalemax-media://<id>/ URLs; nothing else about the file system is exposed.
     * @param {{requestId: string, kind: 'image'|'video', model: string, prompt: string, mode?: 'generate'|'edit'|'animate'|'extend', sourceId?: string, resume?: string, options?: {size?: string, quality?: string, n?: number, aspectRatio?: string, resolution?: string, duration?: number}}} input
     * @returns {Promise<{ok: boolean, data?: {items: Array<{id: string, kind: string, mime: string, model: string}>, request: object}, error?: object}>}
     */
    generate: (input) => ipcRenderer.invoke('media:generate', input),

    /** Stops waiting for a generation (a job the provider already started may still be billed). */
    cancel: (requestId) => ipcRenderer.invoke('media:cancel', requestId),

    /** @param {{id: string}} input @returns {Promise<{ok: boolean, data?: object|null}>} */
    info: (input) => ipcRenderer.invoke('media:info', input),

    /** Opens a file picker and imports an image to edit or animate. @returns {Promise<{ok: boolean, data?: object|null}>} */
    pickImage: () => ipcRenderer.invoke('media:pick-image'),
    /** A pasted or dropped picture: { data: base64, name } → the media item (id, kind, mime). */
    importImage: (input) => ipcRenderer.invoke('media:import-image', input),

    /** Saves a picture or video where the user chooses → { saved, name, savedId }. @param {{id: string}} input */
    save: (input) => ipcRenderer.invoke('media:save', input),
    /** Saves several in a folder the user chooses → { saved, count, folder, savedId }. @param {{ids: string[]}} input */
    saveAll: (input) => ipcRenderer.invoke('media:save-all', input),
    /** Shows a file saved here in its folder. @param {{id: string}} input the savedId of save or saveAll */
    reveal: (input) => ipcRenderer.invoke('media:reveal', input),
    /** Copies a picture. @param {{id: string, at?: {x: number, y: number}}} input at: where the page shows it */
    copy: (input) => ipcRenderer.invoke('media:copy', input),
    /** Starts dragging a picture or video out of the window (on dragstart). @param {{id: string}} input */
    drag: (input) => ipcRenderer.invoke('media:drag', input),

    /**
     * Generation progress: {requestId, kind, phase: 'starting'|'queued'|'generating'|'downloading', status?, progress?}.
     * @returns {() => void} unsubscribe
     */
    onProgress: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, progress) => callback(progress);
      ipcRenderer.on('media:progress', listener);
      return () => ipcRenderer.removeListener('media:progress', listener);
    }
  },

  attachments: {
    /** The file picker, several at once: { files: [{ ticket, name, bytes }], left } (no paths). */
    pick: (input) => ipcRenderer.invoke('attachments:pick', input),
    /** Reads and keeps one file: { ticket } from pick, or { name, data: Uint8Array } → { file } or { picture }. */
    add: (input) => ipcRenderer.invoke('attachments:add', input),
    /** The folder picker: { ticket, name, path } or null. */
    pickFolder: () => ipcRenderer.invoke('attachments:pick-folder'),
    /** Where a folder the user dropped or pasted is ('' when nobody knows). */
    folderPath: (file) => { try { return require('electron').webUtils.getPathForFile(file); } catch { return ''; } },
    /** Reads and keeps a whole folder: { ticket } from pickFolder, or the dropped folder itself → { file } or { pictures, left }. */
    addFolder: (from) => ipcRenderer.invoke('attachments:add-folder', typeof from?.ticket === 'string' ? { ticket: from.ticket } : { path: require('electron').webUtils.getPathForFile(from) }),
    /** What was read of a file: { id } → { name, text, cut, … }. */
    view: (input) => ipcRenderer.invoke('attachments:view', input),
    /** The files of messages that are not sent yet: { ids }. They are kept → { missing }: those that are gone already. */
    hold: (input) => ipcRenderer.invoke('attachments:hold', input),
    /** Which of these files are no longer on this computer: { ids } → { missing }. */
    missing: (input) => ipcRenderer.invoke('attachments:missing', input)
  },
  dictation: {
    // The microphone button was pressed; resolves when the microphone may be opened.
    arm: () => ipcRenderer.invoke('dictation:arm'),
    // { id, audio: Uint8Array (a WAV), language } -> { text }
    transcribe: (input) => ipcRenderer.invoke('dictation:transcribe', input),
    cancel: (id) => ipcRenderer.invoke('dictation:cancel', id),
    // 'credits' or 'settings'
    open: (place) => ipcRenderer.invoke('dictation:open', place)
  },
  voice: {
    // -> { available }: whether the gateway has ScaleMax Voice switched on (the buttons show only then).
    status: (options) => ipcRenderer.invoke('voice:status', options && typeof options === 'object' ? { fresh: options.fresh === true } : {}),
    // { id, text, voice, speed } -> { audio: Uint8Array (MP3 or WAV), mime }: one part of an answer, read aloud.
    speak: (input) => ipcRenderer.invoke('voice:speak', input),
    cancel: (id) => ipcRenderer.invoke('voice:cancel', id),
    // -> { voices: [{ id, name, language, languageLabel, gender, description }] }
    voices: (options) => ipcRenderer.invoke('voice:voices', options && typeof options === 'object' ? { fresh: options.fresh === true } : {}),
    // A voice id -> { audio, mime }: a few seconds of that voice.
    preview: (voiceId) => ipcRenderer.invoke('voice:preview', voiceId)
  },

  approvals: {
    /**
     * Subscribes to tool calls that wait for the user's approval (`subagent`: the description of
     * the subagent that makes the call, when one does).
     * @param {(request: {approvalId: string, requestId: string, serverId: string, serverName: string, toolName: string, readOnly: boolean, arguments: string, subagent?: string}) => void} callback
     * @returns {() => void} unsubscribe
     */
    onRequest: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, request) => callback(request);
      ipcRenderer.on('tool:approval-request', listener);
      return () => ipcRenderer.removeListener('tool:approval-request', listener);
    },

    /**
     * Fires when a pending approval ends without an answer (chat cancelled or timed out).
     * @param {(info: {approvalId: string}) => void} callback
     * @returns {() => void} unsubscribe
     */
    onClosed: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, info) => callback(info);
      ipcRenderer.on('tool:approval-closed', listener);
      return () => ipcRenderer.removeListener('tool:approval-closed', listener);
    },

    /**
     * @param {{approvalId: string, decision: 'once'|'request'|'deny'}} input
     * @returns {Promise<{ok: boolean, data?: {accepted: boolean}, error?: object}>}
     */
    respond: (input) => ipcRenderer.invoke('tool:approval-respond', input)
  },

  connectors: {
    /** @returns {Promise<{ok: boolean, data?: {[id: string]: object}, error?: object}>} sanitized metadata only; the token is never returned */
    list: () => ipcRenderer.invoke('connector:list'),

    /**
     * @param {{id: string, token: string, label?: string}} input
     * @returns {Promise<{ok: boolean, data?: object, error?: object}>} sanitized entry; the token is never returned
     */
    save: (input) => ipcRenderer.invoke('connector:save', input),

    /**
     * @param {{id: string}} input
     * @returns {Promise<{ok: boolean, data?: {removed: boolean}, error?: object}>}
     */
    remove: (input) => ipcRenderer.invoke('connector:remove', input),

    /**
     * Validates the stored token against the provider API.
     * @param {{id: string}} input
     * @returns {Promise<{ok: boolean, data?: {ok: boolean, supported: boolean, message?: string, status?: number}, error?: object}>}
     */
    test: (input) => ipcRenderer.invoke('connector:test', input),

    /**
     * Fetches live provider data for a connected connector.
     * @param {{id: string, action: string, params: {[key: string]: string}}} input
     * @returns {Promise<{ok: boolean, data?: object, error?: object}>} bounded, sanitized provider data; the token is never returned
     */
    fetch: (input) => ipcRenderer.invoke('connector:fetch', input),

    /**
     * Saves the OAuth app registration for a connector. The client secret is write-only:
     * omit it to keep the stored one, pass '' to clear it. shop is required for Shopify.
     * @param {{id: string, clientId: string, clientSecret?: string, shop?: string}} input
     * @returns {Promise<{ok: boolean, data?: object, error?: object}>} the getOAuthConfig shape; the secret is never returned
     */
    saveOAuthConfig: (input) => ipcRenderer.invoke('connector:oauth-config-save', input),

    /**
     * Reads the OAuth setup for a connector: registration hints plus what is stored.
     * @param {{id: string}} input
     * @returns {Promise<{ok: boolean, data?: {id: string, supported: boolean, configured?: boolean, clientId?: string, hasSecret?: boolean, secretStorage?: string, shop?: string|null, secret?: string, needsShop?: boolean, redirectUri?: string, loopback?: string, redirectNote?: string, registerUrl?: string, docsUrl?: string, scopes?: string}, error?: object}>}
     *          data.supported is false when the connector has no OAuth sign-in
     */
    getOAuthConfig: (input) => ipcRenderer.invoke('connector:oauth-config-get', input),

    /**
     * Opens the provider sign-in page in the system browser and resolves once the
     * loopback callback has been exchanged for tokens. Starting another sign-in cancels
     * the one in progress.
     * @param {{id: string}} input
     * @returns {Promise<{ok: boolean, data?: object, error?: object}>} sanitized list entry; tokens are never returned
     */
    startOAuth: (input) => ipcRenderer.invoke('connector:oauth-start', input),

    /**
     * @param {{id: string}} input
     * @returns {Promise<{ok: boolean, data?: {id: string, pending: boolean, connected: boolean, oauth: boolean, identity: string|null, expiresAt: number|null, expired: boolean, hasRefreshToken: boolean, lastError: string|null}, error?: object}>}
     */
    oauthStatus: (input) => ipcRenderer.invoke('connector:oauth-status', input),

    /**
     * Cancels a pending sign-in and removes the stored tokens. forgetClient also deletes
     * the saved client ID and secret; pendingOnly only cancels the sign-in in progress
     * and keeps any existing connection.
     * @param {{id: string, forgetClient?: boolean, pendingOnly?: boolean}} input
     * @returns {Promise<{ok: boolean, data?: {removed: boolean, clientForgotten: boolean, cancelled?: boolean}, error?: object}>}
     */
    disconnectOAuth: (input) => ipcRenderer.invoke('connector:oauth-disconnect', input),

    /**
     * Connectors that can sign in through a CLI (GitHub via `gh`): installed now, or installable
     * automatically on first Connect.
     * @returns {Promise<{ok: boolean, data?: {github: {installed: boolean, installable: boolean}}, error?: object}>}
     */
    cliAvailable: () => ipcRenderer.invoke('connector:cli-available'),

    /**
     * Connects through the provider's CLI. Downloads the official GitHub CLI first when it is
     * missing (poll cliStatus for progress). With an existing gh login it finishes at once
     * (status 'connected'); otherwise it logs the CLI in: the device page opens and the one-time
     * code is returned (status 'code', already copied). Then call cliWait. Tokens are never returned.
     * @param {{id: 'github'}} input
     * @returns {Promise<{ok: boolean, data?: {status: 'connected'|'code', installed: boolean, code?: string, verificationUri?: string, copied?: boolean, source?: string, toolCount?: number, mcpError?: string|null}, error?: object}>}
     */
    cliConnect: (input) => ipcRenderer.invoke('connector:cli-start', input),

    /**
     * Resolves when the pending CLI sign-in finished (browser approval done, token stored).
     * @param {{id: 'github'}} input
     * @returns {Promise<{ok: boolean, data?: {status: 'connected', source: string, toolCount: number, mcpError: string|null}, error?: object}>}
     */
    cliWait: (input) => ipcRenderer.invoke('connector:cli-wait', input),

    /**
     * Progress of the CLI connect in progress.
     * @param {{id: 'github'}} input
     * @returns {Promise<{ok: boolean, data?: {phase: 'idle'|'starting'|'downloading'|'verifying'|'installing'|'checking'|'login'|'approve', percent?: number, version?: string}, error?: object}>}
     */
    cliStatus: (input) => ipcRenderer.invoke('connector:cli-status', input),

    /** @param {{id: 'github'}} input @returns {Promise<{ok: boolean, data?: {cancelled: boolean}, error?: object}>} */
    cliCancel: (input) => ipcRenderer.invoke('connector:cli-cancel', input)
  },

  google: {
    /**
     * The Gmail, Drive and Calendar cards: whether one-click Connect (ScaleMax's own Google app) is
     * on, and how many chat tools each card brings. No ids, secrets or tokens.
     * @returns {Promise<{ok: boolean, data?: {hosted: boolean, toolCounts: {[id: string]: number}}, error?: object}>}
     */
    status: () => ipcRenderer.invoke('google:status')
  },

  /**
   * What a chat can switch on when it needs it (lib/add-ons.cjs): documents, the browser, mail,
   * connected apps, MCP servers.
   */
  addOns: {
    /**
     * `there`: it can be used at all (connected, a folder is open); `on`: for every chat; `always`:
     * switched on from a chat's first message; `tokens`: about how much a request grows with it.
     * @returns {Promise<{ok: boolean, data?: Array<{id: string, name: string, kind: 'tool'|'app'|'mcp', there: boolean, on: boolean, always: boolean, tools: number, tokens: number|null}>, error?: object}>}
     */
    list: () => ipcRenderer.invoke('addons:list'),
    /** For every chat, from the next message on. @param {{id: string, on?: boolean, always?: boolean}} input */
    set: (input) => ipcRenderer.invoke('addons:set', input),
    /** @param {() => void} callback @returns {() => void} */
    onChanged: (callback) => listen('addons:changed', callback)
  },

  mcp: {
    /**
     * Lists configured MCP servers. Env and header values are never returned, only their names.
     * @returns {Promise<{ok: boolean, data?: Array<{id: string, name: string, transport: 'stdio'|'http', command: string|null, args: string[], cwd: string|null, url: string|null, enabled: boolean, envKeys: string[], headerKeys: string[], secretStorage: string, lastStatus: string, lastError: string|null, toolCount: number, connected: boolean, serverInfo: object|null, updatedAt: number}>, error?: object}>}
     */
    list: () => ipcRenderer.invoke('mcp:list'),

    /**
     * Adds or updates a server. Omit env/headers on update to keep the stored values.
     * @param {{id?: string, name: string, transport: 'stdio'|'http', command?: string, args?: string[], cwd?: string, url?: string, env?: {[key: string]: string}, headers?: {[key: string]: string}, enabled?: boolean}} input
     * @returns {Promise<{ok: boolean, data?: object, error?: object}>} the sanitized list entry
     */
    save: (input) => ipcRenderer.invoke('mcp:save', input),

    /**
     * @param {{id: string}} input
     * @returns {Promise<{ok: boolean, data?: {removed: boolean}, error?: object}>}
     */
    remove: (input) => ipcRenderer.invoke('mcp:remove', input),

    /**
     * Connects, initializes and lists tools.
     * @param {{id: string}} input
     * @returns {Promise<{ok: boolean, data?: {ok: true, serverInfo: object, protocolVersion: string, tools: Array<{name: string, title: string, description: string, readOnly: boolean}>}, error?: object}>}
     */
    test: (input) => ipcRenderer.invoke('mcp:test', input),

    /**
     * @param {{id: string}} input
     * @returns {Promise<{ok: boolean, data?: Array<{name: string, title: string, description: string, readOnly: boolean}>, error?: object}>}
     */
    tools: (input) => ipcRenderer.invoke('mcp:tools', input),

    /**
     * One-click sign-in: opens the service's consent page in the browser, registers ScaleMax
     * automatically (no OAuth app, client ID or callback URL needed), then connects the server.
     * Pass a connector id for the built-in directory, or the id of a saved HTTP server.
     * Starting another sign-in cancels the one in progress. Tokens are never returned.
     * @param {{connectorId: string} | {id: string}} input
     * @returns {Promise<{ok: boolean, data?: object, error?: object}>} the sanitized list entry
     */
    signIn: (input) => ipcRenderer.invoke('mcp:oauth-start', input),

    /** @returns {Promise<{ok: boolean, data?: {cancelled: boolean}, error?: object}>} */
    cancelSignIn: () => ipcRenderer.invoke('mcp:oauth-cancel'),

    /**
     * The one-click sign-in in progress and the https consent page it opened (null until then),
     * for the window to offer as a link to copy when the browser did not open. No tokens.
     * @returns {Promise<{ok: boolean, data?: {pending: boolean, id: string|null, directoryId: string|null, url: string|null}, error?: object}>}
     */
    signInStatus: () => ipcRenderer.invoke('mcp:oauth-status'),

    // --- MCP resources and prompts ---
    /**
     * The resources (documents, files, records) and URI templates a server offers.
     * @param {{id: string}} input
     * @returns {Promise<{ok: boolean, data?: {resources: Array<{uri: string, name: string, title?: string, description: string, mimeType: string}>, templates: Array<{uriTemplate: string, name: string, description: string, mimeType: string}>}, error?: object}>}
     */
    resources: (input) => ipcRenderer.invoke('mcp:resources', input),

    /**
     * The prompts a server offers, with the arguments each one takes.
     * @param {{id: string}} input
     * @returns {Promise<{ok: boolean, data?: Array<{name: string, title: string, description: string, arguments: Array<{name: string, description: string, required: boolean}>}>, error?: object}>}
     */
    prompts: (input) => ipcRenderer.invoke('mcp:prompts', input),

    /**
     * One prompt filled in with its arguments, as text for the message box (nothing is sent).
     * @param {{id: string, name: string, arguments?: {[name: string]: string}}} input
     * @returns {Promise<{ok: boolean, data?: {name: string, description: string, text: string, messages: Array<{role: 'user'|'assistant', text: string}>}, error?: object}>}
     */
    getPrompt: (input) => ipcRenderer.invoke('mcp:prompt-get', input)
  },

  /**
   * Files a reply made and files saved from here (lib/file-actions.cjs). Every path is checked in
   * main: inside the task's folder, no links out, nothing that would run is opened.
   */
  files: {
    /** @param {{taskId?: string, folder?: string, path: string}} input the chat, and the folder it works in */
    open: (input) => ipcRenderer.invoke('files:open', input),
    reveal: (input) => ipcRenderer.invoke('files:reveal', input),
    /** @param {{taskId?: string, paths: string[], preview?: boolean}} input */
    info: (input) => ipcRenderer.invoke('files:info', input),
    /** @param {{taskId?: string, windows: Array<{since: number, until: number}>}} input */
    made: (input) => ipcRenderer.invoke('files:made', input),
    /** A copy into Downloads (`ask`: where the user says). @returns data: { saved, id, name, path } */
    saveCopy: (input) => ipcRenderer.invoke('files:save-copy', input),
    /** @param {{name: string, text: string}} input */
    saveText: (input) => ipcRenderer.invoke('files:save-text', input),
    /** @param {{name: string, data: string}} input data is base64 */
    saveBytes: (input) => ipcRenderer.invoke('files:save-bytes', input),
    /** @param {{id: string}} input the id a save answered with */
    openSaved: (input) => ipcRenderer.invoke('files:open-saved', input),
    revealSaved: (input) => ipcRenderer.invoke('files:reveal-saved', input),
    /**
     * The file tree's own actions. `where`: { folder, chat }, the folder it shows and the chat it
     * belongs to; main refuses any other folder than that chat's own (lib/chat-folders.cjs).
     */
    newFile: (input, where) => ipcRenderer.invoke('files:new-file', input, where),
    newFolder: (input, where) => ipcRenderer.invoke('files:new-folder', input, where),
    rename: (input, where) => ipcRenderer.invoke('files:rename', input, where),
    trash: (input, where) => ipcRenderer.invoke('files:trash', input, where),
    /** Files the user dropped onto the tree, copied into `into`, a directory of it ('' for the folder itself). */
    drop: (into, where, ...files) => ipcRenderer.invoke('files:drop', { folder: into, sources: files.map((file) => require('electron').webUtils.getPathForFile(file)).filter(Boolean) }, where),
    /** Starts dragging a file out of the window. */
    drag: (input) => ipcRenderer.invoke('files:drag', input),
    /** A download the page itself started is in Downloads. */
    onSaved: (callback) => {
      const listener = (_event, payload) => callback(payload);
      ipcRenderer.on('files:saved', listener);
      return () => ipcRenderer.removeListener('files:saved', listener);
    }
  },

  /**
   * Documents and web pages shown in a frame (lib/page-frames.cjs). Each answer has a `token` (the
   * frame's name from then on) and the `url` the frame loads.
   */
  pages: {
    /** @param {{taskId?: string, path: string}|{attachment: string}} input a PDF, Word, Excel or PowerPoint file */
    document: (input) => ipcRenderer.invoke('pages:document', input),
    /** @param {{taskId?: string, path: string, text?: string}} input a page of the folder (`text`: not saved yet) */
    web: (input) => ipcRenderer.invoke('pages:web', input),
    /** @param {{html: string, files?: Object<string, string>}} input the HTML of a code block */
    code: (input) => ipcRenderer.invoke('pages:code', input),
    text: (input) => ipcRenderer.invoke('pages:text', input),
    internet: (input) => ipcRenderer.invoke('pages:internet', input),
    version: (input) => ipcRenderer.invoke('pages:version', input),
    close: (input) => ipcRenderer.invoke('pages:close', input),
    /** Something in a frame tried to leave for a website. */
    onLink: (callback) => {
      const listener = () => callback();
      ipcRenderer.on('pages:link', listener);
      return () => ipcRenderer.removeListener('pages:link', listener);
    },
    /** Escape was pressed, in a frame too: a page shown there does not tell the window. */
    onEscape: (callback) => {
      const listener = () => callback();
      ipcRenderer.on('pages:escape', listener);
      return () => ipcRenderer.removeListener('pages:escape', listener);
    }
  },

  dialog: {
    /** @returns {Promise<{ok: boolean, data?: {path: string|null}, error?: object}>} data.path is null when cancelled */
    openFolder: () => ipcRenderer.invoke('dialog:open-folder'),

    /**
     * @returns {Promise<{ok: boolean, data?: {path: string, name: string, content: string}|null, error?: object}>}
     *          data is null when cancelled
     */
    openFile: () => ipcRenderer.invoke('dialog:open-file')
  },

  workspace: {
    /**
     * @param {string} path absolute project folder
     * @returns {Promise<{ok: boolean, data?: {root: string, files: Array<{path: string, name: string, type: string}>, recent: Array<{name: string, path: string}>}, error?: object}>}
     */
    select: (path) => ipcRenderer.invoke('workspace:select', path),
    /**
     * The open folder (main reopens the folder from the last run on the first call) and the
     * recent folders that still exist, newest first.
     * @returns {Promise<{ok: boolean, data?: {root: string, files: Array<{path: string, name: string, type: string}>, recent: Array<{name: string, path: string}>}, error?: object}>}
     *          root is '' when no folder is open
     */
    current: () => ipcRenderer.invoke('workspace:current'),

    /**
     * Every call below names its place, `where`: { folder, chat }, the folder it is about and the chat
     * that folder belongs to. Main refuses a call without one, and any other folder than the chat's
     * own (lib/chat-folders.cjs).
     *
     * Lists one directory level.
     * @param {string} path project-relative path ('' for the folder itself)
     * @param {{folder: string, chat: string}} where
     * @returns {Promise<{ok: boolean, data?: {root: string, files: Array<{path: string, name: string, type: string}>, total: number}, error?: object}>}
     *          at most 1,000 files, folders first; total says how many there are
     */
    list: (path, where) => ipcRenderer.invoke('workspace:list', path, where),

    /** Whether the folder is there now; error code FOLDER_MISSING when it is not. */
    there: (where) => ipcRenderer.invoke('workspace:there', where),

    /**
     * @param {string} path project-relative path
     * @returns {Promise<{ok: boolean, data?: {path: string, content: string, revision: string}, error?: object}>}
     */
    read: (path, where) => ipcRenderer.invoke('workspace:read', path, where),
    /**
     * Files whose names match `query` (for @-mentions): { files, complete }. With `where.names`, every
     * file and folder that has it in its name: { entries: [{ path, name, type }], total, complete }.
     */
    find: (query, where) => ipcRenderer.invoke('workspace:find', query, where),

    /**
     * @param {{path: string, content: string, revision: string, folder: string, chat: string}} input
     * @returns {Promise<{ok: boolean, data?: {path: string, revision: string}, error?: object}>}
     */
    write: (input) => ipcRenderer.invoke('workspace:write', input),

    /** @returns {Promise<{ok: boolean, data?: {isRepo: boolean, branch: string|null, files: Array<object>}, error?: object}>} */
    gitStatus: (where) => ipcRenderer.invoke('workspace:git-status', where),

    /**
     * @param {string} path project-relative path ('' for everything)
     * @returns {Promise<{ok: boolean, data?: {diff: string}, error?: object}>}
     */
    gitDiff: (path, where) => ipcRenderer.invoke('workspace:git-diff', path, where),

    /**
     * Runs one Terminal command of a chat. It goes on while another chat is on screen, until it ends or
     * is stopped (cancel).
     * @param {{command: string, id: string, folder: string, chat: string}} input
     * @returns {Promise<{ok: boolean, data?: {stdout: string, stderr: string, output: Array<['out'|'err', string]>, cut?: boolean, exitCode: number|null, ended?: {code: string, message: string}}, error?: object}>}
     *          output: both in the order they came; cut: only the end of it; ended: it was stopped
     */
    run: (input) => ipcRenderer.invoke('workspace:run', input),

    /**
     * What commands print while they run: { id, output: [['out' | 'err', text], …] }.
     * @returns {() => void} unsubscribe
     */
    onOutput: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, news) => callback(news);
      ipcRenderer.on('workspace:output', listener);
      return () => ipcRenderer.removeListener('workspace:output', listener);
    },

    /** Stops the command `id`, or the one of `chat`. @returns data: true when there was one */
    cancel: (input) => ipcRenderer.invoke('workspace:cancel', input)
  },

  /**
   * Feature specs of a chat's folder (lib/specs.cjs): requirements, design and a task list as
   * Markdown files in .scalemax/specs. The model writes them; the window reads them and ticks
   * tasks off.
   */
  specs: {
    /** @returns {Promise<{ok: boolean, data?: {folder: object|null, specs: Array<object>}}>} */
    list: (where) => ipcRenderer.invoke('spec:list', where),
    /** @param {{spec: string, doc?: 'requirements'|'design'|'tasks', folder: string, chat: string}} input */
    read: (input) => ipcRenderer.invoke('spec:read', input),
    /** @param {{spec: string, task: number, done: boolean, revision?: string, folder: string, chat: string}} input
     *    revision is the tasksRevision read() returned, so a task list that changed is refused. */
    setTask: (input) => ipcRenderer.invoke('spec:task', input)
  },

  /**
   * Background commands the model started (lib/jobs.cjs): list them, read their output from a
   * character offset, type into them, stop them. onChanged hears the list when it changes.
   */
  /**
   * Linux: what a sandboxed command may have made that runs code outside the sandbox
   * (lib/sandbox-guard.cjs): list it, trust it, set it aside, search a folder again or trust it as
   * it is. onChanged hears the list.
   */
  sandboxGuard: {
    list: () => ipcRenderer.invoke('sandboxGuard:list'),
    /** @param {{root: string, path: string}} input */
    trust: (input) => ipcRenderer.invoke('sandboxGuard:trust', input),
    /** @param {{root: string, path: string}} input */
    setAside: (input) => ipcRenderer.invoke('sandboxGuard:setAside', input),
    /** @param {{root: string}} input  a folder listed as not fully checked */
    searchAgain: (input) => ipcRenderer.invoke('sandboxGuard:searchAgain', input),
    /** @param {{root: string}} input  a folder listed as not fully checked, or without its record */
    trustFolder: (input) => ipcRenderer.invoke('sandboxGuard:trustFolder', input),
    onChanged: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, list) => callback(list);
      ipcRenderer.on('sandboxGuard:changed', listener);
      return () => ipcRenderer.removeListener('sandboxGuard:changed', listener);
    }
  },

  /**
   * The ScaleMax account behind the saved key (lib/topup-link.cjs). topUp opens the top-up page in
   * the browser, signed in through a one-time link; neither the key nor the link crosses here.
   * `{ next: '/voice/credits' }` asks for the Voice credits page instead (main keeps the list).
   */
  account: {
    /** @param {{next?: string}} [input] @returns {Promise<{ok: boolean, data?: {signedIn: boolean, outcome: string, message: string}, error?: object}>} */
    topUp: (input) => ipcRenderer.invoke('account:topup', { next: typeof input?.next === 'string' ? input.next : '' }),
    /** What is left on the key: { kind: 'tokens' | 'credit' | 'unlimited', left, level }, or null. @param {{fresh?: boolean}} input */
    balance: (input) => ipcRenderer.invoke('account:balance', input)
  },

  /**
   * ScaleMax Connectors (lib/hub-connectors.cjs): the apps connected to the ScaleMax key, shared
   * with dashboard.scalemax.pro/connectors. Connect opens the app's sign-in page in the browser;
   * a pasted token is sent to ScaleMax and never read back. The ScaleMax key never crosses here.
   */
  hub: {
    /** @returns {Promise<{ok: boolean, data?: {available: boolean, reason: string, pending: string[], connected: number|null}}>} */
    status: () => ipcRenderer.invoke('hub:status'),
    /**
     * @param {{refresh?: boolean}} [input]
     * @returns {Promise<{ok: boolean, data?: {available: boolean, reason: string, connectors: object[], pending: string[], toolCounts: object, toolsError: string}, error?: object}>}
     */
    list: (input) => ipcRenderer.invoke('hub:list', input),
    /** @param {{id: string}} input @returns {Promise<{ok: boolean, data?: {connected?: boolean, pending?: boolean}, error?: object}>} */
    connect: (input) => ipcRenderer.invoke('hub:connect', input),
    /** @param {{id: string}} input  stops waiting for a sign-in */
    cancel: (input) => ipcRenderer.invoke('hub:cancel', input),
    /** @param {{id: string, token: string}} input */
    saveToken: (input) => ipcRenderer.invoke('hub:token', input),
    /** @param {{id: string, enabled: boolean}} input */
    setEnabled: (input) => ipcRenderer.invoke('hub:enable', input),
    /** @param {{id: string}} input */
    disconnect: (input) => ipcRenderer.invoke('hub:disconnect', input),
    /** @param {{name: string, url: string, token?: string}} input */
    addCustom: (input) => ipcRenderer.invoke('hub:custom-add', input),
    /** @param {{id: string}} input */
    removeCustom: (input) => ipcRenderer.invoke('hub:custom-remove', input),
    onChanged: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = () => callback();
      ipcRenderer.on('hub:changed', listener);
      return () => ipcRenderer.removeListener('hub:changed', listener);
    }
  },

  jobs: {
    /** @returns {Promise<{ok: boolean, data?: {sandboxAvailable: boolean, policy: object}}>} */
    info: () => ipcRenderer.invoke('jobs:info'),
    list: () => ipcRenderer.invoke('jobs:list'),
    /** @param {{id: string, from?: number}} input */
    output: (input) => ipcRenderer.invoke('jobs:output', input),
    /** @param {{id: string, text: string}} input */
    input: (input) => ipcRenderer.invoke('jobs:input', input),
    /** @param {{id: string}} input */
    stop: (input) => ipcRenderer.invoke('jobs:stop', input),
    onChanged: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, list) => callback(list);
      ipcRenderer.on('jobs:changed', listener);
      return () => ipcRenderer.removeListener('jobs:changed', listener);
    }
  },

  /**
   * What each reply changed in its folder (lib/checkpoints.cjs), by the reply's request id:
   * review a file as a diff, undo files (only while they are as the reply left them) or keep them.
   */
  checkpoints: {
    /** @param {{id: string}} input @returns {Promise<{ok: boolean, data?: {id: string, folderName: string, files: Array<object>}|null}>} */
    get: (input) => ipcRenderer.invoke('checkpoint:get', input),
    /** @param {{id: string, path: string}} input @returns {Promise<{ok: boolean, data?: {hunks: Array<object>, current: string}>}} */
    diff: (input) => ipcRenderer.invoke('checkpoint:diff', input),
    /** @param {{id: string, paths?: string[]}} input all changed files when paths is left out */
    undo: (input) => ipcRenderer.invoke('checkpoint:undo', input),
    /** @param {{id: string, paths?: string[]}} input */
    keep: (input) => ipcRenderer.invoke('checkpoint:keep', input),
    /** @param {{ids: string[]}} input forgets the changes of these replies */
    remove: (input) => ipcRenderer.invoke('checkpoint:remove', input)
  },
  replies: {
    /** A picture in the task's folder that a reply shows. @param {{folder: string, path: string}} input @returns {Promise<{ok: boolean, data?: {url: string, type: string, bytes: number}}>} */
    picture: (input) => ipcRenderer.invoke('reply:picture', input)
  },
  // --- Automations (main-process scheduler) ---
  /**
   * Automations run in the main process (lib/automations.cjs), also while no window is open. The
   * window edits them through the store; here it asks for Run now, sends the instructions runs
   * use, and hears about every run (the run's messages for its task included).
   */
  automations: {
    /**
     * For a window that just opened: the ids running now, whether runs fire without a window, the
     * saved automations, and the runs whose messages this window has not saved back yet.
     * @returns {Promise<{ok: boolean, data?: {running: string[], background: boolean, automations: Array<object>, runs: Array<{runId: string, task: object, messages: Array<object>}>}, error?: object}>}
     */
    state: () => ipcRenderer.invoke('automations:state'),

    /**
     * Runs one automation now; resolves when the run ended. The schedule stays as it is.
     * @param {{id: string}} input
     * @returns {Promise<{ok: boolean, data?: {status: 'success'|'error'|'skipped', message?: string, code?: string}, error?: object}>}
     */
    runNow: (input) => ipcRenderer.invoke('automations:run-now', input),

    /**
     * The instructions runs are sent with: the system prompt for each mode, temperature, reasoning.
     * @param {{systemPrompts: {working: string, coding: string}, temperature?: number, reasoning?: {thinking: boolean, effort: 'low'|'medium'|'high'}}} input
     * @returns {Promise<{ok: boolean, data?: {saved: boolean}, error?: object}>}
     */
    setContext: (input) => ipcRenderer.invoke('automations:context', input),

    /**
     * What changed: the saved automations, the ids running now, and after a run how it went and
     * the messages it added to its task.
     * @param {(change: {automations: Array<object>, running: string[], run?: {runId: string, task: object, messages: Array<object>}, finished?: {id: string, name: string, status: string, message?: string, code?: string, manual: boolean}}) => void} callback
     * @returns {() => void} unsubscribe
     */
    onChanged: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, change) => callback(change);
      ipcRenderer.on('automations:changed', listener);
      return () => ipcRenderer.removeListener('automations:changed', listener);
    }
  },

  // --- Git flow, worktrees and sessions ---
  /**
   * The user's own Git actions (lib/git-flow.cjs), with their Git identity, settings, credentials
   * and hooks; never tools the model can call. `folder` is a folder opened in ScaleMax (or a
   * task's worktree); paths must be among the changes Git lists.
   */
  // (What changes something also names its chat, `chat`: main refuses any other folder than that chat's own.)
  git: {
    /** @param {{folder: string}} input @returns {Promise<{ok: boolean, data?: {isRepo: boolean, branch?: string|null, detached?: boolean, upstream?: string|null, ahead?: number, behind?: number, files?: Array<{path: string, from?: string, index: string, worktree: string, kind: string, secret: boolean}>, conflicts?: number, operation?: string|null, identity?: {name: string, email: string}, remotes?: string[], worktree?: {linked: boolean, main: string|null}, stashes?: Array<{id: string, from: string|null, to: string, at: number}>}}>} */
    status: (input) => ipcRenderer.invoke('git:status', input),
    /** @param {{folder: string}} input @returns {Promise<{ok: boolean, data?: {current: string|null, detached: boolean, dirty: boolean, branches: Array<{name: string, upstream: string|null, usable: boolean}>}}>} */
    branches: (input) => ipcRenderer.invoke('git:branches', input),
    /**
     * A one-line conventional commit subject for the chosen files, from the current provider
     * (cancel with provider.cancel(requestId)), or from the file list without one.
     * @param {{folder: string, paths: string[], requestId?: string}} input
     * @returns {Promise<{ok: boolean, data?: {message: string, source: 'provider'|'files', model?: string, note?: string}}>}
     */
    suggestMessage: (input) => ipcRenderer.invoke('git:suggest-message', input),
    /** @param {{folder: string, paths: string[], message: string, branch?: string|null, skipHooks?: boolean}} input branch: a new branch to create first */
    commit: (input) => ipcRenderer.invoke('git:commit', input),
    /** @param {{folder: string}} input pushes the current branch (sets its upstream the first time; never forced) */
    push: (input) => ipcRenderer.invoke('git:push', input),
    /** @param {{folder: string}} input fast-forward only @returns {Promise<{ok: boolean, data?: {upstream: string, pulled: number|null, upToDate: boolean, ahead: number, behind: number}}>} */
    pull: (input) => ipcRenderer.invoke('git:pull', input),
    /** @param {{folder: string}} input a quiet `git fetch` (no prompts, 20 s at most) so ahead/behind are current @returns {Promise<{ok: boolean, data?: {fetched: boolean, at?: number, upstream: string|null, ahead: number, behind: number}}>} */
    fetch: (input) => ipcRenderer.invoke('git:fetch', input),
    /** @param {{folder: string, id: string}} input brings back changes Switch branch stashed (status().stashes) and drops that stash */
    restoreStash: (input) => ipcRenderer.invoke('git:stash-restore', input),
    /** @param {{folder: string, branch: string, stash?: boolean}} input refused with uncommitted changes unless stash */
    switchBranch: (input) => ipcRenderer.invoke('git:switch', input),
    /** @param {{folder: string, title: string, body?: string, base?: string|null, draft?: boolean}} input @returns {Promise<{ok: boolean, data?: {url: string, branch: string, pushed: boolean}}>} */
    createPr: (input) => ipcRenderer.invoke('git:pr-create', input)
  },

  /** A separate checkout per task in ScaleMax's data folder (git worktree), and what it can do. */
  worktrees: {
    /** @param {{folder: string, taskId: string, title: string}} input @returns {Promise<{ok: boolean, data?: {path: string, name: string, branch: string, base: string|null, mainRoot: string, mainName: string}}>} */
    create: (input) => ipcRenderer.invoke('worktree:create', input),
    /** @param {{folder: string, base?: string}} input @returns {Promise<{ok: boolean, data?: {branch: string, dirty: boolean, changed: number, unmerged: number|null}}>} */
    info: (input) => ipcRenderer.invoke('worktree:info', input),
    /** @param {{folder: string, base: string, into: string}} input merges the worktree's branch into base in the checkout it came from */
    merge: (input) => ipcRenderer.invoke('worktree:merge', input),
    /** @param {{folder: string, base?: string, force?: boolean}} input refused (WORKTREE_DIRTY / UNMERGED) until force; the branch is kept */
    remove: (input) => ipcRenderer.invoke('worktree:remove', input),
    /** @param {{folder: string}} input shows the worktree in the Finder */
    reveal: (input) => ipcRenderer.invoke('worktree:reveal', input)
  },

  /** Conversations as files. */
  sessions: {
    /** @param {{title: string, markdown: string}} input @returns {Promise<{ok: boolean, data?: {saved: boolean, name?: string}}>} save dialog */
    exportTranscript: (input) => ipcRenderer.invoke('session:export', input)
  },

  // --- Slash commands and hooks ---
  /**
   * Custom slash commands of a task folder and of the user (lib/slash-commands.cjs). The window
   * lists them and asks main for the prompt a command becomes; it never reads the files itself.
   */
  slash: {
    /** @param {{folder?: string}} input @returns {Promise<{ok: boolean, data?: {commands: Array<{name: string, description: string, argumentHint: string, source: 'project'|'user'}>}}>} */
    list: (input) => ipcRenderer.invoke('slash:list', input),
    /** @param {{folder?: string, name: string, arguments?: string}} input @returns {Promise<{ok: boolean, data?: {name: string, source: string, prompt: string}}>} */
    expand: (input) => ipcRenderer.invoke('slash:expand', input)
  },
  /**
   * Hooks (lib/hooks.cjs) of a task folder and of the user: list them per scope, allow a project's
   * hooks exactly as shown (by their hash) or take that back, switch one on or off.
   */
  hooks: {
    /** @param {{folder?: string}} input @returns {Promise<{ok: boolean, data?: {folder: object|null, scopes: Array<object>}}>} */
    list: (input) => ipcRenderer.invoke('hooks:list', input),
    /** @param {{folder: string, hash?: string, revoke?: boolean}} input */
    approve: (input) => ipcRenderer.invoke('hooks:approve', input),
    /** @param {{id: string, enabled: boolean}} input */
    setEnabled: (input) => ipcRenderer.invoke('hooks:set-enabled', input)
  },
  /**
   * Skills (lib/skills.cjs) of a task folder, of the user, built in and of enabled plugins, per
   * scope; switch one on or off.
   */
  skills: {
    /** @param {{folder?: string}} input @returns {Promise<{ok: boolean, data?: {folder: object|null, scopes: Array<object>, errors: string[]}}>} */
    list: (input) => ipcRenderer.invoke('skills:list', input),
    /** @param {{id: string, enabled: boolean}} input */
    setEnabled: (input) => ipcRenderer.invoke('skills:set-enabled', input)
  },
  /**
   * Plugins (lib/plugins.cjs): install from a folder (main opens the picker), a Git address or a
   * marketplace; update, remove, switch on or off; allow a plugin's hooks and add its MCP servers
   * exactly as shown (by their hash); marketplaces by address.
   */
  plugins: {
    /** @returns {Promise<{ok: boolean, data?: {plugins: Array<object>, marketplaces: Array<object>}}>} */
    list: () => ipcRenderer.invoke('plugins:list'),
    /** @param {{type: 'folder'} | {type: 'git', url: string} | {type: 'marketplace', marketplace: string, plugin: string}} input */
    install: (input) => ipcRenderer.invoke('plugins:install', input),
    /** @param {{name: string}} input */
    update: (input) => ipcRenderer.invoke('plugins:update', input),
    /** @param {{name: string}} input */
    remove: (input) => ipcRenderer.invoke('plugins:remove', input),
    /** @param {{name: string, enabled: boolean}} input */
    setEnabled: (input) => ipcRenderer.invoke('plugins:set-enabled', input),
    /** @param {{name: string, hash?: string, revoke?: boolean}} input */
    approveHooks: (input) => ipcRenderer.invoke('plugins:approve-hooks', input),
    /** @param {{name: string, hash: string}} input */
    addMcp: (input) => ipcRenderer.invoke('plugins:add-mcp', input),
    /** @param {{url: string}} input */
    addMarketplace: (input) => ipcRenderer.invoke('plugins:marketplace-add', input),
    /** @param {{id: string}} input */
    removeMarketplace: (input) => ipcRenderer.invoke('plugins:marketplace-remove', input),
    /** @param {{refresh?: boolean}} [input] */
    browse: (input) => ipcRenderer.invoke('plugins:marketplace-browse', input)
  },
  /** @-mentions of a folder ("@src/"), a web page ("@https://…") or a background command ("@job:j2"), as text. */
  mentions: {
    /** @param {{folder?: string, kind: 'folder'|'url'|'job', value: string}} input @returns {Promise<{ok: boolean, data?: {kind: string, label: string, text: string}}>} */
    resolve: (input) => ipcRenderer.invoke('mention:resolve', input)
  },

  /**
   * The ScaleMax Browser (lib/browser.cjs): the window the assistant drives. State:
   * { enabled, tabs, open }. Nothing about the pages themselves crosses the bridge.
   */
  browser: {
    get: () => ipcRenderer.invoke('browser:get'),
    show: () => ipcRenderer.invoke('browser:show'),
    /** @param {boolean} enabled "Let the assistant use the browser" */
    setEnabled: (enabled) => ipcRenderer.invoke('browser:set-enabled', enabled),
    /** Sign-ins, cookies, site data and the cache of the browser's own session. */
    clearData: () => ipcRenderer.invoke('browser:clear-data'),
    onChanged: (callback) => {
      if (typeof callback !== 'function') return () => {};
      const listener = (_event, state) => callback(state);
      ipcRenderer.on('browser:changed', listener);
      return () => ipcRenderer.removeListener('browser:changed', listener);
    }
  },

  /**
   * The virtual machine (lib/vm/service.cjs), Settings > Commands. State: { enabled, state,
   * ready, error, progress, folders, downloadBytes, available, driver }. Folder paths, commands and
   * the machine's files never cross the bridge.
   */
  vm: {
    status: () => ipcRenderer.invoke('vm:status'),
    /** @param {boolean} enabled "Run commands in a virtual machine" */
    setEnabled: (enabled) => ipcRenderer.invoke('vm:set-enabled', enabled),
    /** Downloads (checksum-verified) and starts it; progress comes through onChanged. */
    setup: () => ipcRenderer.invoke('vm:setup'),
    cancel: () => ipcRenderer.invoke('vm:cancel'),
    stop: () => ipcRenderer.invoke('vm:stop'),
    remove: () => ipcRenderer.invoke('vm:remove'),
    /** @param {(state: object) => void} callback @returns {() => void} */
    onChanged: (callback) => listen('vm:changed', callback),
    /** The first command with the switch on and no machine. @param {(state: object) => void} callback */
    onNeeded: (callback) => listen('vm:needed', callback)
  },

  /**
   * Long tasks (lib/background.cjs): replies that keep working while the window is closed. On
   * close, main asks the window to let go of its running replies (onDetach, answered with
   * detached); a window that opens attaches to the ones still running and follows them; main
   * says when one it saved has finished (onFinished), when a scheduled run starts streaming into
   * a task (onStarted), and which task a clicked notification is about (onFocus).
   */
  background: {
    /** @returns {Promise<{ok: boolean, data?: {replies: Array<{requestId: string, taskId: string, startedAt: number, seq: number, kind: string, events: Array<object>}>, approvals: Array<object>, focus?: string}>}> */
    attach: () => ipcRenderer.invoke('background:attach'),
    /** @param {{token: string, requestIds: string[]}} input */
    detached: (input) => ipcRenderer.invoke('background:detached', input),
    /** The attached replies this window shows (a reload of it stops only those). @param {{requestIds: string[]}} input */
    shown: (input) => ipcRenderer.invoke('background:shown', input),
    /** @param {(ask: {token: string, requestIds: string[]}) => void} callback @returns {() => void} */
    onDetach: (callback) => listen('background:detach', callback),
    /** @param {(event: {requestIds: string[]}) => void} callback @returns {() => void} */
    onUndetach: (callback) => listen('background:undetach', callback),
    /** The window took back the replies of a cancelled close. @param {{requestIds: string[]}} input */
    retaken: (input) => ipcRenderer.invoke('background:retaken', input),
    /** @param {(event: {requestId: string, taskId: string}) => void} callback @returns {() => void} */
    onFinished: (callback) => listen('background:finished', callback),
    /** @param {(event: {requestId: string, taskId: string, startedAt: number, kind: string}) => void} callback @returns {() => void} */
    onStarted: (callback) => listen('background:started', callback),
    /** @param {(event: {taskId: string}) => void} callback @returns {() => void} */
    onFocus: (callback) => listen('background:focus', callback)
  },

  /**
   * Questions main asks in the window's own sheet instead of a system message box
   * (lib/window-questions.cjs): leaving with unsaved work, quitting while replies work, keeping
   * replies working after the window closes, saving a download of the ScaleMax Browser. The page
   * shows the question (onQuestion), says so (shown) and sends the choice (answer); main may take
   * a question back (onCancel).
   */
  questions: {
    /** A question that came before the page subscribed is handed over now. @param {(ask: {token: string, question: object}) => void} callback */
    onQuestion: (callback) => {
      if (typeof callback !== 'function') return;
      questionHandler = callback;
      for (const ask of waitingQuestions.splice(0)) callback(ask);
    },
    /** @param {(event: {token: string}) => void} callback @returns {() => void} */
    onCancel: (callback) => listen('app:question-cancel', callback),
    /** @param {string} token */
    shown: (token) => ipcRenderer.invoke('app:question-shown', { token }),
    /** @param {string} token @param {'confirm' | 'other' | 'cancel'} choice */
    answer: (token, choice) => ipcRenderer.invoke('app:question-answer', { token, choice })
  },

  /** @returns {string} e.g. 'darwin' | 'win32' | 'linux' */
  getPlatform: () => process.platform
});

// Main's questions are kept until the page asks for them: one sent while the page was still
// starting is not lost (a new window opened only to ask "Quit?").
ipcRenderer.on('app:question', (_event, ask) => {
  if (questionHandler) questionHandler(ask);
  else if (waitingQuestions.length < 8) waitingQuestions.push(ask);
});
ipcRenderer.on('app:question-cancel', (_event, event) => {
  const index = waitingQuestions.findIndex((ask) => ask?.token === event?.token);
  if (index !== -1) waitingQuestions.splice(index, 1);
});

// One main-process message, for a callback; returns the unsubscribe.
function listen(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}
