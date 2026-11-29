// Plain-language chat with Flowboard from Telegram: a small model (Haiku) with Flowboard's actions as tools.
// Actions that can't be undone (stop an agent, push & open a PR) only ask for confirmation; the user
// confirms with buttons, never the model.
import crypto from 'node:crypto';
import os from 'node:os';
import { createSdkMcpServer, query, tool, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { COLUMNS } from '../../shared/types.ts';
import { startChatRun } from '../chat-runs.ts';
import { toLogEvents } from '../runner.ts';
import { getSettings } from '../store.ts';
import { tagAgentProcess } from '../system-stats.ts';
import { recordRateLimit, recordRun } from '../usage.ts';
import * as A from './actions.ts';

export interface ChatContext {
  /** Sends the user a ✅/❌ prompt; `run` happens only if they press ✅. */
  confirm: (question: string, run: () => Promise<string> | string) => Promise<void>;
}

const MODEL = 'claude-haiku-5-5';
const IDLE_RESET_MS = 30 * 60_000;
const MAX_TURNS_PER_SESSION = 20;

let session: { id?: string; lastAt: number; turns: number } = { lastAt: 0, turns: 0 };

export function resetChat() {
  session = { lastAt: 0, turns: 0 };
}

const ok = (text: string) => ({ content: [{ type: 'text' as const, text }] });
const fail = (err: unknown) => ({ content: [{ type: 'text' as const, text: `Error: ${(err as Error).message}` }], isError: true });
const safe = (fn: () => Promise<string> | string) => async () => {
  try {
    return ok(await fn());
  } catch (err) {
    return fail(err);
  }
};

const columnEnum = z.enum(COLUMNS);
const columnDesc = 'one of: todo, brainstorm, plan, build, review, testing, done';
const ticketDesc = 'Ticket key like "PROJ-890", just the number "890", or words from its title';

function buildTools(ctx: ChatContext) {
  return [
    tool('list_tickets', `List tickets in a board column (${columnDesc}) or "all".`, { column: z.union([columnEnum, z.literal('all')]) },
      async ({ column }) => safe(() => (column === 'all' ? A.describeBoard() : A.describeColumn(column)))()),
    tool('board_overview', 'How many tickets are in each column, and the ones in progress.', {},
      async () => safe(() => A.describeBoard())()),
    tool('ticket_details', 'Status of one ticket: Jira fields, each stage run and its result, YOLO, branch, PR.', { ticket: z.string().describe(ticketDesc) },
      async ({ ticket }) => safe(() => A.describeTicket(A.resolveTicket(ticket)))()),
    tool('list_agents', 'Running and paused agents with what each is doing.', {},
      async () => safe(() => A.describeAgents())()),
    tool('move_ticket', `Move a ticket to a column (${columnDesc}). Moving into a stage starts that stage's agent, like dragging the card on the board.`,
      { ticket: z.string().describe(ticketDesc), to: columnEnum },
      async ({ ticket, to }) => safe(() => A.moveTicket(ticket, to))()),
    tool('message_agent', "Send a message to a ticket's agent: answers its waiting question if it asked one, steers it if it's running or paused, otherwise sends a follow-up to its latest stage.",
      { ticket: z.string().describe(ticketDesc), text: z.string(), stage: columnEnum.optional().describe('Only to pick a specific earlier stage') },
      async ({ ticket, text, stage }) => safe(() => A.messageAgent(ticket, text, stage))()),
    tool('pause_agent', "Pause a ticket's running agent (it keeps its context).", { ticket: z.string().describe(ticketDesc) },
      async ({ ticket }) => safe(() => A.pauseAgent(ticket))()),
    tool('resume_agent', "Resume a ticket's paused agent.", { ticket: z.string().describe(ticketDesc) },
      async ({ ticket }) => safe(() => A.resumeAgent(ticket))()),
    tool('stop_agent', "Ask the user to confirm stopping a ticket's agent. It is NOT stopped until they press ✅.", { ticket: z.string().describe(ticketDesc) },
      async ({ ticket }) => safe(async () => {
        const card = A.resolveTicket(ticket);
        await ctx.confirm(`Stop the agent working on ${card.key}?`, () => A.stopAgent(card.key));
        return `Asked the user to confirm stopping ${card.key} with buttons. Nothing has happened yet.`;
      })()),
    tool('open_pull_request', 'Ask the user to confirm pushing the branch and opening a draft PR (after Review or Testing). Nothing happens until they press ✅.',
      { ticket: z.string().describe(ticketDesc) },
      async ({ ticket }) => safe(async () => {
        const card = A.resolveTicket(ticket);
        await ctx.confirm(`Push ${card.branch ?? 'the branch'} and open a draft PR for ${card.key}?`, () => A.openPullRequest(card.key));
        return `Asked the user to confirm opening the PR for ${card.key} with buttons. Nothing has happened yet.`;
      })()),
    tool('push_to_pr', "Ask the user to confirm pushing a ticket's new commits (for example an amended commit) to its open PR. Nothing happens until they press ✅.",
      { ticket: z.string().describe(ticketDesc) },
      async ({ ticket }) => safe(async () => {
        const card = A.resolveTicket(ticket);
        const push = await A.preparePush(card.key);
        await ctx.confirm(push.question, push.run);
        return `Asked the user to confirm the push to ${card.key}'s PR with buttons. Nothing has happened yet.`;
      })()),
    tool('stage_output', "Read a ticket's stage output (brainstorm, plan, build report, PR description, test report). Latest stage if none given.",
      { ticket: z.string().describe(ticketDesc), stage: columnEnum.optional() },
      async ({ ticket, stage }) => safe(() => A.stageOutput(ticket, stage, 6000))()),
    tool('usage', 'Claude plan usage limits and Flowboard spend.', {},
      async () => safe(() => A.usageText())()),
  ];
}

function systemPrompt(): string {
  return [
    "You are Flowboard's assistant in Telegram. Flowboard is the user's local board that runs Claude agents on their Jira tickets",
    'through the stages To Do → Brainstorm → Plan → Build → Review → Testing → Done.',
    `Stages and their default models: ${A.stageNames()}. Jira project keys: ${A.projectKeys().join(', ') || 'unknown'}.`,
    'Use the tools to answer and to act. Do what the user asks directly; don\'t ask for confirmation yourself: the tools that need it',
    '(stop_agent, open_pull_request, push_to_pr) send the user buttons. A bare number like "890" means the ticket with that number.',
    'If a tool returns an error, say what went wrong in one line.',
    'Be brief: after an action, confirm what happened in one or two lines, without commentary on earlier results.',
    'Reply in plain text for a phone screen: short, no markdown headings or tables, no ** bold. Simple "•" lists are fine.',
    `Today is ${new Date().toDateString()}.`,
  ].join(' ');
}

/**
 * Answers one Telegram message. Keeps a short conversation memory so "move it to plan" works.
 * The run shows in the dashboard's Agents bar, where it can be stopped.
 */
export async function chat(text: string, ctx: ChatContext): Promise<string> {
  if (Date.now() - session.lastAt > IDLE_RESET_MS || session.turns >= MAX_TURNS_PER_SESSION) resetChat();
  const settings = getSettings();
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'flowboard/0.1.0' };
  if (settings.anthropicApiKey) env.ANTHROPIC_API_KEY = settings.anthropicApiKey;

  const tools = buildTools(ctx);
  const server = createSdkMcpServer({ name: 'flowboard', version: '0.1.0', tools });
  async function* input(): AsyncGenerator<SDKUserMessage> {
    yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null } as SDKUserMessage;
  }

  const cwd = os.tmpdir();
  const run = startChatRun({ source: 'telegram', prompt: text, model: MODEL, effort: 'low' });
  let reply = '';
  let failed = false;
  // A known session ID on the command line lets the System panel show this reply's CPU and memory.
  const sessionTag = session.id ?? crypto.randomUUID();
  const untag = tagAgentProcess(sessionTag, `chat:${run.id}`, 'Telegram reply');
  try {
    const q = query({
      prompt: input(),
      options: {
        model: MODEL,
        effort: 'low',
        systemPrompt: systemPrompt(),
        tools: [], // no file or shell tools: only Flowboard's
        mcpServers: { flowboard: server },
        allowedTools: tools.map((t) => `mcp__flowboard__${t.name}`),
        settingSources: [], // don't load the user's Claude Code settings, plugins or MCP servers here
        cwd,
        resume: session.id,
        sessionId: session.id ? undefined : sessionTag,
        maxTurns: 10,
        abortController: run.abortController,
        env,
      },
    });
    for await (const msg of q) {
      if (msg.type === 'system' && msg.subtype === 'init') session.id = msg.session_id;
      if (msg.type === 'rate_limit_event') recordRateLimit(msg.rate_limit_info);
      for (const ev of toLogEvents(msg, cwd)) run.log(ev);
      if (msg.type === 'result') {
        recordRun(msg.session_id, msg.modelUsage);
        if (msg.subtype === 'success') reply = msg.result;
        else {
          failed = true;
          reply = `Sorry, that didn't work (${msg.subtype}).`;
        }
      }
    }
  } catch (err) {
    if (!run.stopped) {
      run.finish('failed', (err as Error).message);
      throw err;
    }
  } finally {
    untag();
  }
  session.lastAt = Date.now();
  session.turns += 1;
  if (run.stopped) {
    run.finish('cancelled', 'Stopped from the dashboard.');
    return '⏹ Stopped from the Flowboard dashboard before replying.';
  }
  run.finish(failed ? 'failed' : 'done', failed ? reply : 'Reply sent to Telegram.');
  return reply.trim() || 'Done.';
}
