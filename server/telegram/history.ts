// Local log of the Telegram conversation. Telegram's bot API can't fetch past messages, so Flowboard
// records what goes through the bot (your messages, its replies and notifications, buttons you tap)
// in .flowboard/telegram-history.jsonl, for the dashboard's chat window.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { TelegramHistoryEntry } from '../../shared/types.ts';
import { DATA_DIR, emit } from '../store.ts';

const FILE = path.join(DATA_DIR, 'telegram-history.jsonl');
const KEEP = 2000;

let entries: TelegramHistoryEntry[] = load();

function load(): TelegramHistoryEntry[] {
  try {
    return fs
      .readFileSync(FILE, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as TelegramHistoryEntry)
      .slice(-KEEP);
  } catch {
    return [];
  }
}

export function recordMessage(e: Omit<TelegramHistoryEntry, 'id' | 'at'> & { at?: string }) {
  const entry: TelegramHistoryEntry = { id: crypto.randomBytes(6).toString('hex'), at: e.at ?? new Date().toISOString(), ...e };
  entries.push(entry);
  if (entries.length > KEEP * 1.2) {
    entries = entries.slice(-KEEP);
    fs.writeFileSync(FILE, entries.map((x) => JSON.stringify(x)).join('\n') + '\n');
  } else {
    fs.appendFileSync(FILE, JSON.stringify(entry) + '\n');
  }
  emit({ type: 'telegramMessage', message: entry });
}

export function getHistory(limit = 500): TelegramHistoryEntry[] {
  return entries.slice(-limit);
}

export function clearHistory() {
  entries = [];
  fs.rmSync(FILE, { force: true });
}

/** The label of a button the bot sent, found by its callback data (for "you tapped …" entries). */
export function buttonLabel(data: string): string | undefined {
  for (let i = entries.length - 1; i >= Math.max(0, entries.length - 300); i--) {
    const b = entries[i].buttons?.find((x) => x.data === data);
    if (b) return b.text;
  }
  return undefined;
}
