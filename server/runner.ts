// Runs a workflow stage for a ticket with the Claude Agent SDK.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import {
  createSdkMcpServer, query, tool, type CanUseTool, type Query, type SDKMessage, type SDKResultMessage, type SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type { Card, Column, LogEvent, PushPreview, RunStatus, StageId, Ticket, TicketDetail, ToolPolicy, Verdict, VerdictCode } from '../shared/types.ts';
import { isActiveStatus, STAGE_IDS } from '../shared/types.ts';
import { getTicketDetail } from './jira.ts';
import { listInstalledPlugins, pluginsForSkills } from './skills.ts';
import { recordAccount, recordRateLimit, recordRun } from './usage.ts';
import { answerQuestion, askUser, pendingQuestion } from './questions.ts';
import { imagesSection, prepareTicketImages, withImages, type PreparedImages } from './images.ts';
import { tagAgentProcess } from './system-stats.ts';
import {
  addKnownSkills, appendLog, imageModeOf, getCard, getSettings, getStages, readOutput, resetLog, runDir,
  updateCard, worktreeDir, writeOutput,
} from './store.ts';
import {
  branchChanges, branchName, commitAll, commitsAhead, comparePushed, detectBaseBranch, ensureWorktree, isGitRepo, openDraftPr, pushBranch,
  removeWorktree, rewordLastCommit, uncommittedFiles,
} from './git.ts';

/** Feeds user messages into a running session (Agent SDK streaming input mode). */
class InputChannel implements AsyncIterable<SDKUserMessage> {
  private queue: SDKUserMessage[] = [];
  private waiting?: (r: IteratorResult<SDKUserMessage>) => void;
  closed = false;

  push(text: SDKUserMessage['message']['content']) {
    if (this.closed) throw new Error('This run has already finished. Send your message as a follow-up instead.');
    const msg = { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null } as SDKUserMessage;
    if (this.waiting) {
      const w = this.waiting;
      this.waiting = undefined;
      w({ value: msg, done: false });
    } else this.queue.push(msg);
  }

  close() {
    this.closed = true;
    const w = this.waiting;
    this.waiting = undefined;
    w?.({ value: undefined, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        if (this.queue.length) return Promise.resolve({ value: this.queue.shift()!, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => (this.waiting = resolve));
      },
    };
  }
}

interface ActiveRun {
  stage: StageId;
  abort: AbortController;
  input: InputChannel;
  query?: Query;
  paused: boolean;
}

const active = new Map<string, ActiveRun>();

export function isRunning(key: string) {
  return active.has(key);
}

/** Paused, or waiting to resume after a restart: the run isn't finished but has no live process. */
export function isWaiting(key: string) {
  return !!detachedStage(key);
}

// ---------- tool permissions ----------
// 'Agent' lets skills hand work to subagents; their tool calls go through the same policy.
const TOOLS: Record<ToolPolicy, string[]> = {
  'read-only': ['Read', 'Glob', 'Grep', 'Bash', 'TodoWrite', 'WebSearch', 'WebFetch', 'Agent', 'Skill', 'AskUserQuestion'],
  edit: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'TodoWrite', 'WebSearch', 'WebFetch', 'Agent', 'Skill', 'AskUserQuestion'],
};
// Always allowed by the policy below; Edit/Write/Bash get checked per call.
const SAFE_TOOLS = new Set(['Read', 'Glob', 'Grep', 'TodoWrite', 'WebSearch', 'WebFetch', 'Skill', 'Agent', 'Task']);
// Deny rules win over allow rules, including any from the user's own Claude Code settings.
const DENY_RULES = ['Bash(git push:*)', 'Bash(gh:*)', 'Bash(sudo:*)', 'Bash(git remote:*)', 'Bash(git worktree:*)'];

const READ_ONLY_COMMANDS = [
  'git log', 'git show', 'git diff', 'git status', 'git blame', 'git branch', 'git rev-parse', 'git ls-files',
  'git grep', 'ls', 'cat', 'head', 'tail', 'wc', 'find', 'grep', 'rg', 'tree', 'pwd', 'echo', 'sed -n', 'jq',
  'file', 'sort', 'uniq', 'cut', 'awk',
];

function isReadOnlyCommand(command: string): boolean {
  const cmd = command.replace(/\s2>&1/g, '').replace(/\s2>\s*\/dev\/null/g, '');
  if (/[>`]|\$\(|<\(/.test(cmd)) return false; // redirection or command substitution
  if (/\s-(delete|exec|execdir|ok)\b/.test(cmd)) return false; // find side effects
  if (/\bsed\b.*\s-i/.test(cmd) || /\bawk\b.*system\(/.test(cmd)) return false;
  return cmd
    .split(/\|\||&&|;|\|/)
    .map((s) => s.trim())
    .filter(Boolean)
    .every((seg) => READ_ONLY_COMMANDS.some((p) => seg === p || seg.startsWith(p + ' ')));
}

// Testing reports on the branch without changing it, so git commands that rewrite it are blocked there.
const CHANGES_BRANCH = /\bgit\s+(commit|reset|rebase|merge|cherry-pick|revert|am)\b/;

const DANGEROUS = [
  /\bgit\s+push\b/, /\bgh\s/, /\bsudo\b/, /\bgit\s+remote\b/, /\bgit\s+worktree\b/, /\bgit\s+config\s+--global\b/,
  /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\s+(\/|~|\$HOME)(\s|$|\/\s*$)/, /\bcurl\b[^|]*\|\s*(ba|z)?sh\b/,
];

function within(dir: string, file: string): boolean {
  const rel = path.relative(dir, path.resolve(dir, file));
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** `writable`: folders outside the worktree the agent may also write to (Testing's test files). */
function makePolicy(policy: ToolPolicy, cwd: string, who: { key: string; stage: StageId }, writable: string[] = []): CanUseTool {
  return async (toolName, input, { signal }) => {
    if (SAFE_TOOLS.has(toolName)) return { behavior: 'allow', updatedInput: input };
    if (toolName === 'AskUserQuestion') {
      if (!getSettings().askQuestions) {
        return { behavior: 'deny', message: 'Asking questions mid-run is turned off. Make a reasonable assumption, continue, and list the question in your final output.' };
      }
      return askUser(who.key, who.stage, input, signal); // waits until the user answers
    }
    if (toolName === 'Bash') {
      const command = String(input.command ?? '');
      if (policy === 'read-only') {
        return isReadOnlyCommand(command)
          ? { behavior: 'allow', updatedInput: input }
          : { behavior: 'deny', message: 'This stage is read-only: only read-only shell commands (git log/diff/show, ls, cat, grep, find...) are allowed. Do not modify anything.' };
      }
      if (who.stage === 'testing' && CHANGES_BRANCH.test(command)) {
        return {
          behavior: 'deny',
          message: 'The Testing stage checks the branch without changing it: committing and rewriting history are blocked. Report what fails instead of fixing it. ' +
            `If the user asks to change the last commit's message, use the ${REWORD_TOOL} tool, which is allowed here. ` +
            'For other changes to commits, tell them to ask in the Build tab.',
        };
      }
      const bad = DANGEROUS.find((re) => re.test(command));
      return bad
        ? {
            behavior: 'deny',
            message: `Blocked by Flowboard policy (${bad.source}). Agents never push: the user does, with Flowboard's ` +
              '"Push & open draft PR" button, and once the PR is open, its "Push to PR" button.',
          }
        : { behavior: 'allow', updatedInput: input };
    }
    if (toolName === `mcp__flowboard__${REWORD_TOOL}`) return { behavior: 'allow', updatedInput: input }; // only offered to edit stages
    if (toolName === 'Edit' || toolName === 'Write') {
      if (policy === 'read-only') return { behavior: 'deny', message: 'This stage is read-only. Do not modify files.' };
      const file = String(input.file_path ?? '');
      return within(cwd, file) || writable.some((dir) => path.isAbsolute(file) && within(dir, file))
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: `Only files inside the ticket worktree (${cwd}) may be changed.` };
    }
    return { behavior: 'deny', message: `${toolName} is not enabled for this stage.` };
  };
}

