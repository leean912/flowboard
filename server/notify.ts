// Things worth telling the user about, outside the dashboard (e.g. Telegram).
// Stage results come from runner's `runEvents`; everything else is announced here.
import { EventEmitter } from 'node:events';
import type { PendingQuestion, StageId } from '../shared/types.ts';

export type Notice =
  | { type: 'pipeline'; key: string; stage: StageId; state: 'stopped' | 'finished'; reason: string }
  | { type: 'question'; key: string; stage: StageId; question: PendingQuestion }
  | { type: 'prMerged'; key: string; summary: string }
  | { type: 'usageHigh'; window: string; utilization: number; resetsAt?: string };

const emitter = new EventEmitter();
emitter.setMaxListeners(20);

export function announce(notice: Notice) {
  emitter.emit('notice', notice);
}

export function onNotice(fn: (n: Notice) => void) {
  emitter.on('notice', fn);
}
