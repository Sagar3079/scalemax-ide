// Types for @scalemax/ide-sdk (hand-written; the package has no build step).

/** Only for scripts from before ScaleMax Code was one agent. */
export type Product = 'code' | 'cowork';
export type Permission = 'plan' | 'basic' | 'bypass';
export type ApprovalDecision = 'once' | 'request' | 'deny';

export interface Usage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
}

export interface Cost {
  /** 'priced' when the provider published prices for every round; else 'unpriced', 'incomplete' or 'unreported'. */
  status: 'priced' | 'unpriced' | 'incomplete' | 'unreported';
  usd?: number;
  nanoUsd?: number;
  /** What the same tokens cost at the model maker's own API price, when that is known. */
  officialUsd?: number;
  currency?: string;
}

export interface ChangedFile {
  /** Project-relative, with forward slashes. */
  path: string;
  kind: 'created' | 'modified';
  added: number;
  removed: number;
  /** Someone else changed the file too while the reply ran. */
  mixed?: true;
}

export interface SystemMessage {
  type: 'system';
  subtype: 'init';
  session: string;
  cwd: string;
  product: Product;
  /** Only for older scripts: 'coding' for product 'code', 'working' for 'cowork'. */
  mode: 'coding' | 'working';
  permission: Permission;
  model: string;
  mcp: boolean;
  version: string;
}

export interface AssistantDeltaMessage {
  type: 'assistant_delta';
  turn: number;
  /** A reply may call the model several times (rounds around tool calls). */
  round: number;
  kind: 'text' | 'reasoning';
  text: string;
  /** `text` replaces everything this round said so far (a name repair or a retried round). */
  replace?: true;
}

export interface StepMessage {
  type: 'step';
  turn: number;
  phase: 'approval' | 'started' | 'output' | 'done' | 'todos';
  callId?: string;
  title?: string;
  server?: string;
  tool?: string;
  /** phase 'output': what a command printed since the last message. */
  text?: string;
  /** phase 'done'. */
  ok?: boolean;
  /** phase 'done', a call that was not run on purpose. */
  outcome?: 'denied' | 'plan' | 'hook' | 'unattended' | 'blocked';
  /** phase 'todos'. */
  items?: Array<{ content: string; status: string }>;
}

export interface ApprovalRequestMessage {
  type: 'approval_request';
  turn?: number;
  id: string;
  server: string;
  serverId: string;
  tool: string;
  readOnly: boolean;
  /** The call's arguments as JSON text (at most 4 KB). */
  arguments: string;
  /** Why this call always asks: 'unsandboxed', 'egress', 'private', 'hooks-config', 'required', … */
  reason?: string;
  /** reason 'egress': the site the call would send data to. */
  host?: string;
  /** The call comes from a subagent with this description. */
  subagent?: string;
}

export interface ResultMessage {
  type: 'result';
  turn: number;
  session: string;
  subtype: 'success' | 'stopped';
  text: string;
  model: string;
  usage: Usage | null;
  cost: Cost | null;
  changedFiles: ChangedFile[];
  /** The id the app recorded this reply's changes under. */
  checkpoint?: string;
  steps?: number;
  durationMs: number;
  /** The reply ran in Plan permission. */
  plan?: true;
}

export interface ErrorMessage {
  type: 'error';
  turn?: number;
  /** The run ends (bad arguments, no provider, …). With neither turn nor fatal, one input line was refused. */
  fatal?: true;
  code: string;
  message: string;
}

export type Message = SystemMessage | AssistantDeltaMessage | StepMessage | ApprovalRequestMessage | ResultMessage | ErrorMessage;

export type ApprovalAnswer = ApprovalDecision | boolean | { decision: ApprovalDecision } | null | undefined;

export interface QueryOptions {
  /** One message, or the messages of a conversation (each starts a turn once the one before ended). */
  prompt: string | Iterable<string | { text: string }> | AsyncIterable<string | { text: string }>;
  /** The project folder. Default: process.cwd(). */
  cwd?: string;
  /** Default 'code'. Only for older scripts; 'cowork' also offers the clipboard and opening files in other apps. */
  product?: Product;
  /** Default 'basic'. */
  permission?: Permission;
  /** Required with permission 'bypass'. */
  allowBypass?: boolean;
  /** A chat model of the provider that is active in the app. */
  model?: string;
  /** Tool rounds per reply, 1 to 64. */
  maxRounds?: number;
  /** false: offer no tools of saved MCP servers. */
  mcp?: boolean;
  /**
   * Answers a tool call that needs approval. Without it such calls are denied as unattended.
   * true = 'once'; 'request' allows it for the rest of the reply; anything else, or a throw, denies.
   */
  onApproval?: (request: ApprovalRequestMessage) => ApprovalAnswer | Promise<ApprovalAnswer>;
  /** Aborting stops the reply in progress and ends the run. */
  signal?: AbortSignal;
  /** The app to start (an executable, a macOS .app bundle, or a .js/.cjs/.mjs script run with Node). Default: SCALEMAX_IDE_PATH, then the installed app. */
  appPath?: string;
  /** Extra environment variables for the app. */
  env?: Record<string, string>;
}

export interface Query extends AsyncIterableIterator<Message> {
  /** Stops the reply in progress; the iterator then ends. */
  stop(): void;
}

export class ScaleMaxIdeError extends Error {
  code: 'APP_NOT_FOUND' | 'APP_START_FAILED' | 'ABORTED' | string;
}

export function query(options: QueryOptions): Query;

export function findApp(options?: {
  appPath?: string;
  env?: Record<string, string | undefined>;
  platform?: string;
  home?: string;
  exists?: (file: string) => boolean;
}): string | null;

export function appCandidates(options?: { platform?: string; env?: Record<string, string | undefined>; home?: string }): string[];

export function headlessArgs(options: QueryOptions, interactive: boolean): string[];

declare const sdk: {
  query: typeof query;
  findApp: typeof findApp;
  appCandidates: typeof appCandidates;
  headlessArgs: typeof headlessArgs;
  ScaleMaxIdeError: typeof ScaleMaxIdeError;
};
export default sdk;
