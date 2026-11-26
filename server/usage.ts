// Claude usage for the top banner:
//   - plan limit windows (5-hour, 7-day…) reported by Claude during runs; they cover ALL of the
//     account's usage (claude.ai, Claude Code, Flowboard), not only Flowboard
//   - Flowboard's own runs: tokens and estimated cost per day and model
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { query, type ModelUsage, type SDKRateLimitInfo } from '@anthropic-ai/claude-agent-sdk';
import type { PlanWindow, UsageSummary, UsageTotals } from '../shared/types.ts';
import { DATA_DIR, emit, getSettings } from './store.ts';
import { announce } from './notify.ts';

const FILE = path.join(DATA_DIR, 'usage.json');

interface UsageFile {
  subscriptionType?: string;
  windows: Record<string, PlanWindow>;
  windowsSeenAt?: string;
  /** local date (YYYY-MM-DD) → totals */
  daily: Record<string, UsageTotals>;
  /** sessionId → last cumulative modelUsage, so resumed sessions only count what's new */
  sessions: Record<string, { at: string; usage: Record<string, ModelUsage> }>;
}

let data: UsageFile = load();

function load(): UsageFile {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8')) as Partial<UsageFile>;
    return { ...d, windows: d.windows ?? {}, daily: d.daily ?? {}, sessions: d.sessions ?? {} };
  } catch {
    return { windows: {}, daily: {}, sessions: {} };
  }
}