// ---------- Flowboard's own tools for stage agents ----------
const REWORD_TOOL = 'reword_last_commit';

const isPrOpen = (card: Card) => !!card.prUrl && card.prState !== 'MERGED' && card.prState !== 'CLOSED';

/** Tools Flowboard carries out itself, offered to the stages that work in the ticket's worktree. */
function flowboardTools(key: string, stage: StageId) {
  return createSdkMcpServer({
    name: 'flowboard',
    version: '0.1.0',
    tools: [
      tool(
        REWORD_TOOL,
        "Change the message of the ticket branch's last commit, when the user asks for it. Only the message changes: the code, and any " +
          'staged or unstaged changes, stay out of the commit. Allowed in every stage, including Testing. It does not push: when the PR ' +
          'is open, tell the user to click "⬆ Push to PR" in the card drawer, which shows that the old commit gets replaced and force-pushes safely.',
        { message: z.string().min(1).describe('The whole new commit message: the subject line, then a blank line and the body') },
        async ({ message }) => {
          try {
            const card = getCard(key)!;
            if (!card.worktreePath || !card.branch || !card.baseBranch) throw new Error('This ticket has no branch yet: run Build first.');
            const { from, to } = await rewordLastCommit(card.worktreePath, card.branch, card.baseBranch, message);
            const subject = message.trim().split('\n')[0];
            const open = isPrOpen(card);
            appendLog(key, stage, {
              ts: new Date().toISOString(), kind: 'system',
              text: `✏️ Reworded the last commit (${from} → ${to}): ${subject}${open ? '. Click ⬆ Push to PR to update the PR.' : ''}`,
            });
            const next = open
              ? 'The PR on GitHub still has the old commit until the user clicks "⬆ Push to PR" in the card drawer: tell them that.'
              : 'Nothing was pushed.';
            return { content: [{ type: 'text' as const, text: `Done: the last commit is now ${to} ("${subject}"), replacing ${from}. ${next}` }] };
          } catch (err) {
            return { content: [{ type: 'text' as const, text: `Error: ${(err as Error).message}` }], isError: true };
          }
        },
      ),
    ],
  });
}

// ---------- prompts ----------
const STAGE_TITLES: Record<StageId, string> = {
  brainstorm: 'Brainstorm (output of the brainstorm stage)',
  plan: 'Plan (output of the plan stage)',
  build: 'Build report (output of the build stage)',
  review: 'Review',
  testing: 'Test report (output of the testing stage)',
};

const OUTPUT_NAMES: Record<StageId, string> = {
  brainstorm: 'brainstorm', plan: 'plan', build: 'build report', review: 'PR description', testing: 'test report',
};

export function buildPrompt(ticket: TicketDetail, stage: StageId, extra?: string, images?: PreparedImages): string {
  const parts: string[] = [];
  parts.push(`# ${ticket.key}: ${ticket.summary}`);
  const meta = [
    `Type: ${ticket.issueType}`,
    ticket.priority && `Priority: ${ticket.priority}`,
    `Status: ${ticket.status}`,
    ticket.dueDate && `Due: ${ticket.dueDate}`,
  ].filter(Boolean).join(' · ');
  const lines = [meta, `Link: ${ticket.url}`];
  if (ticket.parent) lines.push(`Parent: ${ticket.parent.key} ${ticket.parent.summary}${ticket.parent.issueType ? ` (${ticket.parent.issueType})` : ''}`);
  if (ticket.labels.length) lines.push(`Labels: ${ticket.labels.join(', ')}`);
  if (ticket.components.length) lines.push(`Components: ${ticket.components.join(', ')}`);
  if (ticket.fixVersions.length) lines.push(`Fix versions: ${ticket.fixVersions.join(', ')}`);
  if (ticket.affectsVersions.length) lines.push(`Affects versions: ${ticket.affectsVersions.join(', ')}`);
  parts.push(lines.join('\n'));
  parts.push(`## Description\n\n${ticket.description || '(no description)'}`);
  if (ticket.environment) parts.push(`## Environment\n\n${ticket.environment}`);
  // Custom fields often hold acceptance criteria, story points, sprint…
  const fields = ticket.extraFields.filter((f) => f.value.length < 4000);
  if (fields.length) {
    parts.push('## Other fields\n\n' + fields.map((f) => (f.value.includes('\n') ? `**${f.name}:**\n${f.value}` : `**${f.name}:** ${f.value}`)).join('\n'));
  }
  if (ticket.subtasks.length) {
    parts.push('## Subtasks\n\n' + ticket.subtasks.map((s) => `- ${s.key} [${s.status}] ${s.summary}`).join('\n'));
  }
  if (ticket.links.length) {
    parts.push('## Linked issues\n\n' + ticket.links.map((l) => `- ${l.relation} ${l.key} [${l.status}] ${l.summary}`).join('\n'));
  }
  const section = images && imagesSection(images);
  if (section) parts.push(section);
  const handled = new Set(images?.images.map((i) => i.filename) ?? []);
  const others = ticket.attachments.filter((a) => !handled.has(a.filename));
  if (others.length) {
    parts.push('## Other attachments (in Jira, not downloaded)\n\n' + others.map((a) => `- ${a.filename} (${a.mimeType})`).join('\n'));
  }
  if (ticket.comments.length) {
    const recent = ticket.comments.slice(-15);
    parts.push(
      `## Comments (oldest first${recent.length < ticket.comments.length ? `, last ${recent.length} of ${ticket.comments.length}` : ''})\n\n` +
        recent.map((c) => `**${c.author}** (${c.created.slice(0, 10)}):\n${c.body}`).join('\n\n'),
    );
  }
  for (const prev of STAGE_IDS.slice(0, STAGE_IDS.indexOf(stage))) {
    const out = readOutput(ticket.key, prev);
    if (out?.trim()) parts.push(`## ${STAGE_TITLES[prev]}\n\n${out.trim()}`);
  }
  if (extra?.trim()) parts.push(`## Additional instructions from the user for this stage\n\n${extra.trim()}`);
  parts.push(`Carry out the ${stage.toUpperCase()} stage for ${ticket.key} as described in your instructions.`);
  return parts.join('\n\n');
}

/** The last line of a follow-up answer that leaves the stage's saved output and verdict as they were. */
const KEEP_OUTPUT = 'OUTPUT: UNCHANGED';
const KEEP_OUTPUT_LINE = /^\s*[`*_]*OUTPUT:\s*UNCHANGED[`*_]*\s*$/;

