// Telegram bot for Flowboard.
//   - Long polling (getUpdates): works on a laptop with no public URL.
//   - Private: only the chat paired with a one-time code from Settings is answered.
//   - Slash commands are handled directly; other text goes to the chat assistant (chat.ts).
//   - Notifications for stage results, YOLO, merged PRs and plan usage. Replying to a notification
//     sends the text to that ticket's agent.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Card, StageId, TelegramPublic } from '../../shared/types.ts';
import { DATA_DIR, getCard, getSettings, readOutput, saveTelegram, telegramPublic } from '../store.ts';
import { isRunning, runEvents, type StageFinished } from '../runner.ts';
import { userRun, yoloOn } from '../pipeline.ts';
import { onNotice, type Notice } from '../notify.ts';
import { chat, resetChat } from './chat.ts';
import { buttonLabel, recordMessage } from './history.ts';
import { answerQuestion, pendingQuestion } from '../questions.ts';
import * as A from './actions.ts';
import { escapeHtml as h, TelegramApi, TelegramError, type Keyboard, type TgCallbackQuery, type TgMessage, type TgUpdate } from './api.ts';

const STATE_FILE = path.join(DATA_DIR, 'telegram.json');

/** Which notification each Telegram message is about, so replies reach the right agent. */
interface Thread {
  key: string;
  stage: StageId;
  /** Set when the message is one of an agent's mid-run questions: a reply answers it. */
  question?: { id: string; index: number };
}
interface BotState {
  threads: Record<string, Thread>;
}
let state: BotState = (() => {
  try {
    const saved = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as Partial<BotState>;
    return { threads: saved.threads ?? {} };
  } catch {
    return { threads: {} };
  }
})();
function saveState() {
  const entries = Object.entries(state.threads);
  if (entries.length > 400) state.threads = Object.fromEntries(entries.slice(-300));
  fs.writeFileSync(STATE_FILE, JSON.stringify(state));
}

let api: TelegramApi | null = null;
let poller: AbortController | null = null;
let chatQueue: Promise<void> = Promise.resolve();
const pending = new Map<string, { run: () => Promise<string> | string; expires: number }>();

const newCode = () => String(crypto.randomInt(100000, 1000000));
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => (clearTimeout(t), resolve()), { once: true });
  });

function pairedChat(): number | undefined {
  return getSettings().telegram.chatId;
}

async function send(text: string, opts: { keyboard?: Keyboard; html?: boolean; thread?: Thread; replyTo?: number } = {}) {
  const chatId = pairedChat();
  if (!api || !chatId) return;
  try {
    const msg = await api.sendMessage(chatId, text, opts);
    if (opts.thread) {
      state.threads[String(msg.message_id)] = opts.thread;
      saveState();
    }
  } catch (err) {
    console.error(`Telegram: couldn't send a message: ${(err as Error).message}`);
  }
}

// ---------- lifecycle ----------

export function initTelegram() {
  runEvents.on('finished', (ev: StageFinished) => void onStageFinished(ev).catch(() => {}));
  onNotice((n) => void onNoticeMessage(n).catch(() => {}));
  restartTelegram();
}

export function restartTelegram() {
  poller?.abort();
  poller = null;
  api = null;
  const { botToken } = getSettings().telegram;
  if (!botToken) return;
  api = new TelegramApi(botToken);
  api.onSent = (msg, text, opts) => {
    if (msg.chat.id !== pairedChat()) return; // e.g. "this bot is private" replies to strangers
    recordMessage({
      from: 'bot',
      text: text.length > 4000 ? `${text.slice(0, 3990)}\n…` : text,
      html: opts.html,
      buttons: opts.keyboard?.flat().map((b) => ({ text: b.text, data: b.callback_data, url: b.url })),
    });
  };
  poller = new AbortController();
  void api.setCommands([
    { command: 'todo', description: 'Tickets in To Do' },
    { command: 'agents', description: 'Running and paused agents' },
    { command: 'board', description: 'Board overview' },
    { command: 'move', description: 'Move a ticket: /move 890 plan' },
    { command: 'ticket', description: 'Ticket details: /ticket 890' },
    { command: 'pause', description: 'Pause an agent: /pause 890' },
    { command: 'resume', description: 'Resume an agent: /resume 890' },
    { command: 'stop', description: 'Stop an agent: /stop 890' },
    { command: 'usage', description: 'Claude plan usage' },
    { command: 'new', description: 'Start a fresh conversation' },
    { command: 'help', description: 'What I can do' },
  ]);
  void pollLoop(api, poller.signal);
}

