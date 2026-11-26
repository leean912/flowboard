// Top-bar usage: Claude plan limits (all your Claude usage) + Flowboard's own runs.
import { useEffect, useRef, useState } from 'react';
import type { PlanWindow, UsageSummary, UsageTotals } from '../../shared/types.ts';
import { api, subscribe } from './api.ts';
import { modelLabel, timeAgo } from './ui.tsx';

const WINDOW_LABEL: Record<string, string> = {
  five_hour: '5-hour',
  seven_day: 'Weekly',
  seven_day_opus: 'Weekly · Opus',
  seven_day_sonnet: 'Weekly · Sonnet',
};
const SHORT_LABEL: Record<string, string> = { five_hour: '5h', seven_day: '7d', seven_day_opus: '7d Opus', seven_day_sonnet: '7d Sonnet' };

function level(w: PlanWindow): 'ok' | 'warn' | 'crit' {
  if (w.status === 'rejected' || w.utilization >= 0.9) return 'crit';
  if (w.status === 'allowed_warning' || w.utilization >= 0.7) return 'warn';
  return 'ok';
}

function resetsIn(iso?: string): string {
  if (!iso) return '';
  const ms = new Date(iso).getTime() - Date.now();
  if (ms <= 0) return 'resetting now';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.round((ms % 3_600_000) / 60_000);
  const when = new Date(iso).toLocaleString([], h >= 20 ? { weekday: 'short', hour: 'numeric', minute: '2-digit' } : { hour: 'numeric', minute: '2-digit' });
  return `resets in ${h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : h > 0 ? `${h}h ${m}m` : `${m}m`} (${when})`;
}

const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const pct = (u: number) => `${Math.round(u * 100)}%`;

export function UsageBanner(props: { notify: (m: string) => void }) {
  const [u, setU] = useState<UsageSummary | null>(null);
  const [open, setOpen] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [, tick] = useState(0);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.usage().then(setU).catch(() => {});
    const t = window.setInterval(() => tick((n) => n + 1), 60_000); // keep "resets in" fresh
    const unsub = subscribe((e) => e.type === 'usage' && setU(e.usage));
    return () => {
      window.clearInterval(t);
      unsub();
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (!u) return null;

  const refresh = async () => {
    setRefreshing(true);
    try {
      setU(await api.refreshUsage());
    } catch (err) {
      props.notify((err as Error).message);
    } finally {
      setRefreshing(false);
    }
  };

  const plan = u.billing === 'plan';
  const main = u.windows.filter((w) => w.type === 'five_hour' || w.type === 'seven_day');

  return (
    <div className="usage" ref={ref}>
      <button className="usage-chip" onClick={() => setOpen(!open)} aria-expanded={open} title="Claude usage">
        {plan && main.length > 0 ? (
          main.map((w) => (
            <span key={w.type} className={`usage-mini lvl-${level(w)}`}>
              <span className="usage-mini-label">{SHORT_LABEL[w.type] ?? w.type}</span>
              <span className="meter" aria-hidden>
                <span style={{ width: `${Math.min(100, w.utilization * 100)}%` }} />
              </span>
              <span className="mono">{pct(w.utilization)}</span>
            </span>
          ))
        ) : plan ? (
          <span className="muted">Plan usage —</span>
        ) : (
          <span>API</span>
        )}
        <span className="usage-today mono">today ~${u.today.costUsd.toFixed(2)}</span>
      </button>

      {open && (
        <div className="popover usage-pop" role="dialog" aria-label="Claude usage">
          {plan ? (
            <>
              <div className="usage-pop-head">
                <strong>{u.subscriptionType ?? 'Claude plan'} limits</strong>
                <button className="btn ghost sm" onClick={refresh} disabled={refreshing} title="Makes one tiny Haiku request to read current limits">
                  {refreshing ? 'Checking…' : 'Refresh'}
                </button>
              </div>
              {u.windows.length === 0 && (
                <p className="muted small">No limit data yet. It appears after the next agent run, or click Refresh.</p>
              )}
              {u.windows.map((w) => (
                <div key={w.type} className={`usage-row lvl-${level(w)}`}>
                  <div className="row">
                    <span>{WINDOW_LABEL[w.type] ?? w.type}</span>
                    <span className="spacer" />
                    <strong className="mono">{pct(w.utilization)}</strong>
                  </div>
                  <span className="meter big" aria-label={`${pct(w.utilization)} used`}>
                    <span style={{ width: `${Math.min(100, w.utilization * 100)}%` }} />
                  </span>
                  <span className="muted small">
                    {w.status === 'rejected' ? 'Limit reached · ' : ''}
                    {resetsIn(w.resetsAt)}
                  </span>
                </div>
              ))}
              <p className="muted small">
                Covers everything on your Claude account (claude.ai, Claude Code and Flowboard).
                {u.windowsSeenAt && ` Updated ${timeAgo(u.windowsSeenAt)}.`}
              </p>
            </>
          ) : (
            <p className="small">Billed per use to your Anthropic API key. See exact charges at console.anthropic.com.</p>
          )}

          <div className="usage-pop-head">
            <strong>Flowboard</strong>
            <span className="muted small">estimated at API prices</span>
          </div>
          <Totals label="Today" t={u.today} />
          <Totals label="Last 7 days" t={u.last7Days} />
          {Object.keys(u.today.byModel).length > 0 && (
            <div className="usage-models">
              <span className="muted small">Today by model</span>
              {Object.entries(u.today.byModel)
                .sort((a, b) => b[1].costUsd - a[1].costUsd)
                .map(([m, v]) => (
                  <div key={m} className="row small">
                    <span>{modelLabel(m)}</span>
                    <span className="spacer" />
                    <span className="muted mono">{tokens(v.inputTokens)} in · {tokens(v.outputTokens)} out</span>
                    <span className="mono">~${v.costUsd.toFixed(2)}</span>
                  </div>
                ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function Totals({ label, t }: { label: string; t: UsageTotals }) {
  return (
    <div className="row small usage-totals">
      <span>{label}</span>
      <span className="spacer" />
      <span className="muted mono">
        {t.runs} run{t.runs === 1 ? '' : 's'} · {tokens(t.inputTokens + t.cacheReadTokens)} in · {tokens(t.outputTokens)} out
      </span>
      <strong className="mono">~${t.costUsd.toFixed(2)}</strong>
    </div>
  );
}
