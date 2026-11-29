import fs from 'node:fs';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import type {
  Column, HealthStatus, RepoCandidates, ServerEvent, SettingsPatch, StageEdit, StageId, StageOverride, StagesResponse,
} from '../shared/types.ts';
import { COLUMNS, EFFORT_LEVELS, STAGE_IDS } from '../shared/types.ts';
import {
  bus, clearJiraConnection, interruptedAtStartup, ensureCard, getCard, getCustomizedStageIds, getDefaultStages, resetStage, saveJiraConnection,
  updateStage, getPublicSettings, getSettings, getStages, listCards, readLog, readOutput, ROOT,
  syncTickets, updateCard, updateSettings, writeOutput,
} from './store.ts';
import { fetchAttachment, getTicketDetail, searchTickets, siteOrigin, verifyCredentials, whoami } from './jira.ts';
import { ghStatus } from './git.ts';
import { answerQuestion } from './questions.ts';
import { cancelGhLogin, getGhLoginState, ghLogout, openTerminalLogin, startGhLogin } from './github-auth.ts';
import { discoverSkills } from './skills.ts';
import { getUsageSummary, refreshPlanUsage } from './usage.ts';
import { openPr, pauseStage, previewPush, pushToPr, resetCard, resumeInterruptedRuns, resumeStage, steerStage, stopStage } from './runner.ts';
import { checkPullRequests, cleanupNow, initCleanup } from './cleanup.ts';
import { clearHistory, getHistory } from './telegram/history.ts';
import { listChatRuns, stopChatRun } from './chat-runs.ts';
import { setKeepAwake } from './keep-awake.ts';
import { getStats, startSystemStats } from './system-stats.ts';
import { connectTelegram, disconnectTelegram, initTelegram, repairTelegram, testTelegram } from './telegram/bot.ts';
import { initPipeline, setCardYolo, settingsChanged, userMessage, userMove, userRun } from './pipeline.ts';

const PORT = Number(process.env.FLOWBOARD_PORT ?? 4317);
const HOST = '127.0.0.1'; // local only: never listen on the network
const app = new Hono();

app.onError((err, c) => c.json({ error: err.message }, 400));

// Only accept requests from this machine's own UI (blocks other websites from calling the API).
app.use('/api/*', async (c, next) => {
  const origin = c.req.header('origin');
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return c.json({ error: 'Forbidden origin' }, 403);
  await next();
});

const stageParam = (c: Context): StageId => {
  const s = c.req.param('stage') as StageId;
  if (!STAGE_IDS.includes(s)) throw new Error(`Unknown stage ${s}`);
  return s;
};
const cardParam = (c: Context) => {
  const key = c.req.param('key')!;
  if (!getCard(key)) throw new Error(`Unknown card ${key}`);
  return key;
};

// ---------- board ----------
app.get('/api/board', async (c) => {
  let jiraError: string | undefined;
  try {
    const tickets = await searchTickets();
    syncTickets(tickets);
    for (const t of tickets) ensureCard(t);
  } catch (err) {
    jiraError = (err as Error).message;
  }
  void checkPullRequests(); // in the background: merged PRs get cleaned up
  // Cards that left the Jira query (e.g. moved to "In Review") stay while they're in a stage.
  return c.json({ cards: listCards(), stages: getStages(), jiraError });
});

app.get('/api/cards', (c) => c.json({ cards: listCards(), stages: getStages() }));

app.get('/api/events', (c) =>
  streamSSE(c, async (stream) => {
    const onEvent = (event: ServerEvent) => void stream.writeSSE({ data: JSON.stringify(event) });
    bus.on('event', onEvent);
    stream.onAbort(() => {
      bus.off('event', onEvent);
    });
    // A ping at least every 10s: the page treats a connection that goes quiet for 25s as dead and reconnects.
    while (!stream.aborted) {
      await stream.sleep(10_000);
      await stream.writeSSE({ event: 'ping', data: '' });
    }
  }),
);

