// git worktrees per ticket, plus the GitHub CLI for pull requests.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

export async function sh(cmd: string, args: string[], cwd?: string, input?: string): Promise<string> {
  try {
    if (input !== undefined) {
      return await new Promise<string>((resolve, reject) => {
        const child = execFile(cmd, args, { cwd, maxBuffer: 20 * 1024 * 1024, timeout: 120_000 }, (err, stdout, stderr) =>
          err ? reject(Object.assign(err, { stderr })) : resolve(stdout.trim()),
        );
        child.stdin?.end(input);
      });
    }
    const { stdout } = await execFileP(cmd, args, { cwd, maxBuffer: 20 * 1024 * 1024, timeout: 120_000 });
    return stdout.trim();
  } catch (err) {
    const e = err as Error & { stderr?: string };
    throw new Error(`${cmd} ${args.join(' ')} failed: ${(e.stderr || e.message).trim()}`);
  }
}

export async function isGitRepo(dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  try {
    await sh('git', ['rev-parse', '--git-dir'], dir);
    return true;
  } catch {
    return false;
  }
}

/** The branch to work from: the configured one, else origin's default branch, else the current branch. */
export async function detectBaseBranch(repo: string, configured: string): Promise<string> {
  if (configured) return configured;
  try {
    return await sh('git', ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repo); // e.g. origin/main
  } catch {
    return await sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], repo);
  }
}

export function branchName(prefix: string, key: string, summary: string): string {
  const slug = summary
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return `${prefix}${key}${slug ? '-' + slug : ''}`;
}

