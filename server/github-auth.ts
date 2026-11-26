// "Sign in with GitHub" by driving the GitHub CLI's web (device code) flow:
// gh prints a one-time code, the user approves it at github.com/login/device, gh stores the token.
import { spawn, type ChildProcess } from 'node:child_process';
import type { GhLoginState } from '../shared/types.ts';
import { ghStatus, sh } from './git.ts';

let state: GhLoginState = { status: 'idle' };
let child: ChildProcess | null = null;
let output = '';

export function getGhLoginState(): GhLoginState {
  return state;
}

export function startGhLogin(): Promise<GhLoginState> {
  if (state.status === 'waiting' && child) return Promise.resolve(state);
  output = '';
  state = { status: 'starting' };

  return new Promise((resolve) => {
    let settled = false;
    const settle = () => {
      if (!settled) {
        settled = true;
        resolve(state);
      }
    };

    const proc = spawn(
      'gh',
      ['auth', 'login', '--web', '--hostname', 'github.com', '--git-protocol', 'https', '--skip-ssh-key'],
      // The dashboard opens github.com itself, so stop gh from opening a second tab.
      { env: { ...process.env, GH_BROWSER: 'true', BROWSER: 'true', NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    child = proc;
    proc.stdin.end();

    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const code = output.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/)?.[1];
      if (code && state.status === 'starting') {
        state = {
          status: 'waiting',
          code,
          url: output.match(/https:\/\/github\.com\/login\/device\S*/)?.[0] ?? 'https://github.com/login/device',
          copied: /copied to clipboard/i.test(output),
        };
        settle();
      }
    };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);

    proc.on('error', (err: NodeJS.ErrnoException) => {
      state = {
        status: 'failed',
        error: err.code === 'ENOENT'
          ? 'The GitHub CLI (gh) is not installed. Install it from https://cli.github.com (macOS: brew install gh), then try again.'
          : err.message,
      };
      child = null;
      settle();
    });

    proc.on('exit', async (exitCode, signal) => {
      child = null;
      if (signal) {
        state = { status: 'idle' }; // cancelled or timed out
      } else if (exitCode === 0) {
        const gh = await ghStatus();
        state = gh.ok ? { status: 'done', login: gh.detail.replace(/^Signed in as /, '') } : { status: 'failed', error: gh.detail };
      } else {
        const lastLine = output.trim().split('\n').filter(Boolean).pop() ?? `gh exited with code ${exitCode}`;
        state = { status: 'failed', error: lastLine };
      }
      settle();
    });

    // Device codes expire after 15 minutes.
    setTimeout(() => proc === child && proc.kill(), 15 * 60_000).unref();
    // If gh never prints a code, don't leave the request hanging.
    setTimeout(() => {
      if (state.status === 'starting') {
        proc.kill();
        state = { status: 'failed', error: `gh didn't return a sign-in code. Output: ${output.trim().slice(0, 300) || '(none)'}` };
        settle();
      }
    }, 20_000).unref();
  });
}

/** Alternative: open a terminal window running `gh auth login` and let the user sign in there. */
export function openTerminalLogin() {
  const cmd = 'gh auth login --hostname github.com --web --git-protocol https';
  let proc: ChildProcess;
  if (process.platform === 'darwin') {
    proc = spawn('osascript', ['-e', 'tell application "Terminal" to activate', '-e', `tell application "Terminal" to do script "${cmd}"`]);
  } else if (process.platform === 'win32') {
    proc = spawn('cmd', ['/c', 'start', 'cmd', '/k', cmd], { shell: false });
  } else {
    proc = spawn('x-terminal-emulator', ['-e', `bash -c '${cmd}; exec bash'`]);
  }
  return new Promise<void>((resolve, reject) => {
    proc.on('error', () => reject(new Error(`Couldn't open a terminal. Run this yourself: ${cmd}`)));
    proc.on('exit', (code) =>
      code === 0 || code === null
        ? resolve()
        : reject(new Error(`Couldn't open a terminal (exit ${code}). Run this yourself: ${cmd}`)),
    );
  });
}

export function cancelGhLogin() {
  child?.kill();
  child = null;
  state = { status: 'idle' };
}

export async function ghLogout(): Promise<void> {
  const gh = await ghStatus();
  if (!gh.ok) return;
  const user = gh.detail.replace(/^Signed in as /, '');
  await sh('gh', ['auth', 'logout', '--hostname', 'github.com', '--user', user]);
  state = { status: 'idle' };
}
