// Mid-run questions. When an agent calls Claude Code's AskUserQuestion tool, the permission callback
// lands here and waits (as long as it takes) until the user answers from the dashboard or Telegram,
// then hands the answers back to the agent, which continues.
import crypto from 'node:crypto';
import type { PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { PendingQuestion, QuestionItem, StageId } from '../shared/types.ts';
import { appendLog, getCard, updateCard } from './store.ts';
import { announce } from './notify.ts';

/** Answer given for "Let the agent decide". */
export const LET_AGENT_DECIDE = 'No preference: decide yourself, then continue.';

interface Waiting {
  stage: StageId;
  question: PendingQuestion;
  input: Record<string, unknown>;
  resolve: (result: PermissionResult) => void;
}

const waiting = new Map<string, Waiting>();

function toItems(input: Record<string, unknown>): QuestionItem[] {
  const raw = Array.isArray(input.questions) ? (input.questions as Record<string, unknown>[]) : [];
  return raw.map((q) => ({
    question: String(q.question ?? ''),
    header: q.header ? String(q.header) : undefined,
    multiSelect: !!q.multiSelect,
    options: (Array.isArray(q.options) ? (q.options as Record<string, unknown>[]) : []).map((o) => ({
      label: String(o.label ?? ''),
      description: o.description ? String(o.description) : undefined,
    })),
  }));
}

function setCardQuestion(key: string, stage: StageId, question: PendingQuestion | undefined) {
  if (!getCard(key)?.runs[stage]) return;
  updateCard(key, (c) => {
    if (question) c.runs[stage]!.question = question;
    else delete c.runs[stage]!.question;
  });
}

/** Called from canUseTool for AskUserQuestion. Resolves when the user has answered every question. */
export function askUser(key: string, stage: StageId, input: Record<string, unknown>, signal: AbortSignal): Promise<PermissionResult> {
  const items = toItems(input);
  if (!items.length) return Promise.resolve({ behavior: 'allow', updatedInput: input });
  waiting.get(key)?.resolve({ behavior: 'deny', message: 'Superseded by a newer question.' });

  const question: PendingQuestion = { id: crypto.randomBytes(4).toString('hex'), stage, items, answers: {}, askedAt: new Date().toISOString() };
  setCardQuestion(key, stage, question);
  appendLog(key, stage, { ts: new Date().toISOString(), kind: 'system', text: `❓ Asking you: ${items.map((i) => i.question).join('  /  ')}` });
  announce({ type: 'question', key, stage, question });

  return new Promise<PermissionResult>((resolve) => {
    const entry: Waiting = {
      stage,
      question,
      input,
      resolve: (result) => {
        if (waiting.get(key) === entry) waiting.delete(key);
        setCardQuestion(key, stage, undefined);
        resolve(result);
      },
    };
    waiting.set(key, entry);
    // Stop / pause interrupt the wait.
    signal.addEventListener('abort', () => entry.resolve({ behavior: 'deny', message: 'The run was interrupted before the user answered.' }), { once: true });
  });
}

export function pendingQuestion(key: string): PendingQuestion | undefined {
  return waiting.get(key)?.question;
}

/**
 * Answers a waiting question. `index` picks which question (default: the first unanswered one);
 * `skipAll` lets the agent decide everything that's still open. Returns a short status line.
 */
export function answerQuestion(key: string, answer: { text: string; index?: number; questionId?: string } | { skipAll: true; questionId?: string }): string {
  const entry = waiting.get(key);
  if (!entry) throw new Error(`${key} has no question waiting for an answer.`);
  const q = entry.question;
  if (answer.questionId && answer.questionId !== q.id) throw new Error('That question was already answered.');

  if ('skipAll' in answer) {
    for (const item of q.items) q.answers[item.question] ??= LET_AGENT_DECIDE;
  } else {
    const index = answer.index ?? q.items.findIndex((i) => q.answers[i.question] === undefined);
    const item = q.items[index];
    if (!item) throw new Error('All questions are already answered.');
    if (!answer.text.trim()) throw new Error('The answer is empty.');
    q.answers[item.question] = answer.text.trim();
  }

  const open = q.items.filter((i) => q.answers[i.question] === undefined);
  if (open.length) {
    setCardQuestion(key, entry.stage, { ...q });
    return `Got it. ${open.length} more question${open.length > 1 ? 's' : ''} to answer.`;
  }
  appendLog(key, entry.stage, {
    ts: new Date().toISOString(),
    kind: 'user',
    text: q.items.map((i) => `${i.header ?? i.question}: ${q.answers[i.question]}`).join('\n'),
  });
  entry.resolve({ behavior: 'allow', updatedInput: { ...entry.input, answers: q.answers } });
  return 'Answer sent. The agent continues.';
}
