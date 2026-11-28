// YOLO: advances a ticket through the stages automatically.
// Plain code, not a "master agent": it reacts to each stage's result and either starts the next
// stage or stops with a reason. Checkpoints that stop it:
//   - a stage fails, or the user stops it
//   - an agent reports NEEDS_INPUT
//   - Build reports TESTS_FAILING after one retry
//   - Review reports CHANGES_REQUESTED after the allowed Build ↔ Review fix rounds
//   - Testing reports FAILED (nothing is retried or fixed: the card shows the failure and waits for you)
//   - the ticket's estimated cost passes the cap
// It ends after Testing passes; pushing and opening the PR stays a click.
import type { Card, Column, PipelineState, StageId } from '../shared/types.ts';
import { isActiveStatus, STAGE_IDS } from '../shared/types.ts';
import { announce } from './notify.ts';
import { appendLog, getCard, getSettings, listCards, readOutput, updateCard } from './store.ts';
import { isRunning, isWaiting, moveCard, runEvents, startStage, type StageFinished } from './runner.ts';

const NEXT: Partial<Record<StageId, StageId>> = { brainstorm: 'plan', plan: 'build', build: 'review', review: 'testing' };
const isStage = (c: Column): c is StageId => (STAGE_IDS as readonly string[]).includes(c);

export function yoloOn(card: Card): boolean {
  return card.yolo ?? getSettings().yolo.defaultOn;
}

const fresh = (state: PipelineState['state'], extra: Partial<PipelineState> = {}): PipelineState => ({
  state, fixRounds: 0, buildRetries: 0, spentUsd: 0, startedAt: new Date().toISOString(), ...extra,
});

function setPipeline(key: string, patch: Partial<PipelineState>) {
  updateCard(key, (c) => {
    c.pipeline = { ...(c.pipeline ?? fresh('idle')), ...patch };
  });
}

function note(key: string, stage: StageId, text: string, isError = false) {
  appendLog(key, stage, { ts: new Date().toISOString(), kind: 'system', text: `⚡ ${text}`, isError });
}

function stop(key: string, stage: StageId, reason: string) {
  setPipeline(key, { state: 'stopped', reason, nextStage: undefined });
  note(key, stage, `YOLO stopped: ${reason}`, true);
  announce({ type: 'pipeline', key, stage, state: 'stopped', reason });
  processQueue();
}

const runningPipelines = (exceptKey?: string) =>
  listCards().filter((c) => c.key !== exceptKey && c.pipeline?.state === 'running').length;

/** Starts a stage for a running pipeline; a failure to start stops the pipeline instead of throwing. */
function advance(key: string, stage: StageId, followUp?: string) {
  try {
    if (followUp) {
      updateCard(key, (c) => (c.column = stage)); // follow-ups don't move cards on their own
      startStage(key, stage, followUp);
    } else {
      startStage(key, stage);
    }
  } catch (err) {
    stop(key, stage, (err as Error).message);
  }
}

// ---------- user actions on the board ----------

/** Dragging a card. For a YOLO card dropped on a stage, this starts (or queues) the pipeline. */
export function userMove(key: string, to: Column) {
  const card = getCard(key);
  if (!card) throw new Error(`Unknown card ${key}`);
  if (isRunning(key)) throw new Error(`${key} is running. Stop it or wait for it to finish.`);
  if (isWaiting(key)) throw new Error(`${key} has a paused run. Resume or stop it first.`);

  if (!isStage(to) || !yoloOn(card)) {
    if (card.pipeline && card.pipeline.state !== 'idle') setPipeline(key, { state: 'idle', reason: undefined, nextStage: undefined });
    moveCard(key, to);
    return;
  }

  const { maxConcurrent } = getSettings().yolo;
  if (runningPipelines(key) >= maxConcurrent) {
    updateCard(key, (c) => {
      c.column = to;
      c.pipeline = fresh('queued', {
        nextStage: to,
        reason: `Waiting for a free slot (${maxConcurrent} YOLO ticket${maxConcurrent > 1 ? 's' : ''} at a time)`,
      });
    });
    return;
  }
  updateCard(key, (c) => (c.pipeline = fresh('running')));
  try {
    moveCard(key, to);
  } catch (err) {
    setPipeline(key, { state: 'stopped', reason: (err as Error).message });
    throw err;
  }
}

/** "Run / Re-run" in the drawer: same as dragging into that stage. */
export function userRun(key: string, stage: StageId) {
  const card = getCard(key);
  if (card && yoloOn(card)) return userMove(key, stage);
  startStage(key, stage);
}

/** A follow-up (e.g. answering NEEDS_INPUT) picks a stopped pipeline back up when it finishes. */
export function userMessage(key: string, stage: StageId, text: string) {
  const card = getCard(key);
  if (card && yoloOn(card) && card.pipeline && ['stopped', 'finished'].includes(card.pipeline.state)) {
    setPipeline(key, { state: 'running', reason: undefined });
  }
  startStage(key, stage, text);
}