/**
 * `canReply`: the stage already has an output that the message may not need to change. Then a question
 * (or a request the stage can't carry out) gets a short answer instead of the whole output again.
 */
function followUpPrompt(text: string, canReply: boolean, card: Card, canReword: boolean): string {
  const full = 'reply with the complete, updated final output for this stage. It replaces the previous output, so include everything, not just the changes.';
  const pr = (isPrOpen(card)
    ? ` This ticket's pull request is open (${card.prUrl}). You can't push: the user pushes new commits to it, an amended commit included, ` +
      'with the "⬆ Push to PR" button in the card drawer.'
    : '') +
    (canReword ? ` To change the last commit's message, use the ${REWORD_TOOL} tool: it's allowed in this stage.` : '');
  if (!canReply) return `${text}\n\n(When you are done, ${full}${pr})`;
  return (
    `${text}\n\n(If this message asks you to change or redo this stage's work, ${full} ` +
    "If it only asks a question, or asks for something you can't or shouldn't do in this stage, answer it in a few lines instead: " +
    `don't repeat the output, and make the last line of your reply exactly ${KEEP_OUTPUT} instead of the STATUS line. ` +
    `The saved output and its status then stay as they are.${pr})`
  );
}

/** A follow-up answer that ends with OUTPUT: UNCHANGED, without that line (and any STATUS line); undefined otherwise. */
function replyOnly(text: string): string | undefined {
  const lines = text.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 4); i--) {
    if (!KEEP_OUTPUT_LINE.test(lines[i])) continue;
    lines.splice(i, 1);
    return extractVerdict(lines.join('\n')).output.trim();
  }
  return undefined;
}

function fill(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, k: string) => vars[k] ?? '');
}

// ---------- SDK messages → log lines ----------
function describeTool(name: string, input: Record<string, unknown>, cwd: string): string {
  const rel = (p: unknown) => (typeof p === 'string' ? path.relative(cwd, p) || p : '');
  switch (name) {
    case 'Read':
    case 'Edit':
    case 'Write':
      return `${name} ${rel(input.file_path)}`;
    case 'Bash':
      return `$ ${input.command}`;
    case 'Grep':
      return `Grep "${input.pattern}"${input.path ? ` in ${rel(input.path)}` : ''}`;
    case 'Glob':
      return `Glob ${input.pattern}`;
    case 'WebFetch':
      return `WebFetch ${input.url}`;
    case 'WebSearch':
      return `WebSearch "${input.query}"`;
    case 'Skill':
      return `Skill: ${input.skill ?? input.command ?? input.name ?? ''}`;
    case 'TodoWrite': {
      const todos = (input.todos as { content: string; status: string }[] | undefined) ?? [];
      const mark = (s: string) => (s === 'completed' ? '✓' : s === 'in_progress' ? '→' : '·');
      return 'Todos\n' + todos.map((t) => `${mark(t.status)} ${t.content}`).join('\n');
    }
    default:
      if (name.startsWith('mcp__')) {
        // mcp__flowboard__move_ticket {"ticket":"890","to":"plan"} → move_ticket(ticket: 890, to: plan)
        const args = Object.entries(input).map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
        return `${name.replace(/^mcp__.+?__/, '')}(${args.join(', ')})`.slice(0, 300);
      }
      return `${name} ${JSON.stringify(input).slice(0, 200)}`;
  }
}

function explainApiError(code: string): string {
  switch (code) {
    case 'rate_limit':
      return 'Usage limit reached. On a Claude plan, wait for your limit to reset, or switch this stage to a smaller model (Haiku 5.5) or lower effort.';
    case 'billing_error':
      return 'Billing problem: the API key has no credits. Add credits at console.anthropic.com, or remove the key in Settings to use your Claude plan instead.';
    case 'model_not_found':
      return 'This model isn’t available to your account or plan. Pick another model in Stage settings.';
    case 'authentication_failed':
      return 'Not signed in to Claude. Add an API key in Settings, or sign in to Claude Code on this machine (run `claude` and use /login).';
    case 'overloaded':
      return 'Claude is overloaded right now. Try again in a minute.';
    default:
      return `API error: ${code}`;
  }
}

export function toLogEvents(msg: SDKMessage, cwd: string): LogEvent[] {
  const ts = new Date().toISOString();
  if (msg.type === 'assistant' && !msg.parent_tool_use_id) {
    const out: LogEvent[] = [];
    for (const block of msg.message.content) {
      const text = block.type === 'text' ? block.text.split('\n').filter((l) => !KEEP_OUTPUT_LINE.test(l)).join('\n') : '';
      if (text.trim()) out.push({ ts, kind: 'text', text });
      if (block.type === 'tool_use') {
        out.push({ ts, kind: 'tool', text: describeTool(block.name, block.input as Record<string, unknown>, cwd) });
      }
    }
    if (msg.error) out.push({ ts, kind: 'error', text: explainApiError(msg.error), isError: true });
    return out;
  }
  if (msg.type === 'user' && !msg.parent_tool_use_id && Array.isArray(msg.message.content)) {
    const out: LogEvent[] = [];
    for (const block of msg.message.content) {
      if (block.type !== 'tool_result') continue;
      const text =
        typeof block.content === 'string'
          ? block.content
          : (block.content ?? []).map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
      out.push({ ts, kind: 'tool_result', text: text.length > 1500 ? text.slice(0, 1500) + '\n…' : text, isError: !!block.is_error });
    }
    return out;
  }
  return [];
}

// ---------- closing STATUS line (read by the YOLO pipeline) ----------
const STATUS_RULES: Record<StageId, string> = {
  brainstorm:
    'STATUS: READY   (the next stage can proceed; your assumptions are written above)\n' +
    'STATUS: NEEDS_INPUT: <the one question you need answered>   (only if no safe assumption exists)',
  plan:
    'STATUS: READY   (the plan can be built as written)\n' +
    'STATUS: NEEDS_INPUT: <the one question you need answered>   (only if no safe assumption exists)',
  build:
    'STATUS: READY   (implemented and committed; tests pass, or the project has none)\n' +
    'STATUS: TESTS_FAILING: <short summary of what still fails>\n' +
    'STATUS: NEEDS_INPUT: <the one question you need answered>',
  review:
    'STATUS: APPROVED   (ready for a pull request; you fixed any small issues yourself)\n' +
    'STATUS: CHANGES_REQUESTED: <short list of what must change>   (problems too big to fix during review)\n' +
    'STATUS: NEEDS_INPUT: <the one question you need answered>',
  testing:
    'STATUS: PASSED   (every test case passed)\n' +
    'STATUS: FAILED: <short summary of what failed>\n' +
    'STATUS: NEEDS_INPUT: <what you need to be able to test, e.g. a running emulator or a test login>   (only when you could not test at all)',
};

function statusInstructions(stage: StageId): string {
  return (
    '\n\nEnd your final message with one last line, exactly one of:\n' + STATUS_RULES[stage] +
    '\nThis line is read by the tool and removed from the saved output. Use NEEDS_INPUT only when you truly cannot continue on a reasonable assumption.'
  );
}

const VERDICT_CODES: VerdictCode[] = ['READY', 'NEEDS_INPUT', 'TESTS_FAILING', 'APPROVED', 'CHANGES_REQUESTED', 'PASSED', 'FAILED'];