async function pollLoop(bot: TelegramApi, signal: AbortSignal) {
  let offset: number | undefined;
  let backoff = 1000;
  while (!signal.aborted) {
    try {
      const updates = await bot.call<TgUpdate[]>(
        'getUpdates',
        { offset, timeout: 30, allowed_updates: ['message', 'callback_query'] },
        AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
      );
      backoff = 1000;
      for (const u of updates) {
        offset = u.update_id + 1;
        if (u.callback_query) void onCallback(u.callback_query).catch((err) => console.error('Telegram:', (err as Error).message));
        else if (u.message?.text) {
          const m = u.message;
          chatQueue = chatQueue.then(() => onMessage(m)).catch((err) => console.error('Telegram:', (err as Error).message));
        }
      }
    } catch (err) {
      if (signal.aborted) return;
      const e = err as TelegramError;
      if (e.code === 401 || e.code === 404) {
        console.error('Telegram: the bot token was rejected. Reconnect it in Settings.');
        return;
      }
      if (e.code === 409) console.error('Telegram: another program is reading this bot’s messages (is Flowboard running twice?).');
      await sleep(backoff, signal);
      backoff = Math.min(backoff * 2, 60_000);
    }
  }
}

// ---------- settings actions (from the dashboard) ----------

export async function connectTelegram(token: string): Promise<TelegramPublic> {
  const clean = token.trim();
  if (!/^\d+:[\w-]{20,}$/.test(clean)) throw new Error('That doesn’t look like a bot token. It looks like 123456789:ABCdef… and comes from @BotFather.');
  let me;
  try {
    me = await new TelegramApi(clean).getMe();
  } catch (err) {
    throw new Error(err instanceof TelegramError && err.code === 401 ? 'Telegram rejected this token. Copy it again from @BotFather.' : (err as Error).message);
  }
  saveTelegram({ botToken: clean, botUsername: me.username, chatId: undefined, chatName: undefined, pairingCode: newCode() });
  restartTelegram();
  return telegramPublic();
}

export function disconnectTelegram(): TelegramPublic {
  poller?.abort();
  poller = null;
  api = null;
  saveTelegram({ botToken: '', botUsername: undefined, chatId: undefined, chatName: undefined, pairingCode: undefined });
  return telegramPublic();
}

/** Forget the paired chat and show a new pairing code. */
export function repairTelegram(): TelegramPublic {
  saveTelegram({ chatId: undefined, chatName: undefined, pairingCode: newCode() });
  return telegramPublic();
}

export async function testTelegram() {
  if (!api || !pairedChat()) throw new Error('Pair a Telegram chat first.');
  await api.sendMessage(pairedChat()!, '👋 Test message from Flowboard. Try: “what are my todo tasks?”');
}

// ---------- incoming messages ----------

const HELP = [
  'Ask me anything about your board, for example:',
  '• what are my todo tasks?',
  '• drag 890 to brainstorm',
  '• show me running agents',
  '• tell 890 to skip the docs',
  '• what did the plan for 890 say?',
  '',
  'Commands: /todo /agents /board /move 890 plan /ticket 890 /pause 890 /resume 890 /stop 890 /usage /new',
  'Reply to any of my ticket messages to talk to that ticket’s agent.',
].join('\n');

