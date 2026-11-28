// Live readings of this computer for the System panel: CPU, memory, GPU, network, disks, and how much
// each running agent uses. Sampled every 2 seconds into an hour of history that lives in memory only.
// macOS gets everything; elsewhere the macOS-only readings are null and the panel shows a dash.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentUsage, StatsResponse, StatsSample, SystemInfo } from '../shared/types.ts';
import { DATA_DIR, emit, getSettings } from './store.ts';

const INTERVAL_MS = 2000;
const INFO_EVERY_MS = 30_000;
const KEEP_MS = 60 * 60 * 1000;
const isMac = process.platform === 'darwin';
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** Runs a read-only system command; an empty string if it fails or isn't there. */
function sh(cmd: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 1500, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => resolve(err ? '' : stdout));
  });
}

const round1 = (n: number) => Math.round(n * 10) / 10;
const pct = (n: number) => Math.max(0, Math.min(100, n));

// ---------- which process is which agent ----------

const tags = new Map<string, { id: string; label: string }>();

/**
 * Lets the System panel credit an agent's CPU and memory to its ticket. `tag` is a UUID on the agent's
 * command line (its session ID). Returns the function to call when the agent ends.
 */
export function tagAgentProcess(tag: string | undefined, id: string, label: string): () => void {
  if (!tag) return () => {};
  tags.set(tag, { id, label });
  return () => {
    if (tags.get(tag)?.id === id) tags.delete(tag);
  };
}

/** "245:29.06", "1:02:03.40" or "2-01:02:03" → seconds. */
function cpuSeconds(s: string): number {
  const [days, rest] = s.includes('-') ? s.split('-') : ['0', s];
  return rest.split(':').reduce((acc, part) => acc * 60 + Number(part), 0) + Number(days) * 86400;
}

let prevProcCpu = new Map<number, number>();
let prevProcAt = 0;

async function agentReading(): Promise<AgentUsage[]> {
  if (process.platform === 'win32') return [];
  const out = await sh('ps', ['-axo', 'pid=,ppid=,rss=,time=,command=']);
  if (!out) return [];
  const now = Date.now();
  const dt = prevProcAt ? (now - prevProcAt) / 1000 : 0;
  const procs = new Map<number, { ppid: number; rss: number; cpu: number; cmd: string }>();
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), rss: Number(m[3]) * 1024, cpu: cpuSeconds(m[4]), cmd: m[5] });
  }

  // The agents' own Claude processes: found by the tag on their command line. Any other Claude process
  // Flowboard started (e.g. the usage check) is "Other".
  const owner = new Map<number, { id: string; label: string } | null>();
  for (const [pid, p] of procs) {
    const tag = p.cmd.match(UUID)?.map((u) => tags.get(u)).find(Boolean);
    if (tag) owner.set(pid, tag);
    else if (p.ppid === process.pid && /claude/i.test(p.cmd)) owner.set(pid, { id: 'other', label: 'Other agent' });
  }
  // Everything an agent started (builds, tests, git…) counts toward it: the nearest tagged ancestor wins.
  const ownerOf = (pid: number): { id: string; label: string } | null => {
    const seen: number[] = [];
    let cur = pid;
    let found: { id: string; label: string } | null = null;
    while (cur > 1 && cur !== process.pid) {
      if (owner.has(cur)) {
        found = owner.get(cur)!;
        break;
      }
      seen.push(cur);
      const p = procs.get(cur);
      if (!p) break;
      cur = p.ppid;
    }
    for (const s of seen) owner.set(s, found);
    return found;
  };

  const totals = new Map<string, AgentUsage>();
  const cpuNow = new Map<number, number>();
  for (const [pid, p] of procs) {
    cpuNow.set(pid, p.cpu);
    const o = ownerOf(pid);
    if (!o) continue;
    // A process that appeared since the last reading did all its work in this interval.
    const before = prevProcCpu.get(pid) ?? (prevProcAt ? 0 : p.cpu);
    const cpu = dt > 0 ? Math.max(0, ((p.cpu - before) / dt) * 100) : 0;
    const t = totals.get(o.id) ?? { id: o.id, label: o.label, cpu: 0, mem: 0 };
    t.cpu += cpu;
    t.mem += p.rss;
    totals.set(o.id, t);
  }
  prevProcCpu = cpuNow;
  prevProcAt = now;
  return [...totals.values()].map((a) => ({ ...a, cpu: round1(a.cpu) }));
}

