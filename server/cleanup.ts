// After a ticket's PR is merged: remove its worktree and local branch, and move the card to Done.
// Only ever touches local state, never GitHub. Skips (with a note on the card) when that could lose work:
//   - the worktree has uncommitted changes
//   - the local branch has commits that aren't in the PR
import fs from 'node:fs';
import type { Card } from '../shared/types.ts';
import { announce } from './notify.ts';
import { appendLog, getCard, getSettings, listCards, updateCard } from './store.ts';
import { branchTip, deleteLocalBranch, isAncestor, prInfo, removeWorktree, sh } from './git.ts';
import { isRunning } from './runner.ts';

const POLL_MS = 5 * 60_000;
let checking = false;

function log(key: string, text: string) {
  appendLog(key, 'review', { ts: new Date().toISOString(), kind: 'system', text });
}

/** Removes a merged ticket's worktree and local branch if that can't lose work. Returns what happened. */
export async function cleanupCard(key: string, headOid: string): Promise<string> {
  const card = getCard(key);
  if (!card) throw new Error(`Unknown card ${key}`);
  if (isRunning(key)) throw new Error(`${key} has an agent running.`);
  const repo = card.repoPath;
  const done: string[] = [];
  // The PR may have commits added on GitHub; fetch its head so the "is everything in the PR?" checks can see it.
  if (repo) await sh('git', ['fetch', 'origin', headOid], repo).catch(() => {});

  const skip = (note: string) => {
    updateCard(key, (c) => (c.cleanupNote = note));
    log(key, `🧹 Cleanup skipped: ${note}`);
    return note;
  };

  if (card.worktreePath && fs.existsSync(card.worktreePath)) {
    if (!repo) return skip('the repository for this ticket is unknown, so the worktree was left in place.');
    const dirty = await sh('git', ['status', '--porcelain'], card.worktreePath).catch(() => '');
    if (dirty) return skip(`the worktree has uncommitted changes (${card.worktreePath}). Commit or discard them, then click Clean up.`);
    const head = await sh('git', ['rev-parse', 'HEAD'], card.worktreePath);
    if (!(await isAncestor(card.worktreePath, head, headOid).catch(() => false)) && head !== headOid) {
      return skip('the worktree has commits that are not in the merged PR. Push them or open another PR, then click Clean up.');
    }
    await removeWorktree(repo, card.worktreePath);
    done.push('removed the worktree');
  }

  if (repo && card.branch) {
    const tip = await branchTip(repo, card.branch);
    if (tip) {
      if (tip !== headOid && !(await isAncestor(repo, tip, headOid))) {
        return skip(`local branch ${card.branch} has commits that are not in the merged PR, so it was kept.`);
      }
      await deleteLocalBranch(repo, card.branch);
      done.push(`deleted local branch ${card.branch}`);
    }
  }

  const summary = done.length ? done.join(' and ') : 'nothing left to remove';
  updateCard(key, (c) => {
    c.cleanedUpAt = new Date().toISOString();
    c.cleanupNote = undefined;
    c.worktreePath = undefined;
    c.column = 'done';
    if (c.pipeline) c.pipeline = { ...c.pipeline, state: 'finished', reason: 'PR merged and cleaned up.' };
  });
  log(key, `🧹 PR merged: ${summary}.`);
  announce({ type: 'prMerged', key, summary });
  return summary;
}

/** Checks every card with an open PR; cleans up the merged ones (if auto-cleanup is on). */
export async function checkPullRequests(): Promise<void> {
  if (checking) return;
  checking = true;
  try {
    const cards = listCards().filter((c: Card) => c.prUrl && !c.cleanedUpAt && !isRunning(c.key));
    for (const card of cards) {
      let info;
      try {
        info = await prInfo(card.prUrl!);
      } catch {
        continue; // gh not signed in, offline, PR deleted… try again next time
      }
      if (info.state !== card.prState || info.mergedAt !== card.mergedAt) {
        updateCard(card.key, (c) => {
          c.prState = info.state;
          c.mergedAt = info.mergedAt;
        });
      }
      if (info.state === 'MERGED' && getSettings().autoCleanup && !getCard(card.key)?.cleanupNote) {
        await cleanupCard(card.key, info.headOid).catch((err: Error) => log(card.key, `🧹 Cleanup failed: ${err.message}`));
      }
    }
  } finally {
    checking = false;
  }
}

/** "Clean up" button: re-checks the PR and cleans up even if auto-cleanup is off or was skipped before. */
export async function cleanupNow(key: string): Promise<string> {
  const card = getCard(key);
  if (!card?.prUrl) throw new Error('This ticket has no pull request.');
  const info = await prInfo(card.prUrl);
  updateCard(key, (c) => {
    c.prState = info.state;
    c.mergedAt = info.mergedAt;
    c.cleanupNote = undefined;
  });
  if (info.state !== 'MERGED') throw new Error(`The pull request is ${info.state.toLowerCase()}, not merged yet.`);
  return cleanupCard(key, info.headOid);
}

export function initCleanup() {
  setTimeout(() => void checkPullRequests(), 10_000).unref();
  setInterval(() => void checkPullRequests(), POLL_MS).unref();
}
