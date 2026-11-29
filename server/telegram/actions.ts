// Flowboard actions in chat-friendly form, shared by Telegram's slash commands and the chat assistant.
import type { Card, Column, RunStatus, StageId, StageRun } from '../../shared/types.ts';
import { COLUMNS, isActiveStatus, MODEL_OPTIONS, STAGE_IDS } from '../../shared/types.ts';
import { getCard, getSettings, getStages, listCards, readLog, readOutput } from '../store.ts';
import { isRunning, openPr, pauseStage, previewPush, pushToPr, resumeStage, steerStage, stopStage } from '../runner.ts';
import { userMessage, userMove, yoloOn } from '../pipeline.ts';
import { getUsageSummary } from '../usage.ts';
import { answerQuestion, pendingQuestion } from '../questions.ts';

const TITLES: Record<Column, string> = {
  todo: 'To Do', brainstorm: 'Brainstorm', plan: 'Plan', build: 'Build', review: 'Review', testing: 'Testing', done: 'Done',
};
const STATUS: Record<RunStatus, string> = {
  idle: 'idle', running: 'running', paused: 'paused', done: 'done', failed: 'failed', cancelled: 'stopped',
};

export const columnTitle = (c: Column) => TITLES[c];
export const modelName = (id: string) => MODEL_OPTIONS.find((m) => m.id === id)?.label ?? id.replace(/^claude-/, '');
export const isStage = (c: string): c is StageId => (STAGE_IDS as readonly string[]).includes(c);
export const nextColumn = (c: Column): Column | undefined => COLUMNS[COLUMNS.indexOf(c) + 1];

/** "PROJ-890", "proj-890", "890" or words from the summary → the card. */
export function resolveTicket(ref: string): Card {
  const r = ref.trim().replace(/^#/, '');
  const cards = listCards();
  const exact = cards.find((c) => c.key.toUpperCase() === r.toUpperCase());
  if (exact) return exact;
  if (/^\d+$/.test(r)) {
    const byNumber = cards.filter((c) => c.key.split('-').pop() === r);
    if (byNumber.length === 1) return byNumber[0];
    if (byNumber.length > 1) throw new Error(`"${ref}" matches ${byNumber.map((c) => c.key).join(', ')}. Which one?`);
  }
  const words = r.toLowerCase();
  if (words.length >= 3) {
    const bySummary = cards.filter((c) => c.ticket.summary.toLowerCase().includes(words));
    if (bySummary.length === 1) return bySummary[0];
    if (bySummary.length > 1) {
      throw new Error(`"${ref}" matches several tickets: ${bySummary.slice(0, 5).map((c) => c.key).join(', ')}. Which one?`);
    }
  }
  throw new Error(`No ticket matches "${ref}". Refresh the board if it's new in Jira.`);
}

export function parseColumn(name: string): Column {
  const n = name.toLowerCase().replace(/[^a-z]/g, '');
  const map: Record<string, Column> = {
    todo: 'todo', backlog: 'todo', brainstorm: 'brainstorm', brainstorming: 'brainstorm', plan: 'plan', planning: 'plan',
    build: 'build', building: 'build', implement: 'build', review: 'review', reviewing: 'review',
    testing: 'testing', test: 'testing', tests: 'testing', qa: 'testing', done: 'done', finished: 'done',
  };
  const c = map[n];
  if (!c) throw new Error(`Unknown stage "${name}". Use one of: To Do, Brainstorm, Plan, Build, Review, Testing, Done.`);
  return c;
}

function currentRun(card: Card): { stage: StageId; run: StageRun } | undefined {
  const active = STAGE_IDS.find((s) => isActiveStatus(card.runs[s]?.status));
  if (active) return { stage: active, run: card.runs[active]! };
  if (isStage(card.column) && card.runs[card.column]) return { stage: card.column, run: card.runs[card.column]! };
  return undefined;
}

export function cardLine(card: Card): string {
  const cur = currentRun(card);
  const where = cur ? `${TITLES[cur.stage]} ${STATUS[cur.run.status]}` : card.column === 'todo' ? '' : TITLES[card.column];
  const pr = card.prUrl ? ` · PR ${(card.prState ?? 'draft').toLowerCase()}` : '';
  return `${card.key}: ${card.ticket.summary}${where ? ` · ${where}` : ''}${yoloOn(card) ? ' ⚡' : ''}${pr}`;
}

export function ticketsIn(column: Column | 'all'): Card[] {
  return listCards()
    .filter((c) => column === 'all' || c.column === column)
    .sort((a, b) => (column === 'todo' ? b.ticket.updated.localeCompare(a.ticket.updated) : b.updatedAt.localeCompare(a.updatedAt)));
}

export function describeColumn(column: Column, limit = 25): string {
  const cards = ticketsIn(column);
  if (!cards.length) return `Nothing in ${TITLES[column]}.`;
  const lines = cards.slice(0, limit).map((c) => `• ${cardLine(c)}`);
  if (cards.length > limit) lines.push(`…and ${cards.length - limit} more`);
  return `${TITLES[column]} (${cards.length}):\n${lines.join('\n')}`;
}

export function describeBoard(): string {
  const counts = COLUMNS.map((c) => `${TITLES[c]} ${ticketsIn(c).length}`).join(' · ');
  const inFlight = listCards().filter((c) => c.column !== 'todo' && c.column !== 'done');
  const lines = inFlight.map((c) => `• ${cardLine(c)}`);
  return `${counts}${lines.length ? `\n\nIn progress:\n${lines.join('\n')}` : ''}`;
}

export interface ActiveAgent {
  card: Card;
  stage: StageId;
  run: StageRun;
  lastAction?: string;
}

export function activeAgents(): ActiveAgent[] {
  const out: ActiveAgent[] = [];
  for (const card of listCards()) {
    for (const stage of STAGE_IDS) {
      const run = card.runs[stage];
      if (!isActiveStatus(run?.status)) continue;
      const last = [...readLog(card.key, stage)].reverse().find((e) => e.kind === 'tool' || e.kind === 'text');
      out.push({ card, stage, run: run!, lastAction: last?.text.split('\n')[0].slice(0, 120) });
    }
  }
  return out;
}

const minutes = (iso: string) => Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));