/** Creates (or reuses) the ticket's worktree on its own branch. */
export async function ensureWorktree(opts: {
  repo: string;
  worktree: string;
  branch: string;
  base: string;
}): Promise<void> {
  const { repo, worktree, branch, base } = opts;
  if (fs.existsSync(worktree) && (await isGitRepo(worktree))) return;
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  if (base.startsWith('origin/')) {
    // Best effort: work from the latest remote state, but don't fail offline.
    await sh('git', ['fetch', 'origin', base.slice('origin/'.length)], repo).catch(() => {});
  }
  let branchExists = true;
  try {
    await sh('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo);
  } catch {
    branchExists = false;
  }
  if (branchExists) await sh('git', ['worktree', 'add', worktree, branch], repo);
  else await sh('git', ['worktree', 'add', '-b', branch, worktree, base], repo);
}

export async function removeWorktree(repo: string, worktree: string): Promise<void> {
  await sh('git', ['worktree', 'remove', '--force', worktree], repo);
}

export interface StagedChanges {
  stat: string;
  /** '' if too big to read. */
  diff: string;
}

/**
 * Commits anything the agent left uncommitted. `message` can be written from the staged changes.
 * Returns true if a commit was made.
 */
export async function commitAll(cwd: string, message: string | ((changes: StagedChanges) => Promise<string>)): Promise<boolean> {
  const status = await sh('git', ['status', '--porcelain'], cwd);
  if (!status) return false;
  await sh('git', ['add', '-A'], cwd);
  const text = typeof message === 'string'
    ? message
    : await message({
        stat: await sh('git', ['diff', '--cached', '--stat'], cwd),
        diff: await sh('git', ['diff', '--cached'], cwd).catch(() => ''),
      });
  await sh('git', ['commit', '-F', '-'], cwd, text);
  return true;
}

/** Files with uncommitted changes: changed, staged, deleted or new (not counting .gitignore'd ones). Empty if git fails. */
export async function uncommittedFiles(cwd: string): Promise<string[]> {
  try {
    const changed = await sh('git', ['diff', '--name-only', 'HEAD'], cwd);
    const added = await sh('git', ['ls-files', '--others', '--exclude-standard'], cwd);
    return [...new Set(`${changed}\n${added}`.split('\n').filter(Boolean))];
  } catch {
    return [];
  }
}

/** What the branch changes against `base`: its commit subjects, a per-file summary and the diff ('' if too big to read). */
export async function branchChanges(cwd: string, base: string): Promise<{ head: string; commits: string; stat: string; diff: string }> {
  const [head, commits, stat, diff] = await Promise.all([
    sh('git', ['rev-parse', 'HEAD'], cwd),
    sh('git', ['log', '--format=- %s', `${base}..HEAD`], cwd),
    sh('git', ['diff', '--stat', `${base}...HEAD`], cwd),
    sh('git', ['diff', `${base}...HEAD`], cwd).catch(() => ''),
  ]);
  return { head, commits, stat, diff };
}

/**
 * Changes the message of the branch's last commit and nothing else: with --only and no paths, staged and
 * unstaged changes stay out of it. Refuses if the worktree isn't on `branch` or the commit is already in `base`.
 */
export async function rewordLastCommit(cwd: string, branch: string, base: string, message: string): Promise<{ from: string; to: string }> {
  const current = await sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  if (current !== branch) throw new Error(`The worktree is on ${current}, not the ticket's branch ${branch}.`);
  if ((await commitsAhead(cwd, base)) === 0) throw new Error(`The branch has no commits of its own yet: its last commit belongs to ${base}.`);
  const from = await sh('git', ['rev-parse', '--short', 'HEAD'], cwd);
  await sh('git', ['commit', '--amend', '--only', '-F', '-'], cwd, message.trim() + '\n');
  return { from, to: await sh('git', ['rev-parse', '--short', 'HEAD'], cwd) };
}

export async function commitsAhead(cwd: string, base: string): Promise<number> {
  return Number(await sh('git', ['rev-list', '--count', `${base}..HEAD`], cwd));
}

/** Pushes the branch and opens a draft PR. Returns the PR URL. */
export async function openDraftPr(opts: {
  cwd: string;
  branch: string;
  base: string;
  title: string;
  body: string;
}): Promise<string> {
  const { cwd, branch, base, title, body } = opts;
  await sh('git', ['push', '-u', 'origin', branch], cwd);
  const baseName = base.replace(/^origin\//, '');
  try {
    return await sh('gh', ['pr', 'create', '--draft', '--base', baseName, '--head', branch, '--title', title, '--body-file', '-'], cwd, body);
  } catch (err) {
    // A PR may already exist for this branch (e.g. re-running review): return it.
    const existing = await sh('gh', ['pr', 'view', branch, '--json', 'url', '--jq', '.url'], cwd).catch(() => '');
    if (existing) return existing;
    throw err;
  }
}

export interface PushComparison {
  /** origin's copy of the branch, or null if origin doesn't have it. */
  remote: string | null;
  /** Commits a push would add ("abc1234 subject"), newest first. */
  ahead: string[];
  /** Commits on origin the local branch no longer has (after an amend or rebase): pushing replaces them. */
  replaced: string[];
}

/** Fetches `branch` from origin and compares it with the worktree's HEAD, which must be on that branch. */
export async function comparePushed(cwd: string, branch: string, base: string): Promise<PushComparison> {
  const current = await sh('git', ['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  if (current !== branch) throw new Error(`The worktree is on ${current}, not the PR's branch ${branch}. Switch it back before pushing.`);
  let remote: string | null = null;
  try {
    await sh('git', ['fetch', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], cwd);
    remote = await sh('git', ['rev-parse', `refs/remotes/origin/${branch}`], cwd);
  } catch (err) {
    if (!/couldn't find remote ref/i.test((err as Error).message)) throw err;
  }
  const subjects = async (range: string) => {
    const out = await sh('git', ['log', '--format=%h %s', range], cwd);
    return out ? out.split('\n') : [];
  };
  return {
    remote,
    ahead: await subjects(remote ? `${remote}..HEAD` : `${base}..HEAD`),
    replaced: remote ? await subjects(`HEAD..${remote}`) : [],
  };
}

/**
 * Pushes HEAD to origin's `branch`. With `replace` (the commit origin is expected to have), overwrites it
 * with --force-with-lease, so it fails instead if origin changed meanwhile. Without it, only a fast-forward works.
 */
export async function pushBranch(cwd: string, branch: string, replace?: string): Promise<void> {
  const lease = replace ? [`--force-with-lease=refs/heads/${branch}:${replace}`] : [];
  await sh('git', ['push', ...lease, 'origin', `HEAD:refs/heads/${branch}`], cwd);
}

export async function ghStatus(): Promise<{ ok: boolean; detail: string }> {
  try {
    const login = await sh('gh', ['api', 'user', '--jq', '.login']);
    return { ok: true, detail: `Signed in as ${login}` };
  } catch (err) {
    const msg = (err as Error).message;
    if (msg.includes('ENOENT')) return { ok: false, detail: 'GitHub CLI (gh) is not installed' };
    return { ok: false, detail: 'Not signed in to GitHub' };
  }
}

// ---------- after the PR ----------
export interface PrInfo {
  state: 'DRAFT' | 'OPEN' | 'MERGED' | 'CLOSED';
  mergedAt?: string;
  /** The commit GitHub has as the PR's head. */
  headOid: string;
}

export async function prInfo(url: string): Promise<PrInfo> {
  const json = JSON.parse(await sh('gh', ['pr', 'view', url, '--json', 'state,isDraft,mergedAt,headRefOid'])) as {
    state: 'OPEN' | 'MERGED' | 'CLOSED';
    isDraft: boolean;
    mergedAt?: string | null;
    headRefOid: string;
  };
  return {
    state: json.state === 'OPEN' && json.isDraft ? 'DRAFT' : json.state,
    mergedAt: json.mergedAt ?? undefined,
    headOid: json.headRefOid,
  };
}

/** True if `commit` is `target` or one of its ancestors (i.e. contains no work beyond it). */
export async function isAncestor(repo: string, commit: string, target: string): Promise<boolean> {
  try {
    await sh('git', ['merge-base', '--is-ancestor', commit, target], repo);
    return true;
  } catch {
    return false;
  }
}

export async function branchTip(repo: string, branch: string): Promise<string | null> {
  try {
    return await sh('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo);
  } catch {
    return null;
  }
}

export async function deleteLocalBranch(repo: string, branch: string): Promise<void> {
  // -D: after a squash or rebase merge git can't tell the branch is merged; callers check it's safe first.
  await sh('git', ['branch', '-D', branch], repo);
}
