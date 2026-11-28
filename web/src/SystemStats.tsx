// System panel, to the right of the Agents bar: this computer's CPU, memory, GPU, network, disks, and how
// much each running agent uses. Narrow, it lists the numbers; wide enough, it draws a graph for each.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';
import type { StatsSample, SystemInfo } from '../../shared/types.ts';
import { api, onResync, subscribe } from './api.ts';

const KEEP_MS = 60 * 60 * 1000;
/** Below this content width the panel shows numbers only. */
export const GRAPHS_MIN_WIDTH = 400;
const RANGES = [
  { id: '5m', label: '5 min', ms: 5 * 60 * 1000 },
  { id: '15m', label: '15 min', ms: 15 * 60 * 1000 },
  { id: '1h', label: '1 hour', ms: KEEP_MS },
] as const;
type RangeId = (typeof RANGES)[number]['id'];
const SLOTS = 8; // categorical colors for agent lines; a 9th agent folds into "Other"

function readPref(key: string): string | null {
  try {
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writePref(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

// ---------- data ----------

interface StatsState {
  info: SystemInfo | null;
  samples: StatsSample[];
  intervalMs: number;
}

/** The last hour of readings, kept live from the server. */
export function useSystemStats(): StatsState {
  const [state, setState] = useState<StatsState>({ info: null, samples: [], intervalMs: 2000 });
  useEffect(() => {
    const load = () => api.stats().then((d) => setState({ info: d.info, samples: d.samples, intervalMs: d.intervalMs })).catch(() => {});
    void load();
    const offResync = onResync(() => void load());
    const off = subscribe((e) => {
      if (e.type !== 'stats') return;
      setState((s) => {
        const cutoff = e.sample.t - KEEP_MS;
        let start = 0;
        while (start < s.samples.length && s.samples[start].t < cutoff) start++;
        const kept = s.samples.slice(start).filter((x) => x.t < e.sample.t);
        return { ...s, info: e.info ?? s.info, samples: [...kept, e.sample] };
      });
    });
    return () => {
      off();
      offResync();
    };
  }, []);
  return state;
}

// ---------- formatting ----------

export function fmtBytes(n: number, digits = 1): string {
  if (n < 1024) return `${Math.round(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 100 || i < 2 ? Math.round(v) : v.toFixed(digits)} ${units[i]}`;
}
const fmtRate = (n: number) => `${fmtBytes(n)}/s`;
const fmtPct = (n: number) => `${Math.round(n)}%`;
function fmtUptime(s: number): string {
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d} d ${h} h` : h > 0 ? `${h} h ${m} m` : `${m} m`;
}
const fmtTime = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** The next round number at or above v: 1, 2, 2.5, 5 × 10ⁿ. */
function niceCeil(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  return ([1, 2, 2.5, 5, 10].find((m) => m * p >= v) ?? 10) * p;
}
function niceBytes(v: number): number {
  if (v <= 1024) return 1024;
  const k = 1024 ** Math.floor(Math.log(v) / Math.log(1024));
  return niceCeil(v / k) * k;
}

const pressureNote = (p: StatsSample['pressure']) =>
  p === 'critical' ? '⛔ Memory pressure critical' : p === 'warning' ? '⚠ Memory pressure high' : null;

function powerText(info: SystemInfo): string | null {
  if (!info.power) return null;
  if (info.power.source === 'ac') return info.power.battery !== undefined ? `Plugged in · ${info.power.battery}%` : 'Plugged in';
  return `Battery ${info.power.battery ?? '?'}%${info.power.charging ? ' · charging' : ''}`;
}
function throttleText(info: SystemInfo): string | null {
  if (!info.throttle) return null;
  return info.throttle.slowed ? `⚠ Slowed by heat (CPU at ${info.throttle.cpuLimit}%)` : 'Not slowed by heat';
}

// ---------- agents: stable colors ----------

interface AgentLine {
  id: string;
  label: string;
  slot: number | null; // null = gray "Other"
}

/** Each agent keeps its color while it's on screen; colors never move to another agent. */
function useAgentLines(samples: StatsSample[]): AgentLine[] {
  const slots = useRef(new Map<string, number>());
  const seen = new Map<string, string>();
  for (const s of samples) for (const a of s.agents) if (!seen.has(a.id)) seen.set(a.id, a.label);
  const m = slots.current;
  for (const id of [...m.keys()]) if (!seen.has(id)) m.delete(id);
  const lines: AgentLine[] = [];
  let other = false;
  for (const [id, label] of seen) {
    if (id !== 'other' && !m.has(id)) {
      const used = new Set(m.values());
      const free = Array.from({ length: SLOTS }, (_, i) => i).find((i) => !used.has(i));
      if (free !== undefined) m.set(id, free);
    }
    const slot = m.get(id);
    if (slot === undefined) other = true;
    else lines.push({ id, label, slot });
  }
  if (other) lines.push({ id: 'other', label: 'Other', slot: null });
  return lines;
}
const lineColor = (l: AgentLine) => (l.slot === null ? 'var(--muted)' : `var(--series-${l.slot + 1})`);

// ---------- chart ----------

interface Series {
  id: string;
  label: string;
  color: string;
  values: (number | null)[];
}

/**
 * A small line chart over time with a hover/focus crosshair. `times` are the readings in view; each series
 * has a value per reading (null = no line there). Lines break where readings stopped (sleep, restart).
 */
function Chart(props: {
  label: string;
  times: number[];
  series: Series[];
  from: number;
  to: number;
  max: number;
  format: (v: number) => string;
  intervalMs: number;
  area?: boolean;
}) {
  const { times, series, from, to, max, format } = props;
  const [hover, setHover] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const W = 1000;
  const H = 100;
  const x = (t: number) => ((t - from) / (to - from)) * W;
  const y = (v: number) => H - (Math.min(v, max) / max) * (H - 4);
  const gap = props.intervalMs * 3;

  const paths = useMemo(
    () =>
      series.map((s) => {
        let line = '';
        let fill = '';
        let seg: [number, number][] = [];
        const flush = () => {
          if (seg.length === 1) seg.push([seg[0][0] + 0.5, seg[0][1]]); // a single reading still shows, as a dot
          if (seg.length) {
            line += seg.map(([px, py], i) => `${i ? 'L' : 'M'}${px.toFixed(1)},${py.toFixed(1)}`).join('');
            if (props.area) fill += `M${seg[0][0].toFixed(1)},${H}` + seg.map(([px, py]) => `L${px.toFixed(1)},${py.toFixed(1)}`).join('') + `L${seg[seg.length - 1][0].toFixed(1)},${H}Z`;
          }
          seg = [];
        };
        times.forEach((t, i) => {
          const v = s.values[i];
          if (v === null || (i > 0 && t - times[i - 1] > gap)) flush();
          if (v !== null) seg.push([x(t), y(v)]);
        });
        flush();
        return { id: s.id, color: s.color, line, fill };
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [times, series, from, to, max],
  );

  const nearest = (clientX: number) => {
    const r = box.current!.getBoundingClientRect();
    const t = from + ((clientX - r.left) / r.width) * (to - from);
    let lo = 0;
    let hi = times.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (times[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo > 0 && t - times[lo - 1] < times[lo] - t ? lo - 1 : lo;
  };
  const onMove = (e: PointerEvent) => times.length && setHover(nearest(e.clientX));
  const onKey = (e: KeyboardEvent) => {
    if (!times.length) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1;
      setHover((h) => Math.max(0, Math.min(times.length - 1, (h ?? times.length - 1) + (e.key === 'ArrowLeft' ? -step : step))));
    }
  };

  const hx = hover !== null && times[hover] !== undefined ? (x(times[hover]) / W) * 100 : null;
  const last = (s: Series) => [...s.values].reverse().find((v) => v !== null) ?? null;
  const summary = series.map((s) => `${s.label} ${last(s) === null ? 'none' : format(last(s)!)}`).join(', ');

  return (
    <div
      ref={box}
      className="chart"
      tabIndex={0}
      role="img"
      aria-label={`${props.label}: ${summary}. Arrow keys read earlier values.`}
      onPointerMove={onMove}
      onPointerLeave={() => setHover(null)}
      onFocus={() => times.length && setHover((h) => h ?? times.length - 1)}
      onBlur={() => setHover(null)}
      onKeyDown={onKey}
    >
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden>
        <line className="chart-grid" x1="0" x2={W} y1={H / 2} y2={H / 2} vectorEffect="non-scaling-stroke" />
        <line className="chart-base" x1="0" x2={W} y1={H - 0.5} y2={H - 0.5} vectorEffect="non-scaling-stroke" />
        {paths.map((p) => p.fill && <path key={`${p.id}-fill`} d={p.fill} fill={p.color} opacity={0.1} />)}
        {paths.map((p) => (
          <path key={p.id} d={p.line} fill="none" stroke={p.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
        ))}
      </svg>
      <span className="chart-max">{format(max)}</span>
      {hx !== null && hover !== null && (
        <>
          <span className="chart-cross" style={{ left: `${hx}%` }} />
          <div className={`chart-tip ${hx > 55 ? 'left' : ''}`} style={hx > 55 ? { right: `${100 - hx}%` } : { left: `${hx}%` }}>
            <div className="muted">{fmtTime(times[hover])}</div>
            {series.map((s) => (
              <div key={s.id} className="chart-tip-row">
                <i style={{ background: s.color }} />
                <strong>{s.values[hover] === null ? '—' : format(s.values[hover]!)}</strong>
                {series.length > 1 && <span className="muted">{s.label}</span>}
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

function StatCard(props: { title: string; value: ReactNode; sub?: ReactNode; children?: ReactNode; wide?: boolean }) {
  return (
    <div className={`stat-card ${props.wide ? 'wide' : ''}`}>
      <div className="stat-card-head">
        <span className="stat-title">{props.title}</span>
        <span className="stat-value">{props.value}</span>
      </div>
      {props.sub && <div className="stat-sub muted small">{props.sub}</div>}
      {props.children}
    </div>
  );
}

function Legend({ items }: { items: { id: string; color: string; label: string; value: string }[] }) {
  return (
    <div className="stat-legend">
      {items.map((it) => (
        <span key={it.id} className="stat-legend-item">
          <i style={{ background: it.color }} />
          <span className="stat-legend-label">{it.label}</span>
          <strong>{it.value}</strong>
        </span>
      ))}
    </div>
  );
}

// ---------- panel ----------

export function SystemPanel(props: { collapsed: boolean; onExpand: () => void }) {
  const { info, samples, intervalMs } = useSystemStats();
  const body = useRef<HTMLDivElement>(null);
  const [wide, setWide] = useState(false);
  const [range, setRange] = useState<RangeId>(() => (RANGES.some((r) => r.id === readPref('flowboard.statsRange')) ? (readPref('flowboard.statsRange') as RangeId) : '15m'));
  useEffect(() => writePref('flowboard.statsRange', range), [range]);

  // Numbers when narrow, graphs once there's room: measured on the content box, so reserved space counts.
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWide(entry.contentRect.width >= GRAPHS_MIN_WIDTH));
    ro.observe(el);
    return () => ro.disconnect();
  }, [props.collapsed]);

  const now = samples.length ? samples[samples.length - 1] : null;
  const ms = RANGES.find((r) => r.id === range)!.ms;
  const to = now?.t ?? Date.now();
  const from = to - ms;
  const view = useMemo(() => samples.filter((s) => s.t >= from), [samples, from]);
  const times = useMemo(() => view.map((s) => s.t), [view]);
  const lines = useAgentLines(view);

  const agentsNow = now?.agents ?? [];
  const agentCpu = agentsNow.reduce((n, a) => n + a.cpu, 0);
  const agentMem = agentsNow.reduce((n, a) => n + a.mem, 0);

  if (props.collapsed) {
    return (
      <div className="stats collapsed">
        <button className="stats-head" onClick={props.onExpand} title="Show the System panel">
          <span className="dock-title">System</span>
          {now && (
            <span className="muted small stats-mini">
              CPU {fmtPct(now.cpu)} · RAM {fmtPct((100 * now.mem.used) / now.mem.total)}
              {now.gpu !== null && ` · GPU ${fmtPct(now.gpu)}`}
            </span>
          )}
        </button>
      </div>
    );
  }

  const memPct = now ? (100 * now.mem.used) / now.mem.total : 0;
  const series = (id: string, label: string, pick: (s: StatsSample) => number | null, color = 'var(--series-1)'): Series => ({
    id, label, color, values: view.map(pick),
  });
  const agentSeries = (pick: (a: StatsSample['agents'][number]) => number): Series[] =>
    lines.map((l) => ({
      id: l.id,
      label: l.label,
      color: lineColor(l),
      values: view.map((s) => {
        const mine = s.agents.filter((a) => (l.slot === null ? !lines.some((x) => x.slot !== null && x.id === a.id) : a.id === l.id));
        return mine.length ? mine.reduce((n, a) => n + pick(a), 0) : null;
      }),
    }));
  const chartProps = { times, from, to, intervalMs };
  const peak = (vals: Series[]) => Math.max(0, ...vals.flatMap((s) => s.values.filter((v): v is number => v !== null)));

  return (
    <div className="stats">
      <div className="stats-head">
        <span className="dock-title">System</span>
        {info && <span className="muted small stats-chip">{info.chip} · {info.cores} cores</span>}
        <span className="spacer" />
        {wide && (
          <div className="seg" role="group" aria-label="Time shown in the graphs">
            {RANGES.map((r) => (
              <button key={r.id} className={range === r.id ? 'active' : ''} aria-pressed={range === r.id} onClick={() => setRange(r.id)}>
                {r.label}
              </button>
            ))}
          </div>
        )}
      </div>
      <div className="stats-body" ref={body}>
        {!now ? (
          <p className="muted small">Taking the first readings…</p>
        ) : !wide ? (
          <dl className="stats-list">
            <dt>CPU</dt>
            <dd>{fmtPct(now.cpu)}</dd>
            <dt>Memory</dt>
            <dd>
              {fmtPct(memPct)} <span className="muted">{fmtBytes(now.mem.used)} / {fmtBytes(now.mem.total, 0)}</span>
            </dd>
            {pressureNote(now.pressure) && <dd className="stats-note warn-text">{pressureNote(now.pressure)}</dd>}
            {now.gpu !== null && (
              <>
                <dt>GPU</dt>
                <dd>{fmtPct(now.gpu)}</dd>
              </>
            )}
            {now.net && (
              <>
                <dt>Network</dt>
                <dd>↓ {fmtRate(now.net.down)} <span className="muted">↑ {fmtRate(now.net.up)}</span></dd>
              </>
            )}
            {now.swap && (
              <>
                <dt>Swap</dt>
                <dd>{fmtBytes(now.swap.used)} <span className="muted">/ {fmtBytes(now.swap.total, 0)}</span></dd>
              </>
            )}
            <dt>Agents</dt>
            <dd>
              {agentsNow.length === 0 ? <span className="muted">none running</span> : <>{fmtPct(agentCpu)} CPU <span className="muted">{fmtBytes(agentMem)}</span></>}
            </dd>
            {agentsNow.map((a) => (
              <dd key={a.id} className="stats-note muted" title={`${a.label}: ${fmtPct(a.cpu)} CPU, ${fmtBytes(a.mem)}`}>
                {a.label} · {fmtPct(a.cpu)} · {fmtBytes(a.mem)}
              </dd>
            ))}
            {info?.disks.map((d) => (
              <FragmentRow key={d.mount} label={d.name}>
                {fmtBytes(d.free, 0)} free <span className="muted">/ {fmtBytes(d.total, 0)}</span>
              </FragmentRow>
            ))}
            {info && (
              <>
                <dt>Uptime</dt>
                <dd>{fmtUptime(info.uptime)}</dd>
                {powerText(info) && (
                  <>
                    <dt>Power</dt>
                    <dd>{powerText(info)}</dd>
                  </>
                )}
                {info.throttle?.slowed && <dd className="stats-note warn-text">{throttleText(info)}</dd>}
              </>
            )}
          </dl>
        ) : (
          <div className="stats-grid">
            <StatCard title="CPU" value={fmtPct(now.cpu)} sub={info ? `${info.cores} cores · each bar is one core` : undefined}>
              <Chart label="CPU" {...chartProps} area series={[series('cpu', 'CPU', (s) => s.cpu)]} max={100} format={fmtPct} />
              <div className="cores" aria-label={`Per core: ${now.cores.map(fmtPct).join(', ')}`}>
                {now.cores.map((c, i) => (
                  <span key={i} title={`Core ${i + 1}: ${fmtPct(c)}`}>
                    <i style={{ height: `${Math.max(c, 2)}%` }} />
                  </span>
                ))}
              </div>
            </StatCard>

            <StatCard
              title="Memory"
              value={fmtPct(memPct)}
              sub={<>{fmtBytes(now.mem.used)} of {fmtBytes(now.mem.total, 0)} used{pressureNote(now.pressure) && <> · <span className="warn-text">{pressureNote(now.pressure)}</span></>}</>}
            >
              <Chart label="Memory used" {...chartProps} area series={[series('mem', 'Memory', (s) => (100 * s.mem.used) / s.mem.total)]} max={100} format={fmtPct} />
            </StatCard>

            {now.gpu !== null && (
              <StatCard title="GPU" value={fmtPct(now.gpu)} sub="Graphics processor busy">
                <Chart label="GPU" {...chartProps} area series={[series('gpu', 'GPU', (s) => s.gpu)]} max={100} format={fmtPct} />
              </StatCard>
            )}

            {now.net && (() => {
              const net = [
                series('down', 'Download', (s) => s.net?.down ?? null, 'var(--series-1)'),
                series('up', 'Upload', (s) => s.net?.up ?? null, 'var(--series-2)'),
              ];
              return (
                <StatCard title="Network" value={<>↓ {fmtRate(now.net!.down)}</>} sub={<>↑ {fmtRate(now.net!.up)} · Wi-Fi and Ethernet</>}>
                  <Chart label="Network" {...chartProps} series={net} max={niceBytes(peak(net))} format={fmtRate} />
                  <Legend items={net.map((s, i) => ({ id: s.id, color: s.color, label: s.label, value: fmtRate(i === 0 ? now.net!.down : now.net!.up) }))} />
                </StatCard>
              );
            })()}

            {(() => {
              const cpu = agentSeries((a) => a.cpu);
              const mem = agentSeries((a) => a.mem);
              const latest = (id: string) => {
                const l = lines.find((x) => x.id === id)!;
                return agentsNow.filter((a) => (l.slot === null ? !lines.some((x) => x.slot !== null && x.id === a.id) : a.id === l.id));
              };
              const legend = (pick: (a: StatsSample['agents'][number]) => number, fmt: (v: number) => string) =>
                lines.map((l) => {
                  const cur = latest(l.id);
                  return { id: l.id, color: lineColor(l), label: l.label, value: cur.length ? fmt(cur.reduce((n, a) => n + pick(a), 0)) : 'finished' };
                });
              return (
                <>
                  <StatCard
                    title="Agents · CPU"
                    value={agentsNow.length ? fmtPct(agentCpu) : '—'}
                    sub={lines.length ? '100% = one core fully busy' : 'No agents in this time range'}
                  >
                    {lines.length > 0 && (
                      <>
                        <Chart label="Agents CPU" {...chartProps} series={cpu} max={Math.max(100, niceCeil(peak(cpu)))} format={fmtPct} />
                        <Legend items={legend((a) => a.cpu, fmtPct)} />
                      </>
                    )}
                  </StatCard>
                  <StatCard
                    title="Agents · memory"
                    value={agentsNow.length ? fmtBytes(agentMem) : '—'}
                    sub={lines.length ? 'Each agent plus the builds and tests it runs' : 'No agents in this time range'}
                  >
                    {lines.length > 0 && (
                      <>
                        <Chart label="Agents memory" {...chartProps} series={mem} max={niceBytes(peak(mem))} format={(v) => fmtBytes(v)} />
                        <Legend items={legend((a) => a.mem, (v) => fmtBytes(v))} />
                      </>
                    )}
                  </StatCard>
                </>
              );
            })()}

            {now.swap && (
              <StatCard title="Swap" value={fmtBytes(now.swap.used)} sub="Memory moved to disk">
                <Chart label="Swap used" {...chartProps} area series={[series('swap', 'Swap', (s) => s.swap?.used ?? null)]} max={Math.max(now.swap.total, 1)} format={(v) => fmtBytes(v)} />
              </StatCard>
            )}

            {info && info.disks.length > 0 && (
              <StatCard title="Disks" value={`${info.disks.length}`} sub="Free space">
                <div className="disks">
                  {info.disks.map((d) => {
                    const used = d.total ? (100 * (d.total - d.free)) / d.total : 0;
                    return (
                      <div key={d.mount} className="disk" title={`${d.mount}: ${fmtBytes(d.free)} free of ${fmtBytes(d.total)}`}>
                        <div className="disk-row">
                          <span>{d.name}</span>
                          <span className="spacer" />
                          <strong>{fmtBytes(d.free, 0)} free</strong>
                          <span className="muted small">/ {fmtBytes(d.total, 0)}</span>
                        </div>
                        <div className="disk-bar" role="meter" aria-valuenow={Math.round(used)} aria-valuemin={0} aria-valuemax={100} aria-label={`${d.name} ${fmtPct(used)} full`}>
                          <i style={{ width: `${used}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              </StatCard>
            )}

            {info && (
              <StatCard title="Computer" value={fmtUptime(info.uptime)} sub="Time since it was started">
                <ul className="facts">
                  <li>{info.chip} · {info.cores} cores · {fmtBytes(now.mem.total, 0)} memory</li>
                  {powerText(info) && <li>{powerText(info)}</li>}
                  {throttleText(info) && <li className={info.throttle?.slowed ? 'warn-text' : undefined}>{throttleText(info)}</li>}
                </ul>
              </StatCard>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function FragmentRow(props: { label: string; children: ReactNode }) {
  return (
    <>
      <dt>{props.label}</dt>
      <dd>{props.children}</dd>
    </>
  );
}