// ---------- cards ----------
app.post('/api/cards/:key/move', async (c) => {
  const key = cardParam(c);
  const { to } = await c.req.json<{ to: Column }>();
  if (!COLUMNS.includes(to)) throw new Error(`Unknown column ${to}`);
  userMove(key, to);
  return c.json({ ok: true });
});

app.put('/api/cards/:key/overrides/:stage', async (c) => {
  const key = cardParam(c);
  const stage = stageParam(c);
  const ov = await c.req.json<StageOverride>();
  const card = updateCard(key, (card) => (card.overrides[stage] = ov));
  return c.json(card);
});

app.post('/api/cards/:key/stages/:stage/run', (c) => {
  userRun(cardParam(c), stageParam(c));
  return c.json({ ok: true });
});

app.post('/api/cards/:key/stages/:stage/message', async (c) => {
  const { text } = await c.req.json<{ text: string }>();
  if (!text?.trim()) throw new Error('Message is empty');
  userMessage(cardParam(c), stageParam(c), text.trim());
  return c.json({ ok: true });
});

app.post('/api/cards/:key/steer', async (c) => {
  const { text } = await c.req.json<{ text: string }>();
  if (!text?.trim()) throw new Error('Message is empty');
  steerStage(cardParam(c), text.trim());
  return c.json({ ok: true });
});

app.post('/api/cards/:key/pause', async (c) => {
  await pauseStage(cardParam(c));
  return c.json({ ok: true });
});

app.post('/api/cards/:key/resume', (c) => {
  resumeStage(cardParam(c));
  return c.json({ ok: true });
});

// Answer an agent's mid-run question: { text, index?, questionId? } or { skipAll: true }.
app.post('/api/cards/:key/answer', async (c) => {
  const body = await c.req.json<{ text?: string; index?: number; questionId?: string; skipAll?: boolean }>();
  const key = cardParam(c);
  const result = body.skipAll
    ? answerQuestion(key, { skipAll: true, questionId: body.questionId })
    : answerQuestion(key, { text: body.text ?? '', index: body.index, questionId: body.questionId });
  return c.json({ result });
});

app.post('/api/cards/:key/stop', (c) => {
  stopStage(cardParam(c));
  return c.json({ ok: true });
});

// Full Jira ticket, fetched fresh for the drawer's Ticket tab.
app.get('/api/cards/:key/ticket', async (c) => c.json(await getTicketDetail(cardParam(c))));

