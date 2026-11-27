// Local persistence: everything lives under .flowboard/ (gitignored).
//   settings.json            credentials and repo mapping (mode 600)
//   state.json               cards and their stage runs
//   runs/<KEY>/<stage>.md    stage outputs (editable from the UI)
//   runs/<KEY>/<stage>.jsonl stage logs
//   worktrees/<KEY>/         git worktrees for build/review
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type {
  Card, ImageMode, LogEvent, PublicSettings, TelegramNotify, TelegramPublic, ServerEvent, SettingsPatch, StageDef, StageEdit, StageId, Ticket, YoloSettings,
} from '../shared/types.ts';
import { STAGE_IDS } from '../shared/types.ts';
import { isKeepingAwake, keepAwakeSupported } from './keep-awake.ts';

export const ROOT = path.resolve(import.meta.dirname, '..');

// Optional .env next to package.json (works on every Node 22 and OS, no CLI flag needed).
try {
  process.loadEnvFile(path.join(ROOT, '.env'));
} catch {
  /* no .env: settings come from the Settings page */
}

export const DATA_DIR = path.resolve(process.env.FLOWBOARD_DATA_DIR ?? path.join(ROOT, '.flowboard'));
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const STAGES_FILE = path.join(ROOT, 'stages.config.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file: string, data: unknown, mode?: number) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

// ---------- events ----------
export const bus = new EventEmitter();
bus.setMaxListeners(100);
export function emit(event: ServerEvent) {
  bus.emit('event', event);
}

// ---------- settings ----------
export interface Settings {
  jira: { site: string; email: string; token: string; jql: string; connectedAs?: string };
  anthropicApiKey: string;
  repos: Record<string, string>;
  baseBranch: string;
  branchPrefix: string;
  autoCleanup: boolean;
  askQuestions: boolean;
  /** Keep the Mac from sleeping on its own while Flowboard runs. */
  keepAwake: boolean;
  yolo: YoloSettings;
  telegram: TelegramSettings;
}

export interface TelegramSettings {
  botToken: string;
  botUsername?: string;
  chatId?: number;
  chatName?: string;
  pairingCode?: string;
  notify: TelegramNotify;
  includeDetails: boolean;
}

const DEFAULT_TELEGRAM: TelegramSettings = {
  botToken: '',
  notify: { stageDone: true, needsInput: true, failures: true, yolo: true, prMerged: true, usage: true },
  includeDetails: true,
};

export const DEFAULT_YOLO: YoloSettings = { defaultOn: false, maxConcurrent: 1, maxFixRounds: 2, costCapUsd: 0 };

const DEFAULT_JQL = 'assignee = currentUser() AND statusCategory != Done ORDER BY updated DESC';

export function getSettings(): Settings {
  const s = readJson<Partial<Settings>>(SETTINGS_FILE, {});
  // Environment variables (from .env or the shell) fill anything not set in the UI.
  const env = process.env;
  return {
    jira: {
      site: s.jira?.site || env.JIRA_SITE || '',
      email: s.jira?.email || env.JIRA_EMAIL || '',
      token: s.jira?.token || env.JIRA_API_TOKEN || '',
      jql: s.jira?.jql || env.JIRA_JQL || DEFAULT_JQL,
      connectedAs: s.jira?.connectedAs,
    },
    anthropicApiKey: s.anthropicApiKey || env.ANTHROPIC_API_KEY || '',
    repos: s.repos ?? {},
    baseBranch: s.baseBranch ?? '',
    branchPrefix: s.branchPrefix ?? '',
    autoCleanup: s.autoCleanup ?? true,
    askQuestions: s.askQuestions ?? true,
    keepAwake: s.keepAwake ?? false,
    telegram: { ...DEFAULT_TELEGRAM, ...s.telegram, notify: { ...DEFAULT_TELEGRAM.notify, ...s.telegram?.notify } },
    yolo: { ...DEFAULT_YOLO, ...s.yolo },
  };
}

export function getPublicSettings(): PublicSettings {
  const s = getSettings();
  return {
    jira: { site: s.jira.site, email: s.jira.email, jql: s.jira.jql, tokenSet: !!s.jira.token, connectedAs: s.jira.connectedAs },
    anthropicKeySet: !!s.anthropicApiKey,
    repos: s.repos,
    baseBranch: s.baseBranch,
    branchPrefix: s.branchPrefix,
    autoCleanup: s.autoCleanup,
    askQuestions: s.askQuestions,
    keepAwake: { on: s.keepAwake, supported: keepAwakeSupported, active: isKeepingAwake() },
    yolo: s.yolo,
    telegram: telegramPublic(s.telegram),
  };
}

export function telegramPublic(t: TelegramSettings = getSettings().telegram): TelegramPublic {
  return {
    tokenSet: !!t.botToken,
    botUsername: t.botUsername,
    paired: !!t.chatId,
    chatName: t.chatName,
    pairingCode: t.chatId ? undefined : t.pairingCode,
    notify: t.notify,
    includeDetails: t.includeDetails,
  };
}

/** Merges into the saved Telegram settings (token, pairing…) and tells open dashboards. */
export function saveTelegram(patch: Partial<TelegramSettings>) {
  const current = readJson<Partial<Settings>>(SETTINGS_FILE, {});
  const next = { ...DEFAULT_TELEGRAM, ...current.telegram, ...patch };
  next.notify = { ...DEFAULT_TELEGRAM.notify, ...current.telegram?.notify, ...patch.notify };
  for (const k of Object.keys(next) as (keyof TelegramSettings)[]) if (next[k] === undefined) delete next[k];
  current.telegram = next;
  writeJsonAtomic(SETTINGS_FILE, current, 0o600);
  emit({ type: 'telegram', telegram: telegramPublic(getSettings().telegram) });
}

export function updateSettings(patch: SettingsPatch) {
  const current = readJson<Partial<Settings>>(SETTINGS_FILE, {});
  const next: Partial<Settings> = { ...current };
  if (patch.jira) {
    const j = { site: '', email: '', token: '', jql: '', ...current.jira };
    if (patch.jira.site !== undefined) j.site = patch.jira.site.trim();
    if (patch.jira.email !== undefined) j.email = patch.jira.email.trim();
    if (patch.jira.jql !== undefined) j.jql = patch.jira.jql.trim();
    // Empty secret fields mean "keep the existing value".
    if (patch.jira.token) j.token = patch.jira.token.trim();
    next.jira = j;
  }
  if (patch.anthropicApiKey) next.anthropicApiKey = patch.anthropicApiKey.trim();
  if (patch.clearAnthropicKey) delete next.anthropicApiKey;
  if (patch.repos) {
    next.repos = Object.fromEntries(
      Object.entries(patch.repos)
        .map(([k, v]) => [k.trim().toUpperCase(), v.trim()])
        .filter(([k, v]) => k && v),
    );
  }
  if (patch.baseBranch !== undefined) next.baseBranch = patch.baseBranch.trim();
  if (patch.branchPrefix !== undefined) next.branchPrefix = patch.branchPrefix.trim();
  if (patch.autoCleanup !== undefined) next.autoCleanup = !!patch.autoCleanup;
  if (patch.askQuestions !== undefined) next.askQuestions = !!patch.askQuestions;
  if (patch.keepAwake !== undefined) next.keepAwake = !!patch.keepAwake;
  if (patch.telegram) {
    const cur = { ...DEFAULT_TELEGRAM, ...current.telegram };
    next.telegram = {
      ...cur,
      notify: { ...DEFAULT_TELEGRAM.notify, ...cur.notify, ...patch.telegram.notify },
      includeDetails: patch.telegram.includeDetails ?? cur.includeDetails,
    };
  }
  if (patch.yolo) {
    const y = { ...DEFAULT_YOLO, ...current.yolo, ...patch.yolo };
    next.yolo = {
      defaultOn: !!y.defaultOn,
      maxConcurrent: Math.max(1, Math.min(10, Math.round(Number(y.maxConcurrent) || 1))),
      maxFixRounds: Math.max(0, Math.min(5, Math.round(Number(y.maxFixRounds) || 0))),
      costCapUsd: Math.max(0, Number(y.costCapUsd) || 0),
    };
  }
  writeJsonAtomic(SETTINGS_FILE, next, 0o600);
  fs.chmodSync(SETTINGS_FILE, 0o600);
}

/** Saves Jira credentials that have already been verified. */
export function saveJiraConnection(c: { site: string; email: string; token: string; connectedAs: string }) {
  const current = readJson<Partial<Settings>>(SETTINGS_FILE, {});
  current.jira = { jql: current.jira?.jql ?? '', ...c };
  writeJsonAtomic(SETTINGS_FILE, current, 0o600);
}

export function clearJiraConnection() {
  const current = readJson<Partial<Settings>>(SETTINGS_FILE, {});
  if (current.jira) {
    current.jira.token = '';
    delete current.jira.connectedAs;
  }
  writeJsonAtomic(SETTINGS_FILE, current, 0o600);
}

// ---------- stages ----------
// stages.config.json = team defaults (committed). .flowboard/stages.local.json = this user's changes from the UI.
const LOCAL_STAGES_FILE = path.join(DATA_DIR, 'stages.local.json');
type LocalStages = Partial<Record<StageId, StageEdit>>;

export function getDefaultStages(): StageDef[] {
  const raw = readJson<{ stages?: StageDef[] }>(STAGES_FILE, {});
  const stages = (raw.stages ?? []).filter((s) => (STAGE_IDS as readonly string[]).includes(s.id));
  if (stages.length !== STAGE_IDS.length) {
    throw new Error(`stages.config.json must define all stages: ${STAGE_IDS.join(', ')}`);
  }
  return STAGE_IDS.map((id) => stages.find((s) => s.id === id)!);
}

export function getStages(): StageDef[] {
  const local = readJson<LocalStages>(LOCAL_STAGES_FILE, {});
  return getDefaultStages().map((s) => {
    const merged = { ...s, ...local[s.id] };
    return { ...merged, images: imageModeOf(merged) };
  });
}

/** Read-only stages (planning) see images by default; edit stages get them as files to open when needed. */
export function imageModeOf(stage: Pick<StageDef, 'images' | 'tools'>): ImageMode {
  return stage.images ?? (stage.tools === 'read-only' ? 'attach' : 'files');
}

export function getCustomizedStageIds(): StageId[] {
  const local = readJson<LocalStages>(LOCAL_STAGES_FILE, {});
  return STAGE_IDS.filter((id) => local[id] && Object.keys(local[id]!).length > 0);
}

/** Saves a stage edit; fields equal to the team default are dropped so defaults keep flowing through. */
export function updateStage(id: StageId, edit: StageEdit) {
  const base = getDefaultStages().find((s) => s.id === id)!;
  const local = readJson<LocalStages>(LOCAL_STAGES_FILE, {});
  const merged: StageEdit = { ...local[id], ...edit };
  const cleaned: StageEdit = {};
  if (merged.model && merged.model !== base.model) cleaned.model = merged.model;
  if (merged.effort && merged.effort !== base.effort) cleaned.effort = merged.effort;
  if (merged.skills && JSON.stringify(merged.skills) !== JSON.stringify(base.skills)) cleaned.skills = merged.skills;
  if (merged.instructions?.trim() && merged.instructions !== base.instructions) cleaned.instructions = merged.instructions;
  if (merged.images && merged.images !== imageModeOf(base)) cleaned.images = merged.images;
  if (Object.keys(cleaned).length) local[id] = cleaned;
  else delete local[id];
  writeJsonAtomic(LOCAL_STAGES_FILE, local);
  emit({ type: 'stages', stages: getStages() });
}

export function resetStage(id: StageId) {
  const local = readJson<LocalStages>(LOCAL_STAGES_FILE, {});
  delete local[id];
  writeJsonAtomic(LOCAL_STAGES_FILE, local);
  emit({ type: 'stages', stages: getStages() });
}

// ---------- cards ----------
interface State {
  cards: Record<string, Card>;
  knownSkills: string[];
}
let state: State = readJson<State>(STATE_FILE, { cards: {}, knownSkills: [] });
state.knownSkills ??= [];

// Runs that were running when the server stopped. Their sessions are saved by Claude Code, so the
// runner resumes them shortly after startup (resumeInterruptedRuns). Paused runs simply stay paused:
// Resume / Send / Stop pick them up from their saved session.
export const interruptedAtStartup: { key: string; stage: StageId }[] = [];
for (const card of Object.values(state.cards)) {
  for (const [stage, run] of Object.entries(card.runs)) {
    if (run?.question) delete run.question; // nobody is waiting on it anymore; a resumed run asks again
    if (run?.status === 'running') interruptedAtStartup.push({ key: card.key, stage: stage as StageId });
  }
}

function saveState() {
  writeJsonAtomic(STATE_FILE, state);
}

export function listCards(): Card[] {
  return Object.values(state.cards);
}

export function getCard(key: string): Card | undefined {
  return state.cards[key];
}

export function ensureCard(ticket: Ticket): Card {
  let card = state.cards[ticket.key];
  if (!card) {
    card = { key: ticket.key, ticket, column: 'todo', overrides: {}, runs: {}, updatedAt: new Date().toISOString() };
    state.cards[ticket.key] = card;
    saveState();
  }
  return card;
}

/** Applies a mutation, persists, and notifies connected browsers. */
export function updateCard(key: string, mutate: (card: Card) => void): Card {
  const card = state.cards[key];
  if (!card) throw new Error(`Unknown card ${key}`);
  mutate(card);
  card.updatedAt = new Date().toISOString();
  saveState();
  emit({ type: 'card', card });
  return card;
}

/** Refreshes cached ticket fields from Jira without touching workflow state. */
export function syncTickets(tickets: Ticket[]) {
  let changed = false;
  for (const t of tickets) {
    const card = state.cards[t.key];
    if (card && JSON.stringify(card.ticket) !== JSON.stringify(t)) {
      card.ticket = t;
      changed = true;
    }
  }
  if (changed) saveState();
}

export function getKnownSkills(): string[] {
  return state.knownSkills;
}

export function addKnownSkills(names: string[]) {
  const merged = [...new Set([...state.knownSkills, ...names])].sort();
  if (merged.length !== state.knownSkills.length) {
    state.knownSkills = merged;
    saveState();
  }
}

// ---------- run files ----------
export function runDir(key: string) {
  const dir = path.join(DATA_DIR, 'runs', key);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function worktreeDir(key: string) {
  return path.join(DATA_DIR, 'worktrees', key);
}

export function readOutput(key: string, stage: StageId): string | null {
  try {
    return fs.readFileSync(path.join(runDir(key), `${stage}.md`), 'utf8');
  } catch {
    return null;
  }
}

export function writeOutput(key: string, stage: StageId, text: string) {
  fs.writeFileSync(path.join(runDir(key), `${stage}.md`), text);
}

export function resetLog(key: string, stage: StageId) {
  fs.writeFileSync(path.join(runDir(key), `${stage}.jsonl`), '');
}

export function appendLog(key: string, stage: StageId, event: LogEvent) {
  fs.appendFileSync(path.join(runDir(key), `${stage}.jsonl`), JSON.stringify(event) + '\n');
  emit({ type: 'log', key, stage, event });
}

export function readLog(key: string, stage: StageId): LogEvent[] {
  try {
    return fs
      .readFileSync(path.join(runDir(key), `${stage}.jsonl`), 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as LogEvent);
  } catch {
    return [];
  }
}