/** Per-card switch: true/false, or null to follow the global default. */
export function setCardYolo(key: string, value: boolean | null) {
  const card = updateCard(key, (c) => {
    c.yolo = value ?? undefined;
  });
  const on = yoloOn(card);
  const active = isRunning(key);
  if (on && active && card.pipeline?.state !== 'running') setPipeline(key, fresh('running'));
  if (!on && card.pipeline && card.pipeline.state !== 'idle') {
    setPipeline(key, { state: 'idle', reason: undefined, nextStage: undefined });
    processQueue();
  }
  return getCard(key)!;
}

// ---------- reacting to finished stages ----------

function onFinished(ev: StageFinished) {
  const card = getCard(ev.key);
  if (!card?.pipeline || card.pipeline.state !== 'running' || !yoloOn(card)) return;
  const { key, stage } = ev;
  const yolo = getSettings().yolo;
  const spentUsd = card.pipeline.spentUsd + Math.max(0, ev.costDelta);
  setPipeline(key, { spentUsd });

  if (ev.status === 'cancelled') return stop(key, stage, 'You stopped the agent.');
  if (ev.status !== 'done') return stop(key, stage, `${stage} failed: ${ev.error ?? 'unknown error'}`);
  if (yolo.costCapUsd > 0 && spentUsd > yolo.costCapUsd) {
    return stop(key, stage, `Estimated cost $${spentUsd.toFixed(2)} passed your cap of $${yolo.costCapUsd.toFixed(2)}.`);
  }

  const v = ev.verdict;
  if (v?.code === 'NEEDS_INPUT') {
    const question = (v.detail ?? 'see the output').replace(/[.\s]+$/, '');
    return stop(key, stage, `Needs your input: ${question}${/[?!]$/.test(question) ? '' : '.'} Answer with a follow-up and YOLO continues.`);
  }

  if (stage === 'build' && v?.code === 'TESTS_FAILING') {
    if (card.pipeline.buildRetries < 1) {
      setPipeline(key, { buildRetries: card.pipeline.buildRetries + 1 });
      note(key, stage, 'Tests failing: asking Build to fix them (1 retry).');
      return advance(key, 'build', `The tests are still failing: ${v.detail ?? ''}\n\nFix the failures, run the tests again, and commit.`);
    }
    return stop(key, stage, `Tests still failing after a retry: ${v.detail ?? 'see the build report'}`);
  }

  if (stage === 'review') {
    if (v?.code === 'CHANGES_REQUESTED') {
      if (card.pipeline.fixRounds < yolo.maxFixRounds) {
        const round = card.pipeline.fixRounds + 1;
        setPipeline(key, { fixRounds: round, buildRetries: 0 });
        note(key, stage, `Review requested changes: sending them to Build (fix round ${round} of ${yolo.maxFixRounds}).`);
        const review = readOutput(key, 'review') ?? '';
        return advance(
          key,
          'build',
          `The code review requested changes:\n${v.detail ?? ''}\n\nFull review:\n\n${review}\n\nMake these changes, run the tests, and commit.`,
        );
      }
      return stop(key, stage, `Review still requests changes after ${yolo.maxFixRounds} fix round(s): ${v.detail ?? ''}`);
    }
  }

  if (stage === 'testing') {
    if (v?.code === 'FAILED') return stop(key, stage, `Tests failed: ${v.detail ?? 'see the test report'}`);
    if (v?.code !== 'PASSED') return stop(key, stage, 'Testing ended without saying whether the tests passed. Check the test report.');
    setPipeline(key, { state: 'finished', reason: 'Tested and ready: push & open the draft PR when you are.' });
    note(key, stage, 'YOLO finished: tests passed, ready for a pull request.');
    announce({ type: 'pipeline', key, stage, state: 'finished', reason: 'Tests passed. Ready for a pull request.' });
    return processQueue();
  }

  // After a fix-round Build, review again; otherwise move to the next stage.
  const next = stage === 'build' && card.pipeline.fixRounds > 0 ? 'review' : NEXT[stage];
  if (next) advance(key, next);
}

/** Starts queued YOLO tickets while there are free slots. */
function processQueue() {
  const { maxConcurrent } = getSettings().yolo;
  const queued = listCards()
    .filter((c) => c.pipeline?.state === 'queued' && c.pipeline.nextStage && yoloOn(c))
    .sort((a, b) => (a.pipeline!.startedAt ?? '').localeCompare(b.pipeline!.startedAt ?? ''));
  for (const card of queued) {
    if (runningPipelines() >= maxConcurrent) break;
    const stage = card.pipeline!.nextStage!;
    setPipeline(card.key, { state: 'running', reason: undefined, nextStage: undefined });
    advance(card.key, stage);
  }
}

export function initPipeline() {
  // A pipeline whose agent is being resumed (or is paused) carries on; others can't survive a restart.
  for (const card of listCards()) {
    const waiting = Object.values(card.runs).some((r) => isActiveStatus(r?.status));
    if (card.pipeline?.state === 'running' && !isRunning(card.key) && !waiting) {
      setPipeline(card.key, { state: 'stopped', reason: 'Flowboard restarted while this was running. Re-run the stage to continue.' });
    }
  }
  runEvents.on('finished', (ev: StageFinished) => {
    try {
      onFinished(ev);
    } catch (err) {
      console.error('YOLO pipeline error:', err);
    }
  });
  processQueue();
}

/** Call after settings change (e.g. more slots, or YOLO turned off by default). */
export function settingsChanged() {
  processQueue();
}
