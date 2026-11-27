// "Keep this Mac awake": stops macOS from going to sleep on its own while Flowboard runs, so the
// Telegram bot can answer and agents keep working while you're away. Uses the built-in
// `caffeinate -i` (prevent idle system sleep): the screen still turns off and locks as usual.
// `-w <pid>` makes caffeinate exit by itself when Flowboard exits, even if it crashes.
import { spawn, type ChildProcess } from 'node:child_process';

export const keepAwakeSupported = process.platform === 'darwin';

let proc: ChildProcess | null = null;

export function setKeepAwake(on: boolean) {
  const want = on && keepAwakeSupported;
  if (want && !proc) {
    const p = spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    p.unref();
    p.on('error', (err) => {
      console.error(`Keep awake: couldn't start caffeinate: ${err.message}`);
      if (proc === p) proc = null;
    });
    p.on('exit', () => {
      if (proc === p) proc = null;
    });
    proc = p;
  } else if (!want && proc) {
    proc.kill();
    proc = null;
  }
}

export function isKeepingAwake(): boolean {
  return !!proc;
}