/** Pulls the last "STATUS: CODE[: detail]" line out of the agent's final message. */
export function extractVerdict(text: string): { output: string; verdict?: Verdict } {
  const lines = text.trimEnd().split('\n');
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
    const m = lines[i].trim().replace(/^[`*_]+|[`*_]+$/g, '').match(/^STATUS:\s*([A-Z_]+)\s*(?::\s*(.*))?$/);
    if (m && (VERDICT_CODES as string[]).includes(m[1])) {
      lines.splice(i, 1);
      return { output: lines.join('\n').trimEnd() + '\n', verdict: { code: m[1] as VerdictCode, detail: m[2]?.trim() || undefined } };
    }
  }
  return { output: text };
}

export interface StageFinished {
  key: string;
  stage: StageId;
  status: RunStatus;
  verdict?: Verdict;
  error?: string;
  /** Estimated cost added by this run (follow-ups report cumulative session cost, so this is the difference). */
  costDelta: number;
  followUp: boolean;
  /** A follow-up answered without changing the output: the answer. The verdict is the earlier one. */
  reply?: string;
}

/** Emits 'finished' (StageFinished) after every stage run ends: done, failed or stopped. */
export const runEvents = new EventEmitter();

// ---------- running a stage ----------
/** The summary fields kept on the card; the full ticket is fetched fresh when needed. */
function ticketFields(t: TicketDetail): Ticket {
  const { key, projectKey, summary, status, statusCategory, issueType, priority, assignee, updated, url } = t;
  return { key, projectKey, summary, status, statusCategory, issueType, priority, assignee, updated, url };
}

interface StartOptions {
  /** Continue the existing run (after a restart, or a paused run whose process is gone): keep its start time and column. */
  continueRun?: boolean;
  /** Count this as a resume after a restart (for the retry limit). */
  countResume?: boolean;
  /** Log this as a system line instead of showing the follow-up text as a user message. */
  systemLog?: string;
}

