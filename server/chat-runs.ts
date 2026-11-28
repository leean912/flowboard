// Telegram chat replies are Claude agents too. They are tracked here so the Agents bar can show them
// while they work, with their tool calls, and stop them. They live in memory only: each lasts seconds.
import crypto from 'node:crypto';
import type { ChatRun, Effort, LogEvent } from '../shared/types.ts';
import { emit } from './store.ts';

/** A finished reply stays in the Agents bar this long, so a 3-second answer doesn't just flash by. */
const LINGER_MS = 20_000;
const MAX_LOG = 200;

interface Tracked {
  run: ChatRun;
  abort: AbortController;
}

const runs = new Map<string, Tracked>();

export interface ChatRunHandle {
  readonly id: string;
  /** Pass to the SDK's query(); aborted when the user presses Stop. */
  abortController: AbortController;
  readonly stopped: boolean;
  log(ev: LogEvent): void;
  finish(status: Exclude<ChatRun['status'], 'running'>, note?: string): void;
}

const publish = (run: ChatRun) => emit({ type: 'chatRun', run });

export function startChatRun(opts: { source: ChatRun['source']; prompt: string; model: string; effort: Effort }): ChatRunHandle {
  const now = new Date().toISOString();
  const run: ChatRun = {
    id: crypto.randomUUID(),
    source: opts.source,
    prompt: opts.prompt,
    model: opts.model,
    effort: opts.effort,
    status: 'running',
    startedAt: now,
    log: [{ ts: now, kind: 'user', text: opts.prompt }],
  };
  const abort = new AbortController();
  runs.set(run.id, { run, abort });
  publish(run);

  return {
    id: run.id,
    abortController: abort,
    get stopped() {
      return abort.signal.aborted;
    },
    log(ev) {
      if (run.status !== 'running') return;
      run.log.push(ev);
      if (run.log.length > MAX_LOG) run.log.splice(1, run.log.length - MAX_LOG); // keep the question
      publish(run);
    },
    finish(status, note) {
      if (run.status !== 'running') return;
      const ts = new Date().toISOString();
      run.status = status;
      run.endedAt = ts;
      if (note) run.log.push({ ts, kind: status === 'done' ? 'result' : 'error', text: note, isError: status === 'failed' });
      publish(run);
      setTimeout(() => {
        runs.delete(run.id);
        emit({ type: 'chatRunRemoved', id: run.id });
      }, LINGER_MS).unref();
    },
  };
}

export function listChatRuns(): ChatRun[] {
  return [...runs.values()].map((t) => t.run);
}

export function stopChatRun(id: string): void {
  const t = runs.get(id);
  if (!t) throw new Error('That chat reply already finished.');
  if (t.run.status === 'running') t.abort.abort();
}