function save() {
  // Keep the file small: 60 days of totals, 300 most recent sessions.
  const days = Object.keys(data.daily).sort();
  for (const d of days.slice(0, Math.max(0, days.length - 60))) delete data.daily[d];
  const sessions = Object.entries(data.sessions).sort((a, b) => b[1].at.localeCompare(a[1].at));
  data.sessions = Object.fromEntries(sessions.slice(0, 300));
  const tmp = `${FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, FILE);
  emit({ type: 'usage', usage: getUsageSummary() });
}

const today = () => new Date().toLocaleDateString('en-CA'); // local YYYY-MM-DD
const emptyTotals = (): UsageTotals => ({ runs: 0, costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, byModel: {} });

function addTotals(into: UsageTotals, from: UsageTotals) {
  into.runs += from.runs;
  into.costUsd += from.costUsd;
  into.inputTokens += from.inputTokens;
  into.outputTokens += from.outputTokens;
  into.cacheReadTokens += from.cacheReadTokens;
  for (const [m, u] of Object.entries(from.byModel)) {
    const t = (into.byModel[m] ??= { costUsd: 0, inputTokens: 0, outputTokens: 0 });
    t.costUsd += u.costUsd;
    t.inputTokens += u.inputTokens;
    t.outputTokens += u.outputTokens;
  }
}

/** Plan limits, from a rate_limit_event. */
export function recordRateLimit(info: SDKRateLimitInfo) {
  // Newer CLIs report every window at once; older ones only the window the event is about.
  const unified = (info as SDKRateLimitInfo & {
    unifiedWindows?: Record<string, { utilization?: number; resetsAt?: number; status?: PlanWindow['status'] }>;
  }).unifiedWindows;
  const windows: Record<string, PlanWindow> = { ...data.windows };
  const toIso = (s?: number) => (s ? new Date(s * 1000).toISOString() : undefined);
  if (unified) {
    for (const [type, w] of Object.entries(unified)) {
      windows[type] = { type, utilization: w.utilization ?? 0, resetsAt: toIso(w.resetsAt), status: w.status };
    }
  } else if (info.rateLimitType && info.utilization !== undefined) {
    windows[info.rateLimitType] = { type: info.rateLimitType, utilization: info.utilization, resetsAt: toIso(info.resetsAt), status: info.status };
  } else {
    return;
  }
  // Tell the user once when a window crosses 80%.
  for (const w of Object.values(windows)) {
    const before = data.windows[w.type];
    const crossed = w.utilization >= 0.8 && (!before || before.utilization < 0.8 || before.resetsAt !== w.resetsAt);
    if (crossed) announce({ type: 'usageHigh', window: w.type, utilization: w.utilization, resetsAt: w.resetsAt });
  }
  data.windows = windows;
  data.windowsSeenAt = new Date().toISOString();
  save();
}

export function recordAccount(subscriptionType?: string) {
  if (subscriptionType && subscriptionType !== data.subscriptionType) {
    data.subscriptionType = subscriptionType;
    save();
  }
}

/** A finished run's model usage (cumulative for its session). Counts only what's new since we last saw that session. */
export function recordRun(sessionId: string | undefined, modelUsage: Record<string, ModelUsage>) {
  const prev = sessionId ? data.sessions[sessionId]?.usage ?? {} : {};
  const day = (data.daily[today()] ??= emptyTotals());
  day.runs += 1;
  for (const [model, u] of Object.entries(modelUsage)) {
    const p = prev[model];
    const d = {
      costUsd: Math.max(0, u.costUSD - (p?.costUSD ?? 0)),
      inputTokens: Math.max(0, u.inputTokens + u.cacheCreationInputTokens - ((p?.inputTokens ?? 0) + (p?.cacheCreationInputTokens ?? 0))),
      outputTokens: Math.max(0, u.outputTokens - (p?.outputTokens ?? 0)),
      cacheRead: Math.max(0, u.cacheReadInputTokens - (p?.cacheReadInputTokens ?? 0)),
    };
    day.costUsd += d.costUsd;
    day.inputTokens += d.inputTokens;
    day.outputTokens += d.outputTokens;
    day.cacheReadTokens += d.cacheRead;
    const m = (day.byModel[model] ??= { costUsd: 0, inputTokens: 0, outputTokens: 0 });
    m.costUsd += d.costUsd;
    m.inputTokens += d.inputTokens;
    m.outputTokens += d.outputTokens;
  }
  if (sessionId) data.sessions[sessionId] = { at: new Date().toISOString(), usage: modelUsage };
  save();
}

export function getUsageSummary(): UsageSummary {
  const t = today();
  const week = emptyTotals();
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 6);
  const from = cutoff.toLocaleDateString('en-CA');
  for (const [d, totals] of Object.entries(data.daily)) if (d >= from) addTotals(week, totals);
  const order = ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet'];
  const windows = Object.values(data.windows)
    // Drop windows whose reset time has passed: they've started over and the old number is stale.
    .filter((w) => !w.resetsAt || new Date(w.resetsAt).getTime() > Date.now())
    .sort((a, b) => (order.indexOf(a.type) + 99) % 99 - (order.indexOf(b.type) + 99) % 99);
  return {
    billing: getSettings().anthropicApiKey ? 'apiKey' : 'plan',
    subscriptionType: data.subscriptionType,
    windows,
    windowsSeenAt: data.windowsSeenAt,
    today: data.daily[t] ?? emptyTotals(),
    last7Days: week,
  };
}

let lastRefresh = 0;

/** Asks Claude for current plan limits with the smallest possible request (Haiku, no tools, one word). */
export async function refreshPlanUsage(): Promise<UsageSummary> {
  if (Date.now() - lastRefresh < 60_000) return getUsageSummary(); // at most once a minute
  lastRefresh = Date.now();
  const settings = getSettings();
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'flowboard/0.1.0' };
  if (settings.anthropicApiKey) env.ANTHROPIC_API_KEY = settings.anthropicApiKey;
  const q = query({
    prompt: 'Reply with just: ok',
    options: { model: 'claude-haiku-5-5', effort: 'low', tools: [], settingSources: [], cwd: os.tmpdir(), env, persistSession: false },
  });
  void q.accountInfo().then((a) => recordAccount(a.subscriptionType)).catch(() => {});
  for await (const msg of q) {
    if (msg.type === 'rate_limit_event') recordRateLimit(msg.rate_limit_info);
    if (msg.type === 'result') recordRun(undefined, msg.modelUsage);
  }
  return getUsageSummary();
}