async function onMessage(m: TgMessage) {
  if (!api) return;
  const t = getSettings().telegram;
  const text = (m.text ?? '').trim();

  if (!t.chatId) {
    if (m.chat.type !== 'private') return;
    const code = text.match(/^\/start\s+(\d{6})$/)?.[1] ?? (/^\d{6}$/.test(text) ? text : undefined);
    if (code && t.pairingCode && code === t.pairingCode) {
      const name = [m.chat.first_name, m.chat.last_name].filter(Boolean).join(' ') || m.chat.username || 'you';
      saveTelegram({ chatId: m.chat.id, chatName: name, pairingCode: undefined });
      recordMessage({ from: 'you', text: '/start ••••••' });
      await api.sendMessage(m.chat.id, `✅ Paired with Flowboard, ${name}.\n\n${HELP}`);
    } else if (text.startsWith('/start')) {
      await api.sendMessage(m.chat.id, 'This bot is private. To pair it, open Flowboard → Settings → Telegram and use the pairing link or code.');
    }
    return;
  }
  if (m.chat.id !== t.chatId) return; // not the paired chat: ignore silently
  recordMessage({ from: 'you', text });

  try {
    // Reply to a ticket message → talk to that ticket's agent.
    const thread = m.reply_to_message && state.threads[String(m.reply_to_message.message_id)];
    if (thread?.question && pendingQuestion(thread.key)?.id === thread.question.id) {
      const result = answerQuestion(thread.key, { text, index: thread.question.index, questionId: thread.question.id });
      await send(`💬 ${result}`, { replyTo: m.message_id });
      return;
    }
    if (thread) {
      const result = A.messageAgent(thread.key, text, thread.stage);
      await send(`💬 ${result}`, { replyTo: m.message_id });
      return;
    }
    if (text.startsWith('/')) {
      const handled = await onCommand(text);
      if (handled) return;
    }
    await withTyping(m.chat.id, async () => {
      const reply = await chat(text, { confirm: askConfirm });
      await api!.sendMessage(m.chat.id, reply);
    });
  } catch (err) {
    await send(`⚠️ ${(err as Error).message}`, { replyTo: m.message_id });
  }
}

async function withTyping(chatId: number, fn: () => Promise<void>) {
  void api?.typing(chatId);
  const timer = setInterval(() => void api?.typing(chatId), 4500);
  try {
    await fn();
  } finally {
    clearInterval(timer);
  }
}

/** Returns false for unknown commands, which then go to the chat assistant. */
async function onCommand(text: string): Promise<boolean> {
  const [rawCmd, ...args] = text.split(/\s+/);
  const cmd = rawCmd.slice(1).split('@')[0].toLowerCase();
  const need = (n: number, usage: string) => {
    if (args.length < n) throw new Error(`Usage: ${usage}`);
  };
  switch (cmd) {
    case 'start':
    case 'help':
      await send(HELP);
      return true;
    case 'todo':
      await send(A.describeColumn('todo'));
      return true;
    case 'board':
      await send(A.describeBoard());
      return true;
    case 'agents':
      await sendAgents();
      return true;
    case 'usage':
      await send(A.usageText());
      return true;
    case 'new':
      resetChat();
      await send('🧹 Started a fresh conversation.');
      return true;
    case 'move':
      need(2, '/move 890 plan');
      await send(A.moveTicket(args[0], args.slice(1).join(' ')));
      return true;
    case 'ticket':
      need(1, '/ticket 890');
      await send(A.describeTicket(A.resolveTicket(args[0])));
      return true;
    case 'out':
    case 'output':
      need(1, '/output 890 [stage]');
      await send(A.stageOutput(args[0], args[1]));
      return true;
    case 'pause':
      need(1, '/pause 890');
      await send(await A.pauseAgent(args[0]));
      return true;
    case 'resume':
      need(1, '/resume 890');
      await send(A.resumeAgent(args[0]));
      return true;
    case 'stop': {
      need(1, '/stop 890');
      const card = A.resolveTicket(args[0]);
      await askConfirm(`Stop the agent working on ${card.key}?`, () => A.stopAgent(card.key));
      return true;
    }
    default:
      return false;
  }
}

async function sendAgents() {
  const agents = A.activeAgents();
  const keyboard: Keyboard = agents.slice(0, 8).map(({ card, run }) => [
    run.status === 'paused'
      ? { text: `▶ Resume ${card.key}`, callback_data: `re|${card.key}` }
      : { text: `❚❚ Pause ${card.key}`, callback_data: `pa|${card.key}` },
    { text: `■ Stop ${card.key}`, callback_data: `st|${card.key}` },
  ]);
  await send(A.describeAgents(), { keyboard: keyboard.length ? keyboard : undefined });
}

// ---------- confirmations & buttons ----------

/**
 * What can happen next after a stage, from the card's state right now: move on (after Build, also straight
 * to Testing; and open the PR after Review, or after Testing passes) once it's done, or re-run it if it failed or its tests failed. Nothing while one of the ticket's agents is running
 * or after the card has moved past this stage, so buttons on older messages don't offer stale steps.
 */