export function describeAgents(): string {
  const agents = activeAgents();
  if (!agents.length) return 'No agents are running.';
  return agents
    .map(({ card, stage, run, lastAction }) =>
      `• ${card.key} · ${TITLES[stage]} ${run.question ? '❓ waiting for your answer' : STATUS[run.status]} · ${modelName(run.model)} · ${minutes(run.startedAt)} min` +
      (run.question
        ? `\n   asks: ${run.question.items.map((i) => i.question).join(' / ')}`
        : lastAction ? `\n   last: ${lastAction}` : ''))
    .join('\n');
}

export function describeTicket(card: Card): string {
  const t = card.ticket;
  const lines = [
    `${card.key}: ${t.summary}`,
    `Jira: ${t.status} · ${t.issueType}${t.priority ? ` · ${t.priority}` : ''}${t.assignee ? ` · ${t.assignee}` : ''}`,
    `Board: ${TITLES[card.column]}${yoloOn(card) ? ` · ⚡ YOLO ${card.pipeline?.state ?? 'on'}` : ''}`,
  ];
  for (const s of STAGE_IDS) {
    const r = card.runs[s];
    if (!r) continue;
    const verdict = r.verdict ? ` · ${r.verdict.code}${r.verdict.detail ? `: ${r.verdict.detail}` : ''}` : '';
    lines.push(`${TITLES[s]}: ${STATUS[r.status]} (${modelName(r.model)})${verdict}${r.error && r.status !== 'done' ? ` · ${r.error}` : ''}`);
  }
  for (const s of STAGE_IDS) {
    const q = card.runs[s]?.question;
    if (q) lines.push(`❓ ${TITLES[s]} is waiting for your answer: ${q.items.map((i) => `${i.question} (${i.options.map((o) => o.label).join(' / ')})`).join('; ')}`);
  }
  if (card.pipeline?.reason) lines.push(`YOLO: ${card.pipeline.reason}`);
  if (card.branch) lines.push(`Branch: ${card.branch}`);
  if (card.prUrl) lines.push(`PR (${(card.prState ?? 'draft').toLowerCase()}): ${card.prUrl}`);
  lines.push(t.url);
  return lines.join('\n');
}

export function moveTicket(ref: string, toName: string): string {
  const card = resolveTicket(ref);
  const to = parseColumn(toName);
  userMove(card.key, to);
  const after = getCard(card.key)!;
  if (!isStage(to)) return `Moved ${card.key} to ${TITLES[to]}.`;
  if (after.pipeline?.state === 'queued') return `${card.key} is queued for ${TITLES[to]}: ${after.pipeline.reason ?? 'waiting for a free YOLO slot'}.`;
  const run = after.runs[to];
  return `▶ ${card.key} → ${TITLES[to]}: agent started (${modelName(run?.model ?? '')})${yoloOn(after) ? ', ⚡ YOLO on' : ''}.`;
}

/** Talk to a ticket's agent: steer it if it's running/paused, otherwise send a follow-up to its latest stage. */
export function messageAgent(ref: string, text: string, stageName?: string): string {
  const card = resolveTicket(ref);
  if (pendingQuestion(card.key)) return answerQuestion(card.key, { text });
  const active = STAGE_IDS.find((s) => isActiveStatus(card.runs[s]?.status));
  if (active) {
    steerStage(card.key, text);
    return `Sent to the ${TITLES[active]} agent for ${card.key}. It reads it after its current step.`;
  }
  const stage = stageName ? (parseColumn(stageName) as StageId) : [...STAGE_IDS].reverse().find((s) => card.runs[s]?.sessionId);
  if (!stage || !isStage(stage)) throw new Error(`${card.key} has no agent session to talk to yet. Move it to a stage first.`);
  userMessage(card.key, stage, text);
  return `Sent to ${card.key}'s ${TITLES[stage]} agent as a follow-up; it's working on it.`;
}