export function startStage(key: string, stage: StageId, followUp?: string, opts: StartOptions = {}) {
  const card = getCard(key);
  if (!card) throw new Error(`Unknown card ${key}`);
  if (active.has(key)) throw new Error(`${key} already has a stage running.`);
  // A run that's paused (or waiting to be resumed) has no process; don't start something else on top of it.
  const waiting = STAGE_IDS.find((s) => isActiveStatus(card.runs[s]?.status) && !(opts.continueRun && s === stage));
  if (waiting) {
    throw new Error(`${key} has a ${waiting} run that is ${card.runs[waiting]!.status === 'paused' ? 'paused' : 'still resuming'}. Resume or stop it first.`);
  }
  const def = getStages().find((s) => s.id === stage)!;
  const ov = card.overrides[stage] ?? {};
  const model = ov.model || def.model;
  const effort = ov.effort || def.effort;
  const skills = ov.skills ?? def.skills;
  const prev = card.runs[stage];
  if (followUp && !prev?.sessionId) throw new Error('Run this stage once before sending follow-ups.');
  if ((stage === 'review' || stage === 'testing') && !(card.worktreePath && fs.existsSync(card.worktreePath))) {
    throw new Error(`Run the Build stage first: ${def.title} works on the branch Build creates.`);
  }

  const startingOver = !followUp && !opts.continueRun;
  // A message about a finished stage may only need an answer; a resumed or unfinished run must still produce its output.
  const canReply = !!followUp && !opts.continueRun && !!prev?.hasOutput && prev.status === 'done';
  // Starting work again after the ticket's PR was merged or closed (e.g. the Jira ticket was reopened):
  // forget that PR so "Push & open draft PR" is offered again after Review. Open PRs are kept.
  const oldPr = startingOver && card.prUrl && (card.prState === 'MERGED' || card.prState === 'CLOSED')
    ? { url: card.prUrl, state: card.prState }
    : undefined;

  const abort = new AbortController();
  const input = new InputChannel();
  const run: ActiveRun = { stage, abort, input, paused: false };
  active.set(key, run);
  updateCard(key, (c) => {
    if (startingOver) c.column = stage; // a follow-up refines output without moving the card
    if (oldPr) Object.assign(c, { prUrl: undefined, prState: undefined, mergedAt: undefined, cleanedUpAt: undefined, cleanupNote: undefined });
    c.runs[stage] = {
      stage, status: 'running', model, effort, skills,
      sessionId: followUp ? prev!.sessionId : undefined,
      startedAt: opts.continueRun && prev ? prev.startedAt : new Date().toISOString(),
      hasOutput: followUp ? prev?.hasOutput : false,
      resumes: opts.countResume ? (prev?.resumes ?? 0) + 1 : opts.continueRun ? prev?.resumes : undefined,
    };
  });
  if (startingOver) resetLog(key, stage);
  const log = (kind: LogEvent['kind'], text: string, isError = false) =>
    appendLog(key, stage, { ts: new Date().toISOString(), kind, text, isError });
  if (opts.systemLog) log('system', opts.systemLog);
  else if (followUp) log('user', followUp);
  if (oldPr) {
    log('system', `The earlier PR was ${oldPr.state.toLowerCase()}, so it's no longer linked; you can open a new PR after Review. Earlier PR: ${oldPr.url}`);
  }

  let finished: StageFinished | undefined;
  let untag = () => {};
  void (async () => {
    let result: SDKResultMessage | undefined;
    try {
      const settings = getSettings();
      const ticket = await getTicketDetail(key);
      updateCard(key, (c) => (c.ticket = ticketFields(ticket)));

      const repo = settings.repos[ticket.projectKey];
      const repoOk = !!repo && (await isGitRepo(repo));
      let cwd: string;
      let projectConfigRoot: string | undefined;
      const current = getCard(key)!;

      if (def.tools === 'edit') {
        if (!repoOk) throw new Error(`No git repository is mapped for project ${ticket.projectKey}. Add it in Settings.`);
        const base = current.baseBranch ?? (await detectBaseBranch(repo, settings.baseBranch));
        const branch = current.branch ?? branchName(settings.branchPrefix, key, ticket.summary);
        const worktree = current.worktreePath ?? worktreeDir(key);
        if (!fs.existsSync(worktree)) log('system', `Creating worktree on branch ${branch} from ${base}`);
        await ensureWorktree({ repo, worktree, branch, base });
        updateCard(key, (c) => Object.assign(c, { repoPath: repo, baseBranch: base, branch, worktreePath: worktree }));
        cwd = worktree;
        projectConfigRoot = repo;
      } else if (current.worktreePath && fs.existsSync(current.worktreePath)) {
        cwd = current.worktreePath;
        projectConfigRoot = repo;
      } else if (repoOk) {
        cwd = repo;
      } else {
        cwd = path.join(runDir(key), 'workspace');
        fs.mkdirSync(cwd, { recursive: true });
        log('system', `No repository mapped for ${ticket.projectKey}: working from the ticket only. Map one in Settings for code context.`);
      }

      // Testing keeps the flows, scripts and screenshots it makes with the ticket's run, out of the repo (and the PR).
      const testFiles = stage === 'testing' ? path.join(runDir(key), 'testing-files') : undefined;
      if (testFiles) {
        if (startingOver) fs.rmSync(testFiles, { recursive: true, force: true });
        fs.mkdirSync(testFiles, { recursive: true });
      }

      const c = getCard(key)!;
      let instructions = fill(def.instructions, { key, baseBranch: c.baseBranch ?? 'main', branch: c.branch ?? '' });
      if (testFiles) {
        instructions +=
          `\n\nPut the test flows, scripts, screenshots and recordings you create in ${testFiles}, not in the worktree: ` +
          'that folder is kept with this ticket and stays out of the pull request. Refer to saved files by name in your report.';
      }
      instructions += statusInstructions(stage);
      if (skills.length) {
        instructions +=
          `\n\nThe user chose these skills for this stage: ${skills.map((s) => `\`${s}\``).join(', ')}. ` +
          'Before doing anything else, invoke each of them with the Skill tool and follow their guidance for this stage. ' +
          'Your final message must still follow the output format above. ' +
          (getSettings().askQuestions
            ? 'If a skill tells you to ask the user something, use the AskUserQuestion tool.'
            : 'If a skill tells you to ask the user questions, do not wait: make a reasonable assumption, keep going, and list the questions in your final output.');
      }
      instructions += getSettings().askQuestions
        ? '\n\nIf you need a decision from the user that you cannot safely assume (it changes what you build, or guessing wrong would waste the work), ' +
          'ask with the AskUserQuestion tool: the user answers from the dashboard or their phone, and you wait for the answer. ' +
          'Ask only when it matters, and group related questions into one call; for small things make a reasonable assumption and note it in your output.'
        : '';
      const env: Record<string, string | undefined> = { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'flowboard/0.1.0' };
      if (settings.anthropicApiKey) env.ANTHROPIC_API_KEY = settings.anthropicApiKey;

      // Plugin skills ("plugin:skill") need their plugin loaded, even in repos it isn't installed for.
      const plugins = pluginsForSkills(skills, repoOk ? repo : undefined);
      const installed = new Set(listInstalledPlugins().map((p) => p.name));
      const missing = skills.filter((s) => s.includes(':') && !installed.has(s.split(':')[0]));
      if (missing.length) log('system', `Not installed, skipped: ${missing.join(', ')}. Install the plugin in Claude Code (/plugin) first.`, true);

      log('system', `Starting ${def.title} · ${model} · effort ${effort}${skills.length ? ` · skills: ${skills.join(', ')}` : ''}`);
      if (plugins.length) log('system', `Loading plugin${plugins.length > 1 ? 's' : ''}: ${plugins.map((p) => path.basename(path.dirname(p.path))).join(', ')}`);
      // Ticket images: only for a new session; follow-ups and resumes already have them in their history.
      let prepared: PreparedImages = { images: [], skipped: [] };
      if (!followUp) {
        prepared = await prepareTicketImages(ticket, imageModeOf(def));
        const shown = prepared.images.filter((i) => i.inline).map((i) => i.filename);
        const files = prepared.images.filter((i) => !i.inline).map((i) => i.filename);
        if (shown.length) log('system', `🖼 Showing ${shown.length} ticket image${shown.length > 1 ? 's' : ''} to the agent: ${shown.join(', ')}`);
        if (files.length) log('system', `🖼 Saved ${files.length} ticket image${files.length > 1 ? 's' : ''} for the agent to open: ${files.join(', ')}`);
        if (prepared.skipped.length) log('system', `🖼 Not included: ${prepared.skipped.join(', ')}`);
      }
      input.push(
        followUp
          ? followUpPrompt(followUp, canReply, getCard(key)!, def.tools === 'edit')
          : withImages(buildPrompt(ticket, stage, ov.extraInstructions, prepared), prepared),
      );
      // A known session ID on the agent's command line lets the System panel credit its CPU and memory to this ticket.
      const sessionTag = followUp ? prev!.sessionId : crypto.randomUUID();
      untag = tagAgentProcess(sessionTag, `${key}:${stage}`, `${key} ${def.title}`);
      const q = query({
        prompt: input, // streaming input: lets the user send messages, pause and resume mid-run
        options: {
          cwd,
          projectConfigRoot,
          model,
          effort,
          skills,
          resume: followUp ? prev!.sessionId : undefined,
          sessionId: followUp ? undefined : sessionTag,
          abortController: abort,
          systemPrompt: { type: 'preset', preset: 'claude_code', append: instructions },
          tools: TOOLS[def.tools],
          disallowedTools: DENY_RULES,
          permissionMode: 'default',
          canUseTool: makePolicy(def.tools, cwd, { key, stage }, testFiles ? [testFiles] : []),
          mcpServers: def.tools === 'edit' ? { flowboard: flowboardTools(key, stage) } : undefined,
          plugins,
          additionalDirectories: [prepared.dir, testFiles].filter((d): d is string => !!d),
          env,
        },
      });
      run.query = q;
      void q.accountInfo().then((a) => recordAccount(a.subscriptionType)).catch(() => {});

      for await (const msg of q) {
        if (msg.type === 'system' && msg.subtype === 'init') {
          updateCard(key, (card) => card.runs[stage] && (card.runs[stage]!.sessionId = msg.session_id));
          addKnownSkills(msg.skills ?? []);
          for (const e of msg.plugin_errors ?? []) log('system', `Plugin ${e.plugin} didn't load: ${e.message}`, true);
          if (process.env.FLOWBOARD_DEBUG) log('system', `[debug] tools: ${msg.tools.join(', ')} | skills: ${(msg.skills ?? []).join(', ')}`);
          const unavailable = skills.filter((s) => !(msg.skills ?? []).includes(s));
          if (unavailable.length && msg.skills) log('system', `Skills not available in this session: ${unavailable.join(', ')}`, true);
        }
        for (const ev of toLogEvents(msg, cwd)) appendLog(key, stage, ev);
        if (msg.type === 'rate_limit_event') recordRateLimit(msg.rate_limit_info);
        if (msg.type === 'result') {
          result = msg;
          recordRun(msg.session_id, msg.modelUsage);
          // Paused: keep the session open until the user resumes, sends a message or stops.
          if (run.paused) continue;
          // The user sent messages that haven't been answered yet: another turn follows.
          if ((msg.queued_turn_count ?? 0) > 0) continue;
          input.close(); // done: let the session end
        }
      }

      if (abort.signal.aborted) throw new Error('Stopped by user.');
      if (!result) throw new Error('The agent stopped without returning a result.');
      if (result.subtype !== 'success' || result.is_error) {
        const detail = result.subtype === 'success' ? result.result : result.errors.join('; ');
        throw new Error(`Agent run ended with ${result.subtype}${detail ? `: ${detail}` : ''}`);
      }

      const reply = canReply ? replyOnly(result.result) : undefined;
      let verdict = prev?.verdict;
      if (reply === undefined) {
        const extracted = extractVerdict(result.result);
        verdict = extracted.verdict;
        writeOutput(key, stage, extracted.output);
        if (verdict) log('system', `Status: ${verdict.code}${verdict.detail ? ` · ${verdict.detail}` : ''}`);
      } else {
        log('system', `💬 Answered without changing the ${OUTPUT_NAMES[stage]}${verdict ? ` or its status (${verdict.code})` : ''}.`);
      }
      if (stage === 'build') {
        const committed = await commitLeftovers(key, cwd, {
          stage, model: stageModel(getCard(key)!, 'build'), summary: ticket.summary, notes: readOutput(key, 'build') ?? '',
        });
        if (committed) log('system', 'Committed changes the agent left uncommitted.');
      }
      if (stage === 'testing') {
        const left = await uncommittedFiles(cwd);
        if (left.length) {
          log('system', `Testing left uncommitted changes in the worktree: ${left.slice(0, 10).join(', ')}${left.length > 10 ? ` and ${left.length - 10} more` : ''}. ` +
            '"Push & open draft PR" would commit them, so undo them in the worktree if they don\'t belong in the PR.', true);
        }
      }
      log('result', `Done in ${result.num_turns} turns · $${result.total_cost_usd.toFixed(2)}`);
      updateCard(key, (card) => {
        Object.assign(card.runs[stage]!, {
          status: 'done', endedAt: new Date().toISOString(), costUsd: result!.total_cost_usd, turns: result!.num_turns,
          hasOutput: true, error: undefined, verdict, replyOnly: reply !== undefined || undefined,
        });
      });
      finished = {
        key, stage, status: 'done', verdict, followUp: !!followUp, reply,
        costDelta: result.total_cost_usd - (followUp ? prev?.costUsd ?? 0 : 0),
      };
    } catch (err) {
      const cancelled = abort.signal.aborted;
      const message = cancelled ? 'Stopped by user.' : (err as Error).message;
      log('error', message, !cancelled);
      updateCard(key, (card) => {
        Object.assign(card.runs[stage]!, {
          status: cancelled ? 'cancelled' : 'failed', endedAt: new Date().toISOString(), error: message,
          costUsd: result?.total_cost_usd ?? card.runs[stage]!.costUsd, verdict: undefined,
        });
      });
      finished = {
        key, stage, status: cancelled ? 'cancelled' : 'failed', error: message, followUp: !!followUp,
        costDelta: result ? result.total_cost_usd - (followUp ? prev?.costUsd ?? 0 : 0) : 0,
      };
    } finally {
      input.close();
      active.delete(key);
      untag();
      // After cleanup, so a listener can start the next stage right away.
      if (finished) setImmediate(() => runEvents.emit('finished', finished));
    }
  })();
}