// Attachment bytes, proxied from Jira so images show inline without a Jira browser session.
app.get('/api/cards/:key/attachments/:id', async (c) => {
  const { body, mimeType, filename } = await fetchAttachment(cardParam(c), c.req.param('id'));
  const inline = /^image\/(png|jpe?g|gif|webp|bmp|avif)$/i.test(mimeType) && c.req.query('download') === undefined;
  const safeName = filename.replace(/["\\\r\n]/g, '_');
  return new Response(body, {
    headers: {
      'Content-Type': mimeType,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${safeName}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      'Cache-Control': 'private, max-age=3600',
      // Files come from Jira users: never let them run as a page on Flowboard's origin.
      'Content-Security-Policy': "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      'X-Content-Type-Options': 'nosniff',
    },
  });
});

app.get('/api/cards/:key/stages/:stage', (c) => {
  const key = cardParam(c);
  const stage = stageParam(c);
  return c.json({ output: readOutput(key, stage), log: readLog(key, stage) });
});

app.put('/api/cards/:key/stages/:stage/output', async (c) => {
  const key = cardParam(c);
  const stage = stageParam(c);
  const { output } = await c.req.json<{ output: string }>();
  writeOutput(key, stage, output);
  updateCard(key, (card) => card.runs[stage] && (card.runs[stage]!.hasOutput = true));
  return c.json({ ok: true });
});

app.put('/api/cards/:key/yolo', async (c) => {
  const { yolo } = await c.req.json<{ yolo: boolean | null }>();
  return c.json(setCardYolo(cardParam(c), yolo));
});

app.post('/api/cards/:key/pr', async (c) => c.json({ url: await openPr(cardParam(c)) }));

app.get('/api/cards/:key/push', async (c) => c.json(await previewPush(cardParam(c))));

app.post('/api/cards/:key/push', async (c) => {
  const { remote } = await c.req.json<{ remote: string | null }>();
  if (remote !== null && typeof remote !== 'string') throw new Error('Check what will be pushed first.');
  return c.json({ result: await pushToPr(cardParam(c), remote) });
});

app.post('/api/cards/:key/cleanup', async (c) => c.json({ result: await cleanupNow(cardParam(c)) }));

app.post('/api/cards/:key/reset', async (c) => {
  await resetCard(cardParam(c));
  return c.json({ ok: true });
});

// ---------- stage defaults ----------
const stagesResponse = (): StagesResponse => ({
  stages: getStages(),
  defaults: getDefaultStages(),
  customized: getCustomizedStageIds(),
});

app.get('/api/stages', (c) => c.json(stagesResponse()));

app.put('/api/stages/:stage', async (c) => {
  const stage = stageParam(c);
  const edit = await c.req.json<StageEdit>();
  if (edit.effort && !EFFORT_LEVELS.includes(edit.effort)) throw new Error(`Unknown effort ${edit.effort}`);
  if (edit.model !== undefined && !edit.model.trim()) throw new Error('Model ID is empty');
  updateStage(stage, edit);
  return c.json(stagesResponse());
});

app.delete('/api/stages/:stage', (c) => {
  resetStage(stageParam(c));
  return c.json(stagesResponse());
});

// ---------- settings & setup ----------
app.get('/api/settings', (c) => c.json(getPublicSettings()));

app.put('/api/settings', async (c) => {
  const patch = await c.req.json<SettingsPatch>();
  for (const p of Object.values(patch.repos ?? {})) {
    if (p.trim() && !fs.existsSync(path.resolve(p.trim()))) throw new Error(`Repository path does not exist: ${p}`);
  }
  updateSettings(patch);
  if (patch.yolo) settingsChanged();
  if (patch.keepAwake !== undefined) setKeepAwake(getSettings().keepAwake);
  return c.json(getPublicSettings());
});

// Verify first, save only if Jira accepts the credentials.
app.post('/api/connect/jira', async (c) => {
  const body = await c.req.json<{ site?: string; email?: string; token?: string }>();
  const site = siteOrigin(body.site ?? ''); // accepts "yourco", "yourco.atlassian.net" or a pasted Jira URL
  const email = (body.email ?? '').trim();
  const token = (body.token ?? '').trim() || getSettings().jira.token; // empty = re-verify the saved token
  if (!email) throw new Error('Enter the email you use to sign in to Atlassian.');
  if (!token) throw new Error('Paste your API token first.');
  const stored = site.startsWith('https://') ? new URL(site).host : site; // "yourco.atlassian.net"
  const connectedAs = await verifyCredentials({ site: stored, email, token });
  saveJiraConnection({ site: stored, email, token, connectedAs });
  return c.json(getPublicSettings());
});

app.post('/api/disconnect/jira', (c) => {
  clearJiraConnection();
  return c.json(getPublicSettings());
});

app.post('/api/github/login', async (c) => c.json(await startGhLogin()));
app.get('/api/github/login', (c) => c.json(getGhLoginState()));
app.post('/api/github/login/cancel', (c) => {
  cancelGhLogin();
  return c.json(getGhLoginState());
});
app.post('/api/github/login/terminal', async (c) => {
  await openTerminalLogin();
  return c.json({ ok: true });
});
app.get('/api/github/status', async (c) => c.json(await ghStatus()));
app.post('/api/github/logout', async (c) => {
  await ghLogout();
  return c.json(await ghStatus());
});

// ---------- Telegram ----------
app.post('/api/telegram/connect', async (c) => {
  const { token } = await c.req.json<{ token: string }>();
  return c.json(await connectTelegram(token ?? ''));
});
app.post('/api/telegram/disconnect', (c) => c.json(disconnectTelegram()));
app.post('/api/telegram/repair', (c) => c.json(repairTelegram()));
app.get('/api/telegram/history', (c) => c.json(getHistory(Number(c.req.query('limit') ?? 500))));
// Telegram chat replies in progress (or just finished), for the Agents bar.
app.get('/api/chat-runs', (c) => c.json(listChatRuns()));
app.post('/api/chat-runs/:id/stop', (c) => {
  stopChatRun(c.req.param('id'));
  return c.json({ ok: true });
});
// This computer's CPU, memory, GPU, network and disks, plus each agent's share: the last hour, for the System panel.
app.get('/api/stats', (c) => c.json(getStats()));
app.delete('/api/telegram/history', (c) => {
  clearHistory();
  return c.json({ ok: true });
});
app.post('/api/telegram/test', async (c) => {
  await testTelegram();
  return c.json({ ok: true });
});

app.get('/api/health', async (c) => {
  const s = getSettings();
  const [jira, github] = await Promise.all([
    whoami()
      .then((name) => ({ ok: true, detail: `Connected as ${name}` }))
      .catch((err: Error) => ({ ok: false, detail: err.message })),
    ghStatus(),
  ]);
  const anthropic = s.anthropicApiKey
    ? { ok: true, detail: 'API key set' }
    : { ok: true, detail: 'Using your Claude sign-in from Claude Code (counts toward your plan’s usage limits)' };
  return c.json({ jira, github, anthropic } satisfies HealthStatus);
});

// Folders next to Flowboard (e.g. ~/code/*), offered in Settings → Repositories.
app.get('/api/repos/candidates', (c) => {
  const parent = path.dirname(ROOT);
  let folders: RepoCandidates['folders'] = [];
  try {
    folders = fs
      .readdirSync(parent, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('.') && path.join(parent, d.name) !== ROOT)
      .map((d) => {
        const p = path.join(parent, d.name);
        return { name: d.name, path: p, isGit: fs.existsSync(path.join(p, '.git')) };
      })
      .sort((a, b) => Number(b.isGit) - Number(a.isGit) || a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  } catch {
    /* unreadable parent: offer nothing, typing a path still works */
  }
  const projectKeys = [...new Set(listCards().map((card) => card.ticket.projectKey))].sort();
  return c.json({ parent, folders, projectKeys } satisfies RepoCandidates);
});

app.get('/api/usage', (c) => c.json(getUsageSummary()));
app.post('/api/usage/refresh', async (c) => c.json(await refreshPlanUsage()));

app.get('/api/skills', (c) => c.json(discoverSkills(Object.values(getSettings().repos))));

// ---------- production: serve the built UI ----------
// `npm start` passes --production: serve the built UI from this server.
const PRODUCTION = process.argv.includes('--production') || process.env.NODE_ENV === 'production';
if (PRODUCTION) {
  const dist = path.join(ROOT, 'web', 'dist');
  if (!fs.existsSync(dist)) throw new Error('web/dist not found: run `npm run build` first.');
  app.use('/*', serveStatic({ root: path.relative(process.cwd(), dist) }));
  app.get('*', serveStatic({ path: path.relative(process.cwd(), path.join(dist, 'index.html')) }));
}

initPipeline();
initCleanup();
initTelegram();
setKeepAwake(getSettings().keepAwake);
startSystemStats();
// Give a quick burst of restarts (e.g. saving several files under `npm run dev`) a moment to settle.
setTimeout(() => resumeInterruptedRuns(interruptedAtStartup.splice(0)), 3000);

serve({ fetch: app.fetch, port: PORT, hostname: HOST }, () => {
  const ui = PRODUCTION ? `http://${HOST}:${PORT}` : 'http://127.0.0.1:5173';
  console.log(`Flowboard API on http://${HOST}:${PORT} · open ${ui}`);
});
