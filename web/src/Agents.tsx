// Bottom "Agents" bar: every running or paused agent, with a popup to message, pause, resume or stop it.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Card, LogEvent, StageDef, StageId } from '../../shared/types.ts';
import { isActiveStatus, STAGE_IDS } from '../../shared/types.ts';
import { api, subscribe } from './api.ts';
import { duration, modelLabel, StatusPill, YoloBadge } from './ui.tsx';
import { QuestionPanel } from './Question.tsx';

const HEAD_HEIGHT = 38;
const DEFAULT_HEIGHT = 220;
const clampHeight = (h: number) => Math.max(HEAD_HEIGHT + 60, Math.min(h, window.innerHeight - 220));

// Panel size is a per-browser convenience; storage may be unavailable (private mode), so never rely on it.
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

interface AgentRef {
  card: Card;
  stage: StageId;
}

function activeAgents(cards: Card[]): AgentRef[] {
  const out: AgentRef[] = [];
  for (const card of cards) {
    for (const stage of STAGE_IDS) if (isActiveStatus(card.runs[stage]?.status)) out.push({ card, stage });
  }
  return out.sort((a, b) => a.card.runs[a.stage]!.startedAt.localeCompare(b.card.runs[b.stage]!.startedAt));
}

/** Re-renders every second so elapsed times tick. */
function useTick(enabled: boolean) {
  const [, setN] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const t = window.setInterval(() => setN((n) => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [enabled]);
}

function summarize(ev?: LogEvent): string {
  if (!ev) return 'Starting…';
  const first = ev.text.split('\n')[0];
  return ev.kind === 'tool_result' ? `↳ ${first}` : first;
}

export function AgentsDock(props: {
  cards: Card[];
  stages: StageDef[];
  yoloDefault: boolean;
  onOpenCard: (key: string) => void;
  notify: (m: string) => void;
}) {
  const agents = useMemo(() => activeAgents(props.cards), [props.cards]);
  const [lastLine, setLastLine] = useState<Record<string, LogEvent>>({});
  const [openId, setOpenId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(() => readPref('flowboard.dockCollapsed') === '1');
  const [height, setHeight] = useState(() => clampHeight(Number(readPref('flowboard.dockHeight')) || DEFAULT_HEIGHT));
  const drag = useRef<{ startY: number; startH: number } | null>(null);
  useTick(agents.length > 0);

  useEffect(() => writePref('flowboard.dockHeight', String(Math.round(height))), [height]);
  useEffect(() => writePref('flowboard.dockCollapsed', collapsed ? '1' : '0'), [collapsed]);
  useEffect(() => {
    const onResize = () => setHeight((h) => clampHeight(h));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const resizer = (
    <div
      className="dock-resizer"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize the agents panel"
      aria-valuenow={Math.round(height)}
      tabIndex={0}
      title="Drag to resize · double-click to reset"
      onPointerDown={(e) => {
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        drag.current = { startY: e.clientY, startH: collapsed ? HEAD_HEIGHT : height };
        document.body.classList.add('resizing');
      }}
      onPointerMove={(e) => {
        if (!drag.current) return;
        const next = drag.current.startH + (drag.current.startY - e.clientY);
        if (next < HEAD_HEIGHT + 40) {
          setCollapsed(true); // dragged almost to the bottom: collapse
        } else {
          setCollapsed(false);
          setHeight(clampHeight(next));
        }
      }}
      onPointerUp={(e) => {
        drag.current = null;
        (e.target as HTMLElement).releasePointerCapture(e.pointerId);
        document.body.classList.remove('resizing');
      }}
      onDoubleClick={() => {
        setCollapsed(false);
        setHeight(DEFAULT_HEIGHT);
      }}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 80 : 24;
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          setCollapsed(false);
          setHeight((h) => clampHeight(h + step));
        } else if (e.key === 'ArrowDown') {
          e.preventDefault();
          setHeight((h) => clampHeight(h - step));
        }
      }}
    />
  );

  // Latest activity line per agent: one fetch when it appears, then live events.
  const ids = agents.map((a) => `${a.card.key}:${a.stage}`).join(',');
  useEffect(() => {
    for (const a of agents) {
      const id = `${a.card.key}:${a.stage}`;
      if (lastLine[id]) continue;
      api.stage(a.card.key, a.stage).then((d) => {
        const last = [...d.log].reverse().find((e) => e.kind !== 'tool_result');
        if (last) setLastLine((m) => (m[id] ? m : { ...m, [id]: last }));
      }).catch(() => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids]);
  useEffect(
    () =>
      subscribe((e) => {
        if (e.type === 'log' && e.event.kind !== 'tool_result') setLastLine((m) => ({ ...m, [`${e.key}:${e.stage}`]: e.event }));
      }),
    [],
  );

  const open = openId ? agents.find((a) => `${a.card.key}:${a.stage}` === openId) : undefined;
  const openCard = openId ? props.cards.find((c) => c.key === openId.split(':')[0]) : undefined;
  const title = (s: StageId) => props.stages.find((d) => d.id === s)?.title ?? s;

  return (
    <>
      {resizer}
      <section
        className={`dock ${collapsed ? 'collapsed' : ''}`}
        aria-label="Running agents"
        style={collapsed ? undefined : { height }}
      >
        <button className="dock-head" onClick={() => setCollapsed(!collapsed)} aria-expanded={!collapsed}>
          <span className="dock-title">
            {agents.some((a) => a.card.runs[a.stage]?.status === 'running') && <span className="pulse" />}
            Agents
            <span className="count">{agents.length}</span>
          </span>
          <span className="muted small">
            {agents.length === 0 ? 'No agents running' : `${agents.filter((a) => a.card.runs[a.stage]?.status === 'paused').length} paused`}
          </span>
          <span className="spacer" />
          <span className="muted small">{collapsed ? '▴ Show' : '▾ Hide'}</span>
        </button>
        {!collapsed && agents.length === 0 && (
          <div className="dock-empty muted small">Drag a ticket into a stage to start an agent. It shows up here while it works.</div>
        )}
        {!collapsed && agents.length > 0 && (
          <div className="dock-list">
            {agents.map(({ card, stage }) => {
              const run = card.runs[stage]!;
              const id = `${card.key}:${stage}`;
              return (
                <button key={id} className={`agent-tile ${run.status} ${run.question ? 'asking' : ''}`} onClick={() => setOpenId(id)}>
                  <div className="agent-top">
                    <span className="key">{card.key}</span>
                    <span className="chip">{title(stage)}</span>
                    <YoloBadge card={card} yoloDefault={props.yoloDefault} />
                    <StatusPill status={run.status} asking={!!run.question} />
                    <span className="spacer" />
                    <span className="muted small mono">{duration(run.startedAt)}</span>
                  </div>
                  <div className="agent-summary">{card.ticket.summary}</div>
                  <div className="agent-last mono">
                    {run.question ? `❓ ${run.question.items.map((i) => i.question).join(' / ')}` : summarize(lastLine[id])}
                  </div>
                  <div className="muted small">{modelLabel(run.model)} · {run.effort}</div>
                </button>
              );
            })}
          </div>
        )}
      </section>

      {openId && openCard && (
        <AgentModal
          card={openCard}
          stage={(open?.stage ?? openId.split(':')[1]) as StageId}
          stageTitle={title((open?.stage ?? openId.split(':')[1]) as StageId)}
          onClose={() => setOpenId(null)}
          onOpenCard={() => {
            setOpenId(null);
            props.onOpenCard(openCard.key);
          }}
          notify={props.notify}
        />
      )}
    </>
  );
}

function AgentModal(props: {
  card: Card;
  stage: StageId;
  stageTitle: string;
  onClose: () => void;
  onOpenCard: () => void;
  notify: (m: string) => void;
}) {
  const { card, stage } = props;
  const run = card.runs[stage];
  const active = isActiveStatus(run?.status);
  const [log, setLog] = useState<LogEvent[]>([]);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const logEnd = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useTick(active);

  useEffect(() => {
    api.stage(card.key, stage).then((d) => setLog(d.log)).catch(() => {});
    return subscribe((e) => {
      if (e.type === 'log' && e.key === card.key && e.stage === stage) setLog((l) => [...l, e.event]);
    });
  }, [card.key, stage]);

  useEffect(() => logEnd.current?.scrollIntoView({ block: 'nearest' }), [log]);
  useEffect(() => input.current?.focus(), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props]);

  const act = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } catch (err) {
      props.notify((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const send = () =>
    text.trim() &&
    act(async () => {
      await api.steer(card.key, text.trim());
      setText('');
    });

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal" role="dialog" aria-label={`${card.key} ${props.stageTitle} agent`} onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <div className="row">
            <span className="key">{card.key}</span>
            <span className="chip">{props.stageTitle}</span>
            {run && <StatusPill status={run.status} asking={!!run.question} />}
            <span className="spacer" />
            <button className="btn ghost sm" onClick={props.onClose} aria-label="Close">✕</button>
          </div>
          <h2>{card.ticket.summary}</h2>
          {run && (
            <span className="muted small">
              {modelLabel(run.model)} · {run.effort} · {duration(run.startedAt, run.endedAt)}
              {run.skills.length > 0 && ` · skills: ${run.skills.join(', ')}`}
            </span>
          )}
        </header>

        <div className="log modal-log">
          {log.map((ev, i) => (
            <div key={i} className={`log-line k-${ev.kind} ${ev.isError ? 'is-error' : ''}`}>
              <span className="log-time">
                {new Date(ev.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
              </span>
              <span className="log-text">{ev.text}</span>
            </div>
          ))}
          {log.length === 0 && <p className="muted small pad">Waiting for the agent…</p>}
          <div ref={logEnd} />
        </div>

        {run?.question && (
          <div className="modal-question">
            <QuestionPanel cardKey={card.key} question={run.question} notify={props.notify} />
          </div>
        )}
        {active ? (
          <footer className="modal-foot">
            <div className="steer">
              <textarea
                ref={input}
                rows={2}
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={
                  run?.status === 'paused'
                    ? 'Tell the agent what to do next. Sending resumes it.'
                    : 'Interrupt with a message, e.g. “Stop refactoring, only fix the bug”'
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    void send();
                  }
                }}
              />
              <button className="btn primary" disabled={!text.trim() || busy} onClick={send}>Send</button>
            </div>
            <div className="row">
              <span className="muted small">
                {run?.status === 'paused' ? 'Paused: the session stays open with all its context.' : 'The agent reads your message after its current step. ⌘↵ to send.'}
              </span>
              <span className="spacer" />
              {run?.status === 'paused' ? (
                <button className="btn" disabled={busy} onClick={() => act(() => api.resume(card.key))}>▶ Resume</button>
              ) : (
                <button className="btn" disabled={busy} onClick={() => act(() => api.pause(card.key))}>❚❚ Pause</button>
              )}
              <button
                className="btn danger"
                disabled={busy}
                onClick={() => confirm(`Stop the ${props.stageTitle} agent for ${card.key}? Work so far is kept; the stage is marked stopped.`) && act(() => api.stop(card.key))}
              >
                ■ Stop
              </button>
            </div>
          </footer>
        ) : (
          <footer className="modal-foot row">
            <span className="muted small">This agent has finished{run?.status ? ` (${run.status === 'cancelled' ? 'stopped' : run.status})` : ''}.</span>
            <span className="spacer" />
            <button className="btn" onClick={props.onClose}>Close</button>
          </footer>
        )}
        <button className="btn ghost sm open-card" onClick={props.onOpenCard}>Open card →</button>
      </div>
    </div>
  );
}