function nextStepButtons(key: string, stage: StageId): Keyboard {
  const card = getCard(key);
  const run = card?.runs[stage];
  if (!card || !run || isRunning(key)) return [];
  if (run.status === 'failed' || run.status === 'cancelled') {
    return [[{ text: `▶ Re-run ${A.columnTitle(stage)}`, callback_data: `rr|${key}|${stage}` }]];
  }
  if (run.status !== 'done' || card.column !== stage) return [];
  if (stage === 'testing' && run.verdict?.code === 'FAILED') {
    return [[{ text: `▶ Re-run ${A.columnTitle(stage)}`, callback_data: `rr|${key}|${stage}` }]];
  }
  const rows: Keyboard = [];
  const nextCol = A.nextColumn(stage);
  if (nextCol && A.isStage(nextCol)) rows.push([{ text: `▶ Move to ${A.columnTitle(nextCol)}`, callback_data: `mv|${key}|${nextCol}` }]);
  if (stage === 'build') rows.push([{ text: '🧪 Test before Review', callback_data: `mv|${key}|testing` }]);
  if ((stage === 'review' || stage === 'testing') && !card.prUrl) rows.push([{ text: '🚀 Push & open draft PR', callback_data: `pr|${key}` }]);
  if (prOpen(card)) rows.push(pushRow(key));
  return rows;
}

const prOpen = (card: Card) => !!card.prUrl && card.prState !== 'MERGED' && card.prState !== 'CLOSED';
const pushRow = (key: string) => [{ text: '⬆ Push to PR', callback_data: `pp|${key}` }];

async function askConfirm(question: string, run: () => Promise<string> | string) {
  const id = crypto.randomBytes(4).toString('hex');
  pending.set(id, { run, expires: Date.now() + 10 * 60_000 });
  await send(`⚠️ ${question}`, {
    keyboard: [[{ text: '✅ Yes', callback_data: `ok|${id}` }, { text: '❌ No', callback_data: `no|${id}` }]],
  });
}

async function onCallback(q: TgCallbackQuery) {
  if (!api) return;
  const chatId = q.message?.chat.id;
  if (!chatId || chatId !== pairedChat()) return void api.answerCallback(q.id);
  if (q.data) recordMessage({ from: 'you', kind: 'button', text: buttonLabel(q.data) ?? 'a button' });
  const [action, a, b] = (q.data ?? '').split('|');
  const msgId = q.message!.message_id;
  const done = async (text: string) => {
    await api!.answerCallback(q.id);
    await send(text);
  };

  try {
    switch (action) {
      case 'ok':
      case 'no': {
        const p = pending.get(a);
        pending.delete(a);
        await api.finishButtons(chatId, msgId);
        if (action === 'no') return done('Cancelled.');
        if (!p || p.expires < Date.now()) return done('That confirmation expired. Ask again.');
        await api.answerCallback(q.id, 'Working…');
        return send(await p.run());
      }
      case 'mv':
        await api.finishButtons(chatId, msgId);
        return done(A.moveTicket(a, b));
      case 'rr':
        await api.finishButtons(chatId, msgId);
        userRun(a, b as StageId);
        return done(`▶ Re-running ${A.columnTitle(b as StageId)} for ${a}.`);
      case 'out': {
        // The output is long: repeat the next-step buttons under it so there's no scrolling back up.
        await api.answerCallback(q.id);
        const keyboard = nextStepButtons(a, b as StageId);
        return send(A.stageOutput(a, b), { thread: { key: a, stage: b as StageId }, keyboard: keyboard.length ? keyboard : undefined });
      }
      case 'qa': {
        // qa|KEY|questionId|questionIndex|optionIndex
        const [, key, qid, qi, oi] = (q.data ?? '').split('|');
        const pq = pendingQuestion(key);
        if (!pq || pq.id !== qid) {
          await api.finishButtons(chatId, msgId);
          return done('That question was already answered.');
        }
        const item = pq.items[Number(qi)];
        const label = item?.options[Number(oi)]?.label;
        if (!label) return void api.answerCallback(q.id);
        const result = answerQuestion(key, { text: label, index: Number(qi), questionId: qid });
        await api.finishButtons(chatId, msgId);
        await api.answerCallback(q.id, `✓ ${label}`);
        return send(`💬 ${h(item.header ?? 'Answer')}: <b>${h(label)}</b>. ${h(result)}`, { html: true });
      }
      case 'qs': {
        // qs|KEY|questionId: let the agent decide everything still open
        const [, key, qid] = (q.data ?? '').split('|');
        if (pendingQuestion(key)?.id !== qid) {
          await api.finishButtons(chatId, msgId);
          return done('That question was already answered.');
        }
        await api.finishButtons(chatId, msgId);
        return done(`🤷 ${answerQuestion(key, { skipAll: true, questionId: qid })}`);
      }
      case 'pa':
        return done(await A.pauseAgent(a));
      case 're':
        return done(A.resumeAgent(a));
      case 'st':
        await api.answerCallback(q.id);
        return askConfirm(`Stop the agent working on ${a}?`, () => A.stopAgent(a));
      case 'pr': {
        await api.answerCallback(q.id);
        const card = getCard(a);
        return askConfirm(`Push ${card?.branch ?? 'the branch'} and open a draft PR for ${a}?`, () => A.openPullRequest(a));
      }
      case 'pp': {
        // Check what the push would do first (it fetches from GitHub), then ask; errors such as "nothing to push" go to the catch below.
        const push = await A.preparePush(a);
        await api.answerCallback(q.id);
        return askConfirm(push.question, push.run);
      }
      default:
        return void api.answerCallback(q.id);
    }
  } catch (err) {
    await api.answerCallback(q.id);
    await send(`⚠️ ${(err as Error).message}`);
  }
}