// ---------- CPU, memory, GPU, network ----------

let prevCpu: { idle: number; total: number }[] | null = null;

function cpuReading(): { cpu: number; cores: number[] } {
  const now = os.cpus().map(({ times: t }) => ({ idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq }));
  const prev = prevCpu;
  prevCpu = now;
  if (!prev || prev.length !== now.length) return { cpu: 0, cores: now.map(() => 0) };
  let busy = 0;
  let all = 0;
  const cores = now.map((c, i) => {
    const total = c.total - prev[i].total;
    const idle = c.idle - prev[i].idle;
    busy += total - idle;
    all += total;
    return total > 0 ? Math.round(pct((100 * (total - idle)) / total)) : 0;
  });
  return { cpu: all > 0 ? round1(pct((100 * busy) / all)) : 0, cores };
}

async function memReading(): Promise<Pick<StatsSample, 'mem' | 'pressure' | 'swap'>> {
  const total = os.totalmem();
  const fallback = { mem: { used: total - os.freemem(), total }, pressure: null, swap: null };
  if (!isMac) return fallback;
  const [vm, sc] = await Promise.all([sh('vm_stat', []), sh('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level', 'vm.swapusage'])]);
  const page = Number(/page size of (\d+) bytes/.exec(vm)?.[1]) || 16384;
  const pages = (label: string) => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(vm)?.[1] ?? NaN);
  // Activity Monitor's "Memory Used": app memory (anonymous minus purgeable) + wired + compressed.
  const used = (pages('Anonymous pages') - pages('Pages purgeable') + pages('Pages wired down') + pages('Pages occupied by compressor')) * page;
  const [level, swapLine = ''] = sc.trim().split('\n');
  const unit = (n: string, u: string) => Number(n) * (u === 'G' ? 1024 ** 3 : u === 'K' ? 1024 : 1024 ** 2);
  const swap = /total = ([\d.]+)([KMG])\s+used = ([\d.]+)([KMG])/.exec(swapLine);
  return {
    mem: Number.isFinite(used) && used > 0 ? { used: Math.min(used, total), total } : fallback.mem,
    pressure: ({ 1: 'normal', 2: 'warning', 4: 'critical' } as const)[Number(level) as 1 | 2 | 4] ?? null,
    swap: swap ? { total: Math.round(unit(swap[1], swap[2])), used: Math.round(unit(swap[3], swap[4])) } : null,
  };
}

async function gpuReading(): Promise<number | null> {
  if (!isMac) return null;
  const out = await sh('ioreg', ['-r', '-d', '1', '-c', 'IOAccelerator']);
  const vals = [...out.matchAll(/"Device Utilization %"=(\d+)/g)].map((m) => Number(m[1]));
  return vals.length ? pct(Math.max(...vals)) : null;
}

let prevNet: { t: number; rx: number; tx: number } | null = null;

async function netReading(): Promise<StatsSample['net']> {
  if (!isMac) return null;
  const out = await sh('netstat', ['-ibn']);
  let rx = 0;
  let tx = 0;
  let found = false;
  // Wi-Fi and Ethernet only (en*): VPN tunnels would count the same traffic twice.
  for (const line of out.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 10 || !/^en\d+$/.test(f[0]) || !f[2]?.startsWith('<Link#')) continue;
    rx += Number(f[f.length - 5]) || 0; // Ibytes
    tx += Number(f[f.length - 2]) || 0; // Obytes
    found = true;
  }
  if (!found) return null;
  const t = Date.now();
  const prev = prevNet;
  prevNet = { t, rx, tx };
  if (!prev) return { down: 0, up: 0 };
  const secs = (t - prev.t) / 1000;
  return { down: Math.round(Math.max(0, rx - prev.rx) / secs), up: Math.round(Math.max(0, tx - prev.tx) / secs) };
}

