// Types shared by the server and the web UI.

export const STAGE_IDS = ['brainstorm', 'plan', 'build', 'review', 'testing'] as const;
export type StageId = (typeof STAGE_IDS)[number];

export const COLUMNS = ['todo', ...STAGE_IDS, 'done'] as const;
export type Column = (typeof COLUMNS)[number];

export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export const MODEL_OPTIONS = [
  { id: 'claude-opus-5-5', label: 'Opus 5.5' },
  { id: 'claude-fable-5-2', label: 'Fable 5.2' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
  { id: 'claude-haiku-5-5', label: 'Haiku 5.5' },
] as const;

/**
 * What an agent may do in a stage.
 * - read-only: read/search the repo, read-only shell commands. No edits.
 * - edit:      read, edit, write, run shell commands inside the ticket's git worktree.
 */
export type ToolPolicy = 'read-only' | 'edit';

/**
 * How the ticket's image attachments (mockups, screenshots) reach the agent.
 * - attach: included in the agent's first message, so it always sees them
 * - files:  saved to disk; the agent is told the paths and opens them when relevant
 * - off:    not provided
 */
export type ImageMode = 'attach' | 'files' | 'off';
export const IMAGE_MODES: { id: ImageMode; label: string }[] = [
  { id: 'attach', label: 'Show to the agent' },
  { id: 'files', label: 'Save as files it can open' },
  { id: 'off', label: 'Off' },
];

export interface StageDef {
  id: StageId;
  title: string;
  model: string;
  effort: Effort;
  skills: string[];
  tools: ToolPolicy;
  /** Ticket images for this stage (default: attach for read-only stages, files for edit stages). */
  images?: ImageMode;
  /** Instructions appended to the Claude Code system prompt for this stage. */
  instructions: string;
}

/** A user's changes to a stage's defaults, made in the dashboard. */
export type StageEdit = Partial<Pick<StageDef, 'model' | 'effort' | 'skills' | 'instructions' | 'images'>>;

export interface StagesResponse {
  stages: StageDef[];
  /** Team defaults from stages.config.json, for "Reset to default". */
  defaults: StageDef[];
  customized: StageId[];
}

/** Per-card changes to a stage's defaults, set from the card drawer. */
export interface StageOverride {
  model?: string;
  effort?: Effort;
  skills?: string[];
  extraInstructions?: string;
}

export type RunStatus = 'idle' | 'running' | 'paused' | 'done' | 'failed' | 'cancelled';

/** A stage whose agent session is still open (running or paused). */
export const isActiveStatus = (s?: RunStatus) => s === 'running' || s === 'paused';

export interface StageRun {
  stage: StageId;
  status: RunStatus;
  model: string;
  effort: Effort;
  skills: string[];
  sessionId?: string;
  startedAt: string;
  endedAt?: string;
  costUsd?: number;
  turns?: number;
  error?: string;
  hasOutput?: boolean;
  /** How many times this run was resumed after Flowboard restarted. */
  resumes?: number;
  /** A question the agent asked mid-run and is waiting on (AskUserQuestion). */
  question?: PendingQuestion;
  /** The agent's closing STATUS line, e.g. { code: 'NEEDS_INPUT', detail: 'Which API version?' }. */
  verdict?: Verdict;
  /** The last follow-up was answered without changing the output or verdict (a question, or something the stage can't do). */
  replyOnly?: boolean;
}

/** What "Push to PR" would do, shown to the user before they confirm. */
export interface PushPreview {
  branch: string;
  prUrl: string;
  /** Files that get committed first. */
  uncommitted: string[];
  /** Commits the push adds ("abc1234 subject"), newest first. */
  ahead: string[];
  /** Commits on GitHub the local branch no longer has (after an amend or rebase): the push replaces them. */
  replaced: string[];
  /** GitHub's copy of the branch when checked; pass it back to push, so nothing unseen gets overwritten. */
  remote: string | null;
}

export interface QuestionItem {
  question: string;
  header?: string;
  options: { label: string; description?: string }[];
  multiSelect: boolean;
}

export interface PendingQuestion {
  id: string;
  stage: StageId;
  items: QuestionItem[];
  /** Answers given so far, keyed by question text. */
  answers: Record<string, string>;
  askedAt: string;
}

export type VerdictCode = 'READY' | 'NEEDS_INPUT' | 'TESTS_FAILING' | 'APPROVED' | 'CHANGES_REQUESTED' | 'PASSED' | 'FAILED';
export interface Verdict {
  code: VerdictCode;
  detail?: string;
}

/** YOLO: stages advance automatically until done or a checkpoint stops them. */
export interface PipelineState {
  state: 'idle' | 'queued' | 'running' | 'stopped' | 'finished';
  /** Why it stopped / what it's waiting for. */
  reason?: string;
  /** Stage to start when a queued pipeline gets a slot. */
  nextStage?: StageId;
  fixRounds: number;
  buildRetries: number;
  /** Estimated spend of this pipeline run (API prices). */
  spentUsd: number;
  startedAt?: string;
}

export interface YoloSettings {
  /** YOLO for cards that haven't set their own switch. */
  defaultOn: boolean;
  /** How many YOLO tickets may run at once; others wait in a queue. */
  maxConcurrent: number;
  /** Build ↔ Review fix rounds before stopping for you. */
  maxFixRounds: number;
  /** Stop when a ticket's estimated cost passes this (USD). 0 = no cap. */
  costCapUsd: number;
}

export interface Ticket {
  key: string;
  projectKey: string;
  summary: string;
  status: string;
  statusCategory: string;
  issueType: string;
  priority?: string;
  assignee?: string;
  updated: string;
  url: string;
}

export interface TicketDetail extends Ticket {
  description: string;
  environment?: string;
  labels: string[];
  reporter?: string;
  created?: string;
  dueDate?: string;
  resolution?: string;
  components: string[];
  fixVersions: string[];
  affectsVersions: string[];
  parent?: { key: string; summary: string; issueType?: string; url: string };
  subtasks: { key: string; summary: string; status: string; url: string }[];
  links: { relation: string; key: string; summary: string; status: string; url: string }[];
  attachments: {
    id: string;
    filename: string;
    size: number;
    mimeType: string;
    /** Link to the file in Jira (needs a Jira sign-in in the browser). */
    url: string;
    author?: string;
    created?: string;
  }[];
  comments: { author: string; created: string; body: string }[];
  /** Custom fields with readable values (Sprint, Story points, Acceptance criteria, …). */
  extraFields: { name: string; value: string }[];
}

export interface Card {
  key: string;
  ticket: Ticket;
  column: Column;
  overrides: Partial<Record<StageId, StageOverride>>;
  runs: Partial<Record<StageId, StageRun>>;
  repoPath?: string;
  worktreePath?: string;
  branch?: string;
  baseBranch?: string;
  prUrl?: string;
  /** Last known PR state from GitHub. */
  prState?: 'DRAFT' | 'OPEN' | 'MERGED' | 'CLOSED';
  mergedAt?: string;
  /** Set when the worktree and local branch were removed after the merge. */
  cleanedUpAt?: string;
  /** Why an automatic cleanup was skipped (e.g. uncommitted changes). */
  cleanupNote?: string;
  /** Per-card YOLO switch; undefined = follow the global default. */
  yolo?: boolean;
  pipeline?: PipelineState;
  updatedAt: string;
}

export interface LogEvent {
  ts: string;
  kind: 'system' | 'text' | 'tool' | 'tool_result' | 'error' | 'result' | 'user';
  text: string;
  isError?: boolean;
}

export interface SkillInfo {
  name: string;
  description?: string;
  source: string;
}

/** Settings as the UI sees them: secrets are never sent back, only whether they are set. */
export interface TelegramNotify {
  /** A stage finished (with buttons to move on). */
  stageDone: boolean;
  /** An agent ended with a question (reply to answer). */
  needsInput: boolean;
  /** A stage failed. */
  failures: boolean;
  /** YOLO stopped or finished. */
  yolo: boolean;
  /** A PR was merged and cleaned up. */
  prMerged: boolean;
  /** Claude plan usage passed 80% of a window. */
  usage: boolean;
}

export interface TelegramPublic {
  tokenSet: boolean;
  botUsername?: string;
  paired: boolean;
  chatName?: string;
  /** Shown in Settings until a chat is paired. */
  pairingCode?: string;
  notify: TelegramNotify;
  /** Include output snippets and ticket text in messages (they pass through Telegram's servers). */
  includeDetails: boolean;
}

export interface PublicSettings {
  jira: { site: string; email: string; jql: string; tokenSet: boolean; connectedAs?: string };
  anthropicKeySet: boolean;
  repos: Record<string, string>;
  baseBranch: string;
  branchPrefix: string;
  /** Remove the worktree and local branch once the ticket's PR is merged. */
  autoCleanup: boolean;
  /** Agents may ask questions mid-run and wait for the answer. */
  askQuestions: boolean;
  /** Keep the computer from sleeping on its own while Flowboard runs (the screen may still turn off). */
  keepAwake: { on: boolean; supported: boolean; active: boolean };
  yolo: YoloSettings;
  telegram: TelegramPublic;
}

export interface SettingsPatch {
  jira?: { site?: string; email?: string; jql?: string; token?: string };
  anthropicApiKey?: string;
  clearAnthropicKey?: boolean;
  repos?: Record<string, string>;
  baseBranch?: string;
  branchPrefix?: string;
  autoCleanup?: boolean;
  askQuestions?: boolean;
  keepAwake?: boolean;
  yolo?: Partial<YoloSettings>;
  telegram?: { notify?: Partial<TelegramNotify>; includeDetails?: boolean };
}

export interface HealthStatus {
  jira: { ok: boolean; detail: string };
  github: { ok: boolean; detail: string };
  anthropic: { ok: boolean; detail: string };
}

export interface RepoCandidates {
  /** The folder Flowboard lives in; its siblings are offered as repositories. */
  parent: string;
  folders: { name: string; path: string; isGit: boolean }[];
  /** Project keys from the Jira tickets loaded so far. */
  projectKeys: string[];
}

export interface GhLoginState {
  status: 'idle' | 'starting' | 'waiting' | 'done' | 'failed';
  code?: string;
  url?: string;
  /** gh already put the code on the clipboard. */
  copied?: boolean;
  login?: string;
  error?: string;
}

// ---------- usage ----------
export interface PlanWindow {
  /** 'five_hour' | 'seven_day' | 'seven_day_opus' | … */
  type: string;
  /** 0–1 share of the window's limit used. */
  utilization: number;
  resetsAt?: string;
  status?: 'allowed' | 'allowed_warning' | 'rejected';
}

export interface UsageTotals {
  runs: number;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  byModel: Record<string, { costUsd: number; inputTokens: number; outputTokens: number }>;
}

export interface UsageSummary {
  /** 'apiKey' = billed per use, no plan windows; 'plan' = Claude subscription. */
  billing: 'apiKey' | 'plan';
  subscriptionType?: string;
  /** Latest plan limit windows reported by Claude (covers all your Claude usage, not only Flowboard). */
  windows: PlanWindow[];
  windowsSeenAt?: string;
  /** Flowboard's own usage. */
  today: UsageTotals;
  last7Days: UsageTotals;
}

/** One message in the Telegram conversation, as Flowboard recorded it. */
export interface TelegramHistoryEntry {
  id: string;
  at: string;
  from: 'you' | 'bot';
  text: string;
  /** Bot messages use Telegram HTML (only <b> and <i>; everything else is escaped). */
  html?: boolean;
  /** Buttons the bot attached. */
  buttons?: { text: string; data?: string; url?: string }[];
  /** 'button' = you tapped a button. */
  kind?: 'message' | 'button';
}

/**
 * A plain-language Telegram message being answered: a short Claude agent with Flowboard's actions
 * as its only tools. Shown in the Agents bar while it works and for a few seconds after.
 */
export interface ChatRun {
  id: string;
  source: 'telegram';
  /** The message it is answering. */
  prompt: string;
  model: string;
  effort: Effort;
  status: Extract<RunStatus, 'running' | 'done' | 'failed' | 'cancelled'>;
  startedAt: string;
  endedAt?: string;
  log: LogEvent[];
}

/** CPU and memory used by one agent: its Claude process plus everything it started (builds, tests…). */
export interface AgentUsage {
  /** `KEY:stage`, `chat:<id>` or `other`. Stable while the agent runs, so its line keeps its color. */
  id: string;
  label: string;
  /** Percent of one core (200 = two cores busy), like Activity Monitor. */
  cpu: number;
  /** Bytes of RAM. */
  mem: number;
}

/** One reading of this computer, taken every few seconds. Null where the OS doesn't tell us. */
export interface StatsSample {
  /** Epoch ms. */
  t: number;
  /** Percent of all cores together, 0–100. */
  cpu: number;
  /** Per core, 0–100. */
  cores: number[];
  /** Bytes. `used` counts what Activity Monitor calls Memory Used (app + wired + compressed). */
  mem: { used: number; total: number };
  /** macOS memory pressure: whether RAM is actually short. */
  pressure: 'normal' | 'warning' | 'critical' | null;
  swap: { used: number; total: number } | null;
  /** Percent, 0–100. */
  gpu: number | null;
  /** Bytes per second over Wi-Fi and Ethernet. */
  net: { down: number; up: number } | null;
  agents: AgentUsage[];
}

/** Things that change slowly, refreshed every 30 seconds. */
export interface SystemInfo {
  chip: string;
  cores: number;
  /** Seconds since the computer started. */
  uptime: number;
  power: { source: 'ac' | 'battery'; battery?: number; charging?: boolean } | null;
  /** Whether macOS is slowing the CPU down because of heat. */
  throttle: { slowed: boolean; cpuLimit?: number } | null;
  disks: { name: string; mount: string; total: number; free: number }[];
}

export interface StatsResponse {
  intervalMs: number;
  info: SystemInfo;
  samples: StatsSample[];
}

export type ServerEvent =
  | { type: 'stats'; sample: StatsSample; info?: SystemInfo }
  | { type: 'chatRun'; run: ChatRun }
  | { type: 'chatRunRemoved'; id: string }
  | { type: 'telegramMessage'; message: TelegramHistoryEntry }
  | { type: 'telegram'; telegram: TelegramPublic }
  | { type: 'usage'; usage: UsageSummary }
  | { type: 'card'; card: Card }
  | { type: 'stages'; stages: StageDef[] }
  | { type: 'log'; key: string; stage: StageId; event: LogEvent };