/** The stage whose run is paused or waiting to resume, but has no live process (e.g. after a restart). */
function detachedStage(key: string): StageId | undefined {
  if (active.has(key)) return undefined;
  const card = getCard(key);
  return card ? STAGE_IDS.find((s) => isActiveStatus(card.runs[s]?.status)) : undefined;
}

/** Picks a detached run back up from its saved session (or starts it over if it never got one). */
function continueDetached(key: string, stage: StageId, text: string, systemLog?: string) {
  const prev = getCard(key)!.runs[stage]!;
  if (prev.sessionId) startStage(key, stage, text, { continueRun: true, systemLog });
  else startStage(key, stage, undefined, { continueRun: true, systemLog: systemLog ?? 'Starting over: the run had not begun its session yet.' });
}

function markDetachedEnded(key: string, stage: StageId, status: 'failed' | 'cancelled', message: string) {
  updateCard(key, (c) => {
    Object.assign(c.runs[stage]!, { status, error: message, endedAt: new Date().toISOString() });
  });
  appendLog(key, stage, { ts: new Date().toISOString(), kind: 'error', text: message, isError: status === 'failed' });
  const finished: StageFinished = { key, stage, status, error: message, costDelta: 0, followUp: true };
  setImmediate(() => runEvents.emit('finished', finished));
}

export function stopStage(key: string) {
  const run = active.get(key);
  if (run) {
    run.abort.abort();
    run.input.close();
    return;
  }
  const stage = detachedStage(key);
  if (stage) markDetachedEnded(key, stage, 'cancelled', 'Stopped by user.');
}

function activeRun(key: string): ActiveRun {
  const run = active.get(key);
  if (!run) throw new Error(`${key} has no running agent.`);
  return run;
}

/** Sends a message to a running (or paused) agent. It reads it after its current step. */
export function steerStage(key: string, text: string) {
  // While the agent waits on a question, a message to it is the answer.
  if (pendingQuestion(key)) {
    answerQuestion(key, { text });
    return;
  }
  const detached = detachedStage(key);
  if (detached) return continueDetached(key, detached, text);
  const run = activeRun(key);
  run.input.push(text);
  appendLog(key, run.stage, { ts: new Date().toISOString(), kind: 'user', text });
  if (run.paused) {
    run.paused = false;
    updateCard(key, (c) => c.runs[run.stage] && (c.runs[run.stage]!.status = 'running'));
  }
}

/** Stops the current step but keeps the session open, so it can continue with full context. */
export async function pauseStage(key: string) {
  const run = activeRun(key);
  if (run.paused) return;
  if (!run.query) throw new Error('The agent is still starting. Try again in a moment.');
  run.paused = true;
  updateCard(key, (c) => c.runs[run.stage] && (c.runs[run.stage]!.status = 'paused'));
  appendLog(key, run.stage, { ts: new Date().toISOString(), kind: 'system', text: 'Paused. Resume, send a message, or stop.' });
  await run.query.interrupt();
}

export function resumeStage(key: string) {
  const detached = detachedStage(key);
  if (detached) return continueDetached(key, detached, 'Continue where you left off.', 'Resumed.');
  const run = activeRun(key);
  if (!run.paused) return;
  run.paused = false;
  run.input.push('Continue where you left off.');
  appendLog(key, run.stage, { ts: new Date().toISOString(), kind: 'system', text: 'Resumed.' });
  updateCard(key, (c) => c.runs[run.stage] && (c.runs[run.stage]!.status = 'running'));
}

export function moveCard(key: string, to: Column) {
  if (active.has(key)) throw new Error(`${key} is running. Stop it or wait for it to finish.`);
  const waiting = detachedStage(key);
  if (waiting) throw new Error(`${key}'s ${waiting} run is ${getCard(key)!.runs[waiting]!.status}. Resume or stop it first.`);
  if (to === 'todo' || to === 'done') {
    updateCard(key, (c) => (c.column = to));
    return;
  }
  startStage(key, to);
}