// ---------- notifications ----------

function snippet(text: string | null, max = 500): string {
  if (!text) return '';
  const clean = text.replace(/\n{3,}/g, '\n\n').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

async function onStageFinished(ev: StageFinished) {
  const t = getSettings().telegram;
  const card = getCard(ev.key);
  if (!api || !t.chatId || !card || ev.status === 'cancelled') return;
  const title = A.columnTitle(ev.stage);
  const thread = { key: ev.key, stage: ev.stage };
  const head = `<b>${h(ev.key)}</b> · ${title}`;
  const summary = h(card.ticket.summary);

  if (ev.status === 'failed') {
    if (!t.notify.failures) return;
    return send(`❌ ${head} failed\n${summary}\n\n${h(ev.error ?? 'Unknown error')}`, {
      html: true, thread, keyboard: [[{ text: `▶ Re-run ${title}`, callback_data: `rr|${ev.key}|${ev.stage}` }]],
    });
  }

  // A follow-up that was only answered: send the answer, not the unchanged output.
  if (ev.reply !== undefined) {
    if (!t.notify.stageDone) return;
    return send(`💬 ${head}\n${summary}\n\n${h(snippet(ev.reply, 3500))}`, {
      html: true, thread,
      keyboard: [...(prOpen(card) && !isRunning(ev.key) ? [pushRow(ev.key)] : []), [{ text: '📄 Full output', callback_data: `out|${ev.key}|${ev.stage}` }]],
    });
  }

  if (ev.verdict?.code === 'NEEDS_INPUT') {
    if (!t.notify.needsInput) return;
    return send(`❓ ${head} needs your input\n${summary}\n\n${h(ev.verdict.detail ?? 'See the output.')}\n\n<i>Reply to this message to answer.</i>`, {
      html: true, thread, keyboard: [[{ text: '📄 Show output', callback_data: `out|${ev.key}|${ev.stage}` }]],
    });
  }

  // YOLO decides what's next; its own notice covers stops and the finish.
  const yolo = yoloOn(card) && card.pipeline;
  if (yolo && (card.pipeline!.state === 'stopped' || card.pipeline!.state === 'finished')) return;
  const testsFailed = ev.stage === 'testing' && ev.verdict?.code === 'FAILED';
  if (!(testsFailed ? t.notify.failures : t.notify.stageDone)) return;

  const run = card.runs[ev.stage];
  const verdict = ev.verdict && !['READY', 'APPROVED', 'PASSED', 'FAILED'].includes(ev.verdict.code)
    ? `\n<b>${h(ev.verdict.code.replace('_', ' ').toLowerCase())}</b>${ev.verdict.detail ? `: ${h(ev.verdict.detail)}` : ''}`
    : testsFailed && ev.verdict!.detail ? `\n\n${h(ev.verdict!.detail)}` : '';
  const body = t.includeDetails ? `\n\n${h(snippet(readOutput(ev.key, ev.stage)))}` : '';
  const cost = run?.costUsd !== undefined ? ` · ~$${run.costUsd.toFixed(2)}` : '';
  const next = yolo && card.pipeline!.state === 'running' && isRunning(ev.key) ? `\n\n⚡ YOLO continues: ${A.columnTitle(card.column)} started.` : '';
  const keyboard: Keyboard = [...nextStepButtons(ev.key, ev.stage), [{ text: '📄 Full output', callback_data: `out|${ev.key}|${ev.stage}` }]];
  const outcome = testsFailed ? `❌ ${head}: tests failed` : ev.stage === 'testing' && ev.verdict?.code === 'PASSED' ? `✅ ${head}: tests passed` : `✅ ${head} done`;
  return send(`${outcome} (${h(A.modelName(run?.model ?? ''))}${cost})\n${summary}${verdict}${body}${next}`, { html: true, thread, keyboard });
}

async function onNoticeMessage(n: Notice) {
  const t = getSettings().telegram;
  if (!api || !t.chatId) return;
  if (n.type === 'question') {
    if (!t.notify.needsInput) return;
    const { question: pq } = n;
    const summary = h(getCard(n.key)?.ticket.summary ?? '');
    for (const [i, item] of pq.items.entries()) {
      const counter = pq.items.length > 1 ? ` (${i + 1}/${pq.items.length})` : '';
      const options = item.options.map((o, oi) => `${oi + 1}. <b>${h(o.label)}</b>${o.description ? ` — ${h(o.description)}` : ''}`).join('\n');
      const keyboard: Keyboard = item.options.map((o, oi) => [{ text: o.label.slice(0, 60), callback_data: `qa|${n.key}|${pq.id}|${i}|${oi}` }]);
      keyboard.push([{ text: '🤷 Let the agent decide', callback_data: `qs|${n.key}|${pq.id}` }]);
      await send(
        `❓ <b>${h(n.key)}</b> · ${A.columnTitle(n.stage)} is asking${counter}\n${summary}\n\n` +
          `${item.header ? `<b>${h(item.header)}</b>: ` : ''}${h(item.question)}\n\n${options}\n\n` +
          `👇 <b>Tap a button to answer.</b> The agent is waiting.\n` +
          `<i>${item.multiSelect ? 'To pick several, reply to this message with them. ' : ''}` +
          `A separate typed message won't reach the agent; for your own answer, reply to this message (swipe left on it).</i>`,
        { html: true, keyboard, thread: { key: n.key, stage: n.stage, question: { id: pq.id, index: i } } },
      );
    }
    return;
  }
  if (n.type === 'pipeline') {
    if (!t.notify.yolo || n.reason.startsWith('Needs your input')) return; // the question was sent already
    const thread = { key: n.key, stage: n.stage };
    if (n.state === 'finished') {
      return send(`⚡ <b>${h(n.key)}</b> YOLO finished\n${h(getCard(n.key)?.ticket.summary ?? '')}\n\n${h(n.reason)}`, {
        html: true, thread,
        keyboard: [
          [{ text: '🚀 Push & open draft PR', callback_data: `pr|${n.key}` }],
          [
            ...(readOutput(n.key, 'review')?.trim() ? [{ text: '📄 PR description', callback_data: `out|${n.key}|review` }] : []),
            { text: '🧪 Test report', callback_data: `out|${n.key}|testing` },
          ],
        ],
      });
    }
    return send(`⚡ <b>${h(n.key)}</b> YOLO stopped in ${A.columnTitle(n.stage)}\n\n${h(n.reason)}`, {
      html: true, thread,
      keyboard: [[{ text: `▶ Re-run ${A.columnTitle(n.stage)}`, callback_data: `rr|${n.key}|${n.stage}` }, { text: '📄 Output', callback_data: `out|${n.key}|${n.stage}` }]],
    });
  }
  if (n.type === 'prMerged' && t.notify.prMerged) {
    return send(`🎉 <b>${h(n.key)}</b> PR merged\n${h(n.summary)}. Card moved to Done.`, { html: true });
  }
  if (n.type === 'usageHigh' && t.notify.usage) {
    const label = n.window === 'five_hour' ? '5-hour' : n.window === 'seven_day' ? 'weekly' : n.window;
    const reset = n.resetsAt ? ` It resets ${new Date(n.resetsAt).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.` : '';
    return send(`⚠️ Your Claude ${label} usage is at ${Math.round(n.utilization * 100)}%.${reset}`);
  }
}
