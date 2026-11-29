import type {
  Card, ChatRun, Column, GhLoginState, HealthStatus, LogEvent, PublicSettings, PushPreview, RepoCandidates, StageEdit, StagesResponse, TelegramHistoryEntry, TelegramPublic, TicketDetail, UsageSummary, ServerEvent, SettingsPatch, SkillInfo, StageDef, StageId,
  StageOverride, StatsResponse,
} from '../../shared/types.ts';

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `${res.status} ${res.statusText}`);
  return data as T;
}

export const api = {
  board: () => req<{ cards: Card[]; stages: StageDef[]; jiraError?: string }>('GET', '/api/board'),
  /** Cards as Flowboard has them, without asking Jira: fast, for resyncing. */
  cards: () => req<{ cards: Card[]; stages: StageDef[] }>('GET', '/api/cards'),
  move: (key: string, to: Column) => req('POST', `/api/cards/${key}/move`, { to }),
  setOverride: (key: string, stage: StageId, ov: StageOverride) => req<Card>('PUT', `/api/cards/${key}/overrides/${stage}`, ov),
  run: (key: string, stage: StageId) => req('POST', `/api/cards/${key}/stages/${stage}/run`),
  message: (key: string, stage: StageId, text: string) => req('POST', `/api/cards/${key}/stages/${stage}/message`, { text }),
  stop: (key: string) => req('POST', `/api/cards/${key}/stop`),
  steer: (key: string, text: string) => req('POST', `/api/cards/${key}/steer`, { text }),
  pause: (key: string) => req('POST', `/api/cards/${key}/pause`),
  answer: (key: string, body: { text?: string; index?: number; questionId?: string; skipAll?: boolean }) =>
    req<{ result: string }>('POST', `/api/cards/${key}/answer`, body),
  resume: (key: string) => req('POST', `/api/cards/${key}/resume`),
  stage: (key: string, stage: StageId) => req<{ output: string | null; log: LogEvent[] }>('GET', `/api/cards/${key}/stages/${stage}`),
  saveOutput: (key: string, stage: StageId, output: string) => req('PUT', `/api/cards/${key}/stages/${stage}/output`, { output }),
  openPr: (key: string) => req<{ url: string }>('POST', `/api/cards/${key}/pr`),
  previewPush: (key: string) => req<PushPreview>('GET', `/api/cards/${key}/push`),
  push: (key: string, remote: string | null) => req<{ result: string }>('POST', `/api/cards/${key}/push`, { remote }),
  cleanup: (key: string) => req<{ result: string }>('POST', `/api/cards/${key}/cleanup`),
  reset: (key: string) => req('POST', `/api/cards/${key}/reset`),
  ticket: (key: string) => req<TicketDetail>('GET', `/api/cards/${key}/ticket`),
  setYolo: (key: string, yolo: boolean | null) => req<Card>('PUT', `/api/cards/${key}/yolo`, { yolo }),
  settings: () => req<PublicSettings>('GET', '/api/settings'),
  saveSettings: (patch: SettingsPatch) => req<PublicSettings>('PUT', '/api/settings', patch),
  connectJira: (site: string, email: string, token: string) =>
    req<PublicSettings>('POST', '/api/connect/jira', { site, email, token }),
  disconnectJira: () => req<PublicSettings>('POST', '/api/disconnect/jira'),
  githubLogin: () => req<GhLoginState>('POST', '/api/github/login'),
  githubLoginState: () => req<GhLoginState>('GET', '/api/github/login'),
  githubCancel: () => req<GhLoginState>('POST', '/api/github/login/cancel'),
  githubTerminal: () => req('POST', '/api/github/login/terminal'),
  githubStatus: () => req<{ ok: boolean; detail: string }>('GET', '/api/github/status'),
  githubLogout: () => req<{ ok: boolean; detail: string }>('POST', '/api/github/logout'),
  stages: () => req<StagesResponse>('GET', '/api/stages'),
  updateStage: (stage: StageId, edit: StageEdit) => req<StagesResponse>('PUT', `/api/stages/${stage}`, edit),
  resetStage: (stage: StageId) => req<StagesResponse>('DELETE', `/api/stages/${stage}`),
  usage: () => req<UsageSummary>('GET', '/api/usage'),
  refreshUsage: () => req<UsageSummary>('POST', '/api/usage/refresh'),
  repoCandidates: () => req<RepoCandidates>('GET', '/api/repos/candidates'),
  telegramConnect: (token: string) => req<TelegramPublic>('POST', '/api/telegram/connect', { token }),
  telegramDisconnect: () => req<TelegramPublic>('POST', '/api/telegram/disconnect'),
  telegramRepair: () => req<TelegramPublic>('POST', '/api/telegram/repair'),
  telegramHistory: () => req<TelegramHistoryEntry[]>('GET', '/api/telegram/history'),
  chatRuns: () => req<ChatRun[]>('GET', '/api/chat-runs'),
  stats: () => req<StatsResponse>('GET', '/api/stats'),
  stopChatRun: (id: string) => req('POST', `/api/chat-runs/${id}/stop`),
  clearTelegramHistory: () => req<{ ok: boolean }>('DELETE', '/api/telegram/history'),
  telegramTest: () => req<{ ok: boolean }>('POST', '/api/telegram/test').then(() => undefined),
  health: () => req<HealthStatus>('GET', '/api/health'),
  skills: () => req<SkillInfo[]>('GET', '/api/skills'),
};