/** Splits a written PR into its title (first line, with the ticket key) and body. */
function splitPr(text: string, key: string): { title: string; body: string } {
  const [firstLine, ...rest] = text.trim().split('\n');
  let title = firstLine.replace(/^#+\s*/, '').replace(/^\*\*(.*)\*\*$/, '$1').replace(/^title:\s*/i, '').trim();
  if (!title.includes(key)) title = `${key}: ${title}`;
  return { title, body: rest.join('\n').trim() };
}

const clip = (text: string, max: number, what: string) =>
  text.length > max ? `${text.slice(0, max)}\n… (${what} cut off here: ${text.length - max} more characters)` : text;

const stageModel = (card: Card, stage: StageId) => card.overrides[stage]?.model || getStages().find((s) => s.id === stage)!.model;

/** One quick Claude call without tools, at low effort: for writing a PR description or a commit message. */
async function writeWithClaude(opts: { prompt: string; system: string; model: string; cwd: string }): Promise<{ text: string; costUsd: number }> {
  const settings = getSettings();
  const env: Record<string, string | undefined> = { ...process.env, CLAUDE_AGENT_SDK_CLIENT_APP: 'flowboard/0.1.0' };
  if (settings.anthropicApiKey) env.ANTHROPIC_API_KEY = settings.anthropicApiKey;
  const q = query({
    prompt: opts.prompt,
    options: {
      model: opts.model, effort: 'low', tools: [], settingSources: [], cwd: opts.cwd, env, persistSession: false, systemPrompt: opts.system,
    },
  });
  let written: { text: string; costUsd: number } | undefined;
  for await (const msg of q) {
    if (msg.type === 'rate_limit_event') recordRateLimit(msg.rate_limit_info);
    if (msg.type !== 'result') continue;
    recordRun(undefined, msg.modelUsage);
    if (msg.subtype !== 'success') throw new Error(msg.subtype);
    written = { text: msg.result.trim().replace(/^```[a-z]*\n([\s\S]*?)\n```$/, '$1').trim(), costUsd: msg.total_cost_usd };
  }
  if (!written?.text) throw new Error("Claude's reply was empty");
  return written;
}

/**
 * Commits what an agent left uncommitted, with a message Claude writes from the changes (the stage's model).
 * Falls back to the ticket title if that fails, so the work is never left uncommitted. True if it committed.
 */
async function commitLeftovers(
  key: string,
  cwd: string,
  opts: { stage: StageId; model: string; summary: string; notes?: string },
): Promise<boolean> {
  const fallback = `${key}: ${opts.summary}`;
  return commitAll(cwd, async ({ stat, diff }) => {
    const prompt =
      `Write the git commit message for these changes to ${key} ("${opts.summary}").\n\n` +
      'Reply with only the commit message, no preamble and no code fence:\n' +
      `- First line: "${key}: " and then what the change does, in the imperative ("Fix…", "Add…"), under 72 characters in total.\n` +
      '- Then a blank line and a short body, wrapped at 72 characters: what changed and why. Leave the body out for a trivial change.\n' +
      'If the notes suggest a commit message that fits these changes, use it. Describe the change itself, from the diff: ' +
      "not how the work went and not test results. Don't invent details.\n\n" +
      (opts.notes?.trim() ? `# Notes (background only)\n\n${clip(opts.notes.trim(), 6000, 'notes')}\n\n` : '') +
      `# Files changed\n\n${stat}\n\n` +
      `# Diff\n\n${diff ? clip(diff, 60_000, 'diff') : '(too large to include; use the file list)'}`;
    try {
      const { text, costUsd } = await writeWithClaude({ prompt, system: 'You write clear, accurate git commit messages.', model: opts.model, cwd });
      const [subject, ...body] = text.split('\n');
      const message = [subject.startsWith(key) ? subject : `${key}: ${subject}`, ...body].join('\n');
      appendLog(key, opts.stage, {
        ts: new Date().toISOString(), kind: 'system', text: `📝 Wrote the commit message from the changes (${opts.model} · $${costUsd.toFixed(2)}): ${message.split('\n')[0]}`,
      });
      return message;
    } catch (err) {
      appendLog(key, opts.stage, {
        ts: new Date().toISOString(), kind: 'system', isError: true,
        text: `Couldn't write a commit message (${(err as Error).message}), so the commit uses the ticket title.`,
      });
      return fallback;
    }
  });
}

/**
 * For a ticket that skipped Review: asks Claude (Review's model, low effort) to write the PR from the
 * ticket and the branch's diff. Saved per commit, so retrying after a failed push doesn't write it again.
 */
async function writePrDescription(key: string, card: Card): Promise<{ title: string; body: string }> {
  const changes = await branchChanges(card.worktreePath!, card.baseBranch!);
  const saved = path.join(runDir(key), 'pr-description.json');
  try {
    const prev = JSON.parse(fs.readFileSync(saved, 'utf8'));
    if (prev.head === changes.head && prev.title && prev.body) return prev;
  } catch {}

  const description = await getTicketDetail(key).then((t) => t.description, () => '');
  const context = [
    `# Ticket ${key}: ${card.ticket.summary}\n\n${clip(description || '(no description)', 8000, 'description')}`,
    ...(['plan', 'build'] as const).flatMap((s) => {
      const out = readOutput(key, s)?.trim();
      return out ? [`# ${s === 'plan' ? 'Plan' : 'Build notes'} (background only)\n\n${clip(out, 8000, s)}`] : [];
    }),
    `# Commits\n\n${changes.commits || '(none)'}`,
    `# Files changed\n\n${changes.stat}`,
    `# Diff against ${card.baseBranch}\n\n${changes.diff ? clip(changes.diff, 80_000, 'diff') : '(too large to include; use the file list)'}`,
  ].join('\n\n');
  const prompt =
    `Write the pull request title and description for ${key}.\n\n` +
    'Reply with only the pull request, no preamble and no code fence:\n' +
    `- First line: the title, starting with "${key}: ", under 72 characters, saying what the change does.\n` +
    '- A blank line, then the description in GitHub markdown:\n' +
    '  ## Summary: the problem from the ticket and how this change solves it, in 2 to 4 sentences.\n' +
    '  ## Changes: the main changes, grouped by area, naming files or modules where it helps.\n' +
    '  ## Notes for reviewers: risks, trade-offs or places to look closely. Leave it out if there are none.\n\n' +
    'Write for the engineer reviewing the code, from the diff. The ticket, plan and build notes are background: ' +
    'leave out how the work went, anything addressed to the developer, test and QA results, and anything not in the diff. ' +
    "Don't invent details.\n\n" +
    context;

  const model = stageModel(card, 'review');
  const { text, costUsd } = await writeWithClaude({
    prompt, model, cwd: card.worktreePath!, system: 'You write clear, accurate pull request descriptions for code reviewers.',
  }).catch((err: Error) => {
    throw new Error(`Couldn't write the PR description (${err.message}). Nothing was pushed.`);
  });
  appendLog(key, 'testing', {
    ts: new Date().toISOString(), kind: 'system', text: `📝 Wrote the PR description from the ticket and the diff (${model} · $${costUsd.toFixed(2)})`,
  });
  const pr = splitPr(text, key);
  if (!pr.body) throw new Error("Couldn't write the PR description: Claude's reply was empty. Nothing was pushed.");
  fs.writeFileSync(saved, JSON.stringify({ head: changes.head, ...pr }, null, 2));
  return pr;
}

/** Tickets with a push in progress (opening the PR, or pushing to it). */
const pushing = new Set<string>();

/**
 * Pushes the branch and opens a draft PR. Review's output is the description; a ticket that skipped
 * Review can open one once Testing passes, and Claude writes the description from the diff.
 */
export async function openPr(key: string): Promise<string> {
  const card = getCard(key);
  if (!card) throw new Error(`Unknown card ${key}`);
  if (active.has(key)) throw new Error(`${key} is running.`);
  if (pushing.has(key)) throw new Error(`${key} is already being pushed.`);
  if (!card.worktreePath || !card.branch || !card.baseBranch) throw new Error('Run Build first: the PR is opened from its branch.');
  const review = readOutput(key, 'review')?.trim();
  const tested = card.runs.testing?.status === 'done' && card.runs.testing.verdict?.code === 'PASSED';
  if (!review && !tested) throw new Error('Run Review (its output becomes the PR description), or pass Testing, first.');

  pushing.add(key);
  try {
    await commitLeftovers(key, card.worktreePath, {
      stage: tested ? 'testing' : 'review', model: stageModel(card, 'review'), summary: card.ticket.summary, notes: review ?? readOutput(key, 'build') ?? '',
    });
    if ((await commitsAhead(card.worktreePath, card.baseBranch)) === 0) throw new Error('The branch has no commits to open a PR with.');
    const pr = review ? splitPr(review, key) : await writePrDescription(key, card);
    const body = `${pr.body}\n\n---\nJira: ${card.ticket.url}\n\n_Opened from Flowboard._`;
    const url = await openDraftPr({ cwd: card.worktreePath, branch: card.branch, base: card.baseBranch, title: pr.title, body });
    updateCard(key, (c) => {
      c.prUrl = url;
      c.prState = 'DRAFT';
      c.cleanedUpAt = undefined;
      c.cleanupNote = undefined;
    });
    appendLog(key, tested ? 'testing' : 'review', { ts: new Date().toISOString(), kind: 'result', text: `Draft PR opened: ${url}` });
    return url;
  } finally {
    pushing.delete(key);
  }
}

/** A card whose open PR can take a push now: nothing running, PR still open, worktree there. */
function pushableCard(key: string): Card & { worktreePath: string; branch: string; baseBranch: string; prUrl: string } {
  const card = getCard(key);
  if (!card) throw new Error(`Unknown card ${key}`);
  if (!card.prUrl) throw new Error(`${key} has no PR yet. Open one with "Push & open draft PR" first.`);
  if (card.prState === 'MERGED' || card.prState === 'CLOSED') throw new Error(`${key}'s PR is ${card.prState.toLowerCase()}, so there's nothing to push to.`);
  const busy = active.get(key)?.stage ?? STAGE_IDS.find((s) => isActiveStatus(card.runs[s]?.status));
  if (busy) throw new Error(`${key}'s ${busy} agent is still working. Wait for it to finish (or stop it) before pushing.`);
  if (pushing.has(key)) throw new Error(`${key} is already being pushed.`);
  if (!card.worktreePath || !fs.existsSync(card.worktreePath) || !card.branch || !card.baseBranch) {
    throw new Error(`${key}'s worktree is gone, so there's nothing to push from.`);
  }
  return card as Card & { worktreePath: string; branch: string; baseBranch: string; prUrl: string };
}

/** What "Push to PR" would do: files to commit first, commits to add, and commits on GitHub it would replace. */
export async function previewPush(key: string): Promise<PushPreview> {
  const card = pushableCard(key);
  const [uncommitted, cmp] = await Promise.all([uncommittedFiles(card.worktreePath), comparePushed(card.worktreePath, card.branch, card.baseBranch)]);
  return { branch: card.branch, prUrl: card.prUrl, uncommitted, ...cmp };
}

/**
 * Pushes the branch's new commits to its open PR, committing leftovers first. If the branch was amended or
 * rebased, the push replaces GitHub's commits, but only if GitHub still has `expectedRemote`: the copy the
 * user saw in the preview. Returns a line for the user.
 */
export async function pushToPr(key: string, expectedRemote: string | null): Promise<string> {
  const card = pushableCard(key);
  pushing.add(key);
  try {
    const stage = (STAGE_IDS as readonly string[]).includes(card.column) && card.runs[card.column as StageId]
      ? (card.column as StageId)
      : [...STAGE_IDS].reverse().find((s) => card.runs[s]) ?? 'build';
    await commitLeftovers(key, card.worktreePath, {
      stage, model: stageModel(card, 'build'), summary: card.ticket.summary, notes: readOutput(key, 'build') ?? '',
    });
    const cmp = await comparePushed(card.worktreePath, card.branch, card.baseBranch);
    if (cmp.remote !== expectedRemote) {
      throw new Error(`${card.branch} changed on GitHub since you checked. Click Push to PR again to see what's there now.`);
    }
    if (!cmp.ahead.length && !cmp.replaced.length) throw new Error('Nothing new to push: the PR already has the latest commit.');
    await pushBranch(card.worktreePath, card.branch, cmp.replaced.length ? cmp.remote! : undefined);
    const n = (k: number) => `${k} commit${k === 1 ? '' : 's'}`;
    const summary = cmp.replaced.length
      ? `Pushed to the PR, replacing ${n(cmp.replaced.length)} on GitHub with ${n(cmp.ahead.length)}`
      : `Pushed ${n(cmp.ahead.length)} to the PR`;
    const list = (title: string, commits: string[]) => (commits.length ? `\n${title}:\n${commits.map((c) => `  ${c}`).join('\n')}` : '');
    appendLog(key, stage, {
      ts: new Date().toISOString(), kind: 'result',
      text: `⬆ ${summary}: ${card.prUrl}${list('Added', cmp.ahead)}${list('Replaced', cmp.replaced)}`,
    });
    return `${summary}.`;
  } finally {
    pushing.delete(key);
  }
}

/** Back to To Do: removes the worktree (the branch is kept) and clears runs and outputs. */
export async function resetCard(key: string) {
  const card = getCard(key);
  if (!card) throw new Error(`Unknown card ${key}`);
  if (active.has(key)) throw new Error(`${key} is running.`);
  if (card.repoPath && card.worktreePath && fs.existsSync(card.worktreePath)) {
    await removeWorktree(card.repoPath, card.worktreePath);
  }
  fs.rmSync(runDir(key), { recursive: true, force: true });
  updateCard(key, (c) => {
    Object.assign(c, { column: 'todo', runs: {}, worktreePath: undefined, branch: undefined, baseBranch: undefined, prUrl: undefined, pipeline: undefined, prState: undefined, mergedAt: undefined, cleanedUpAt: undefined, cleanupNote: undefined });
  });
}

// ---------- after a restart ----------
const MAX_RESUMES = 5;
const RESUME_TEXT =
  'Flowboard was restarted while you were working, so your last step may have been cut off. ' +
  'Continue the task from where you stopped: first check the current state (for example `git status`, ' +
  'or re-read the files you were editing), then carry on.';

/** Resumes runs that were running when the server stopped, from their saved Claude Code sessions. */
export function resumeInterruptedRuns(list: { key: string; stage: StageId }[]) {
  for (const { key, stage } of list) {
    const prev = getCard(key)?.runs[stage];
    if (prev?.status !== 'running' || active.has(key)) continue;
    const attempt = (prev.resumes ?? 0) + 1;
    if (attempt > MAX_RESUMES) {
      markDetachedEnded(key, stage, 'failed', `Interrupted by ${MAX_RESUMES} restarts in a row, so it wasn't resumed again. Re-run it or send a follow-up.`);
      continue;
    }
    const note = `⟳ Flowboard restarted: resuming this run${attempt > 1 ? ` (attempt ${attempt})` : ''}.`;
    try {
      if (prev.sessionId) startStage(key, stage, RESUME_TEXT, { continueRun: true, countResume: true, systemLog: note });
      else startStage(key, stage, undefined, { continueRun: true, countResume: true, systemLog: `${note} It hadn't started its session yet, so it starts over.` });
    } catch (err) {
      markDetachedEnded(key, stage, 'failed', `Couldn't resume after a restart: ${(err as Error).message}`);
    }
  }
}