export async function pauseAgent(ref: string): Promise<string> {
  const card = resolveTicket(ref);
  await pauseStage(card.key);
  return `❚❚ Paused ${card.key}. Resume or send it a message to continue.`;
}

export function resumeAgent(ref: string): string {
  const card = resolveTicket(ref);
  resumeStage(card.key);
  return `▶ Resumed ${card.key}.`;
}

export function stopAgent(ref: string): string {
  const card = resolveTicket(ref);
  if (!isRunning(card.key) && !activeAgents().some((a) => a.card.key === card.key)) return `${card.key} has no running agent.`;
  stopStage(card.key);
  return `■ Stopped ${card.key}.`;
}

export async function openPullRequest(ref: string): Promise<string> {
  const card = resolveTicket(ref);
  const url = await openPr(card.key);
  return `Draft PR opened for ${card.key}: ${url}`;
}

/** What a push to the ticket's open PR would do, as a question to confirm, and the push itself. Throws if there's nothing to push. */
export async function preparePush(ref: string): Promise<{ question: string; run: () => Promise<string> }> {
  const card = resolveTicket(ref);
  const p = await previewPush(card.key);
  if (!p.uncommitted.length && !p.ahead.length && !p.replaced.length) throw new Error(`Nothing new to push: ${card.key}'s PR already has the latest commit.`);
  const n = (k: number, what: string) => `${k} ${what}${k === 1 ? '' : 's'}`;
  const lines = (items: string[]) => items.slice(0, 6).map((i) => `\n• ${i}`).join('') + (items.length > 6 ? `\n… and ${items.length - 6} more` : '');
  const parts = [
    p.uncommitted.length ? `First commits ${n(p.uncommitted.length, 'uncommitted file')}.` : '',
    p.ahead.length ? `Adds ${n(p.ahead.length, 'commit')}:${lines(p.ahead)}` : '',
    p.replaced.length ? `Replaces ${n(p.replaced.length, 'commit')} on GitHub (a force-push, as after an amend):${lines(p.replaced)}` : '',
  ].filter(Boolean);
  return {
    question: `Push ${p.branch} to ${card.key}'s PR?\n\n${parts.join('\n\n')}`,
    run: async () => `${card.key}: ${await pushToPr(card.key, p.remote)}`,
  };
}

export function stageOutput(ref: string, stageName?: string, max = 3500): string {
  const card = resolveTicket(ref);
  const stage = stageName
    ? (parseColumn(stageName) as StageId)
    : [...STAGE_IDS].reverse().find((s) => card.runs[s]?.hasOutput);
  if (!stage || !isStage(stage)) return `${card.key} has no stage output yet.`;
  const out = readOutput(card.key, stage);
  if (!out?.trim()) return `${card.key} has no ${TITLES[stage]} output yet.`;
  return `${card.key} · ${TITLES[stage]} output:\n\n${out.length > max ? `${out.slice(0, max)}\n…(open Flowboard for the rest)` : out}`;
}

export function usageText(): string {
  const u = getUsageSummary();
  const label: Record<string, string> = { five_hour: '5-hour', seven_day: 'Weekly', seven_day_opus: 'Weekly (Opus)', seven_day_sonnet: 'Weekly (Sonnet)' };
  const lines: string[] = [];
  if (u.billing === 'plan') {
    lines.push(`${u.subscriptionType ?? 'Claude plan'} limits:`);
    if (!u.windows.length) lines.push('• not known yet (they appear after the next agent run)');
    for (const w of u.windows) {
      const reset = w.resetsAt ? `, resets ${new Date(w.resetsAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}` : '';
      lines.push(`• ${label[w.type] ?? w.type}: ${Math.round(w.utilization * 100)}%${reset}`);
    }
  } else {
    lines.push('Billed per use to your Anthropic API key.');
  }
  lines.push(`Flowboard today: ${u.today.runs} runs, ~$${u.today.costUsd.toFixed(2)} est. · last 7 days ~$${u.last7Days.costUsd.toFixed(2)}`);
  return lines.join('\n');
}

export function stageNames(): string {
  return getStages().map((s) => `${s.title} (${modelName(s.model)})`).join(', ');
}

export function projectKeys(): string[] {
  return [...new Set([...listCards().map((c) => c.ticket.projectKey), ...Object.keys(getSettings().repos)])];
}