// ---------- slow-changing info ----------

async function diskInfo(): Promise<SystemInfo['disks']> {
  if (process.platform === 'win32') return [];
  const paths = [...new Set(['/', DATA_DIR, ...Object.values(getSettings().repos)])].filter((p) => fs.existsSync(p));
  const out = await sh('df', ['-kP', ...paths]);
  const disks = new Map<string, SystemInfo['disks'][number]>();
  for (const line of out.split('\n').slice(1)) {
    const m = /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%\s+(.+)$/.exec(line.trim());
    if (!m) continue;
    const mount = m[5];
    const name = mount === '/' || mount.startsWith('/System/Volumes/') ? 'Internal disk' : mount.startsWith('/Volumes/') ? path.basename(mount) : mount;
    if (!disks.has(name)) disks.set(name, { name, mount, total: Number(m[2]) * 1024, free: Number(m[4]) * 1024 });
  }
  return [...disks.values()];
}

async function powerInfo(): Promise<Pick<SystemInfo, 'power' | 'throttle'>> {
  if (!isMac) return { power: null, throttle: null };
  const [batt, therm] = await Promise.all([sh('pmset', ['-g', 'batt']), sh('pmset', ['-g', 'therm'])]);
  const source = /'Battery Power'/.test(batt) ? 'battery' : /'AC Power'/.test(batt) ? 'ac' : null;
  const level = /(\d+)%;\s*([a-z ]+);/i.exec(batt);
  const limit = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(therm);
  return {
    power: source ? { source, ...(level ? { battery: Number(level[1]), charging: /^charg(ing|ed)/i.test(level[2].trim()) } : {}) } : null,
    throttle: therm ? { slowed: !!limit && Number(limit[1]) < 100, ...(limit ? { cpuLimit: Number(limit[1]) } : {}) } : null,
  };
}

async function readInfo(): Promise<SystemInfo> {
  const [disks, power] = await Promise.all([diskInfo(), powerInfo()]);
  const cpus = os.cpus();
  return { chip: cpus[0]?.model.trim() ?? '', cores: cpus.length, uptime: Math.round(os.uptime()), disks, ...power };
}

// ---------- sampling loop ----------

const history: StatsSample[] = [];
let info: SystemInfo = { chip: os.cpus()[0]?.model.trim() ?? '', cores: os.cpus().length, uptime: Math.round(os.uptime()), power: null, throttle: null, disks: [] };
let infoAt = 0;
let busy = false;
let primed = false;
let timer: NodeJS.Timeout | undefined;

async function tick() {
  if (busy) return; // a slow reading never piles up behind itself
  busy = true;
  try {
    const cpu = cpuReading();
    const [mem, gpu, net, agents] = await Promise.all([memReading(), gpuReading(), netReading(), agentReading()]);
    if (!primed) {
      primed = true; // the first reading only sets the baseline for CPU and network rates
      return;
    }
    const sample: StatsSample = { t: Date.now(), ...cpu, ...mem, gpu, net, agents };
    history.push(sample);
    while (history.length && history[0].t < sample.t - KEEP_MS) history.shift();
    let fresh: SystemInfo | undefined;
    if (sample.t - infoAt >= INFO_EVERY_MS) {
      infoAt = sample.t;
      info = fresh = await readInfo();
    }
    emit({ type: 'stats', sample, ...(fresh ? { info: fresh } : {}) });
  } catch (err) {
    console.warn('[stats] reading failed:', (err as Error).message);
  } finally {
    busy = false;
  }
}

export function startSystemStats() {
  if (timer) return;
  infoAt = Date.now();
  void readInfo().then((i) => (info = i)).catch(() => {});
  void tick();
  timer = setInterval(() => void tick(), INTERVAL_MS);
  timer.unref();
}

export function getStats(): StatsResponse {
  return { intervalMs: INTERVAL_MS, info: { ...info, uptime: Math.round(os.uptime()) }, samples: history };
}