type Listener = (e: ServerEvent) => void;
const listeners = new Set<Listener>();
const connectionListeners = new Set<(live: boolean) => void>();
const resyncListeners = new Set<() => void>();
let source: EventSource | null = null;
let retryTimer: number | undefined;
let quietTimer: number | undefined;
let attempt = 0;
let missedEvents = false;

/** The server sends something at least every 10s (a ping if nothing else), so silence this long means a dead connection. */
const QUIET_MS = 25_000;

// One shared live connection to the server.
// Browsers reconnect an EventSource by themselves, but give up for good if a reconnect gets an
// error page (e.g. while `npm run dev` restarts the server). So we reconnect ourselves, and after
// any gap we ask listeners to resync, since events sent during the gap are lost.
// A connection can also die without an error, staying open with nothing coming through (a proxy
// does this when the server restarts), so one that goes quiet is replaced too.
function connect() {
  window.clearTimeout(retryTimer);
  source?.close();
  const es = new EventSource('/api/events');
  source = es;
  const heard = () => {
    window.clearTimeout(quietTimer);
    quietTimer = window.setTimeout(() => {
      if (source !== es) return;
      missedEvents = true;
      for (const l of connectionListeners) l(false);
      connect();
    }, QUIET_MS);
  };
  heard();
  es.addEventListener('ping', heard);
  es.onopen = () => {
    heard();
    attempt = 0;
    for (const l of connectionListeners) l(true);
    if (missedEvents) {
      missedEvents = false;
      for (const l of resyncListeners) l();
    }
  };
  es.onmessage = (msg) => {
    heard();
    let event: ServerEvent;
    try {
      event = JSON.parse(msg.data) as ServerEvent;
    } catch {
      return;
    }
    for (const l of listeners) l(event);
  };
  es.onerror = () => {
    missedEvents = true;
    for (const l of connectionListeners) l(false);
    if (es.readyState === EventSource.CLOSED) {
      es.close();
      if (source === es) {
        source = null;
        window.clearTimeout(quietTimer);
      }
      retryTimer = window.setTimeout(connect, Math.min(10_000, 500 * 2 ** attempt++));
    }
  };
}

function ensureConnected() {
  if (!source || source.readyState === EventSource.CLOSED) connect();
}

if (typeof window !== 'undefined') {
  // Coming back to the tab or the network: reconnect right away instead of waiting for the backoff.
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && listeners.size > 0 && ensureConnected());
  window.addEventListener('online', () => listeners.size > 0 && ensureConnected());
}

export function subscribe(fn: Listener): () => void {
  listeners.add(fn);
  ensureConnected();
  return () => {
    listeners.delete(fn);
  };
}

/** Live connection up (true) or down (false). */
export function onConnectionChange(fn: (live: boolean) => void): () => void {
  connectionListeners.add(fn);
  return () => {
    connectionListeners.delete(fn);
  };
}

/** Called after the live connection comes back from a gap, so state can be reloaded. */
export function onResync(fn: () => void): () => void {
  resyncListeners.add(fn);
  return () => {
    resyncListeners.delete(fn);
  };
}
