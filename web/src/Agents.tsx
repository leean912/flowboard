// Bottom "Agents" bar: every running or paused agent, with a popup to message, pause, resume or stop it.
// Telegram chat replies are agents too and show here while they answer.
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Card, ChatRun, LogEvent, StageDef, StageId } from '../../shared/types.ts';
import { isActiveStatus, STAGE_IDS } from '../../shared/types.ts';
import { api, onResync, subscribe } from './api.ts';
import { duration, modelLabel, StatusPill, YoloBadge } from './ui.tsx';
import { QuestionPanel } from './Question.tsx';
import { SystemPanel } from './SystemStats.tsx';

const HEAD_HEIGHT = 38;
const DEFAULT_HEIGHT = 220;
const clampHeight = (h: number) => Math.max(HEAD_HEIGHT + 60, Math.min(h, window.innerHeight - 220));
// The System panel on the right: narrow shows numbers, wide shows graphs; the agents get the rest.
const STATS_DEFAULT = 260;
const STATS_MIN = 200;
const AGENTS_MIN = 320;
/** Room kept clear on the right for the Telegram chat button. */
const FAB_SPACE = 88;
const clampStats = (w: number, reserve: number) => Math.max(STATS_MIN + reserve, Math.min(w, window.innerWidth - AGENTS_MIN));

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

/** Telegram chat replies in progress or just finished, kept live from the server. */
function useChatRuns(): ChatRun[] {
  const [runs, setRuns] = useState<Record<string, ChatRun>>({});
  useEffect(() => {
    const load = () =>
      api.chatRuns().then((list) => setRuns(Object.fromEntries(list.map((r) => [r.id, r])))).catch(() => {});
    void load();
    const offResync = onResync(() => void load());
    const off = subscribe((e) => {
      if (e.type === 'chatRun') setRuns((m) => ({ ...m, [e.run.id]: e.run }));
      if (e.type === 'chatRunRemoved') {
        setRuns((m) => {
          const next = { ...m };
          delete next[e.id];
          return next;
        });
      }
    });
    return () => {
      off();
      offResync();
    };
  }, []);
  return useMemo(() => Object.values(runs), [runs]);
}

type DockItem =
  | { kind: 'stage'; id: string; startedAt: string; card: Card; stage: StageId }
  | { kind: 'chat'; id: string; startedAt: string; run: ChatRun };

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

function LogLines({ log, empty }: { log: LogEvent[]; empty: string }) {
  const end = useRef<HTMLDivElement>(null);
  useEffect(() => end.current?.scrollIntoView({ block: 'nearest' }), [log]);
  return (
    <div className="log modal-log">
      {log.map((ev, i) => (
        <div key={i} className={`log-line k-${ev.kind} ${ev.isError ? 'is-error' : ''}`}>
          <span className="log-time">
            {new Date(ev.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}
          </span>
          <span className="log-text">{ev.text}</span>
        </div>
      ))}
      {log.length === 0 && <p className="muted small pad">{empty}</p>}
      <div ref={end} />
    </div>
  );
}

/** Closes a popup on Escape. */
function useEscape(onClose: () => void) {
  const latest = useRef(onClose);
  latest.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && latest.current();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}

export function AgentsDock(props: {
  cards: Card[];
  stages: StageDef[];
  yoloDefault: boolean;
  /** The Telegram chat button sits over the bottom-right corner. */
  fabSpace?: boolean;
  onOpenCard: (key: string) => void;
  notify: (m: string) => void;
}) {
  const agents = useMemo(() => activeAgents(props.cards), [props.cards]);
  const chatRuns = useChatRuns();
  const items = useMemo<DockItem[]>(
    () =>
      [
        ...agents.map(({ card, stage }): DockItem => ({ kind: 'stage', id: `${card.key}:${stage}`, startedAt: card.runs[stage]!.startedAt, card, stage })),
        ...chatRuns.map((run): DockItem => ({ kind: 'chat', id: `chat:${run.id}`, startedAt: run.startedAt, run })),
      ].sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
    [agents, chatRuns],
  );
  const working = agents.length + chatRuns.filter((r) => r.status === 'running').length;
  const paused = agents.filter((a) => a.card.runs[a.stage]?.status === 'paused').length;
  const [lastLine, setLastLine] = useState<Record<string, LogEvent>>({});
  const [openId, setOpenId] = useState<string | null>(null);
  const [openChatId, setOpenChatId] = useState<string | null>(null);
  // A finished chat reply leaves the bar after a few seconds; keep its popup open with the last copy.
  const lastOpenChat = useRef<ChatRun | null>(null);
  const openChat = openChatId ? (chatRuns.find((r) => r.id === openChatId) ?? lastOpenChat.current) : null;
  lastOpenChat.current = openChat;
  const [collapsed, setCollapsed] = useState(() => readPref('flowboard.dockCollapsed') === '1');
  const [height, setHeight] = useState(() => clampHeight(Number(readPref('flowboard.dockHeight')) || DEFAULT_HEIGHT));
  const drag = useRef<{ startY: number; startH: number } | null>(null);
  const reserve = props.fabSpace ? FAB_SPACE : 0;
  const [statsWidth, setStatsWidth] = useState(() => clampStats(Number(readPref('flowboard.statsWidth')) || STATS_DEFAULT + reserve, reserve));
  const dragX = useRef<{ startX: number; startW: number } | null>(null);
  useTick(items.length > 0);

  useEffect(() => writePref('flowboard.dockHeight', String(Math.round(height))), [height]);
  useEffect(() => writePref('flowboard.dockCollapsed', collapsed ? '1' : '0'), [collapsed]);
  useEffect(() => writePref('flowboard.statsWidth', String(Math.round(statsWidth))), [statsWidth]);
  useEffect(() => setStatsWidth((w) => clampStats(w, reserve)), [reserve]);
  useEffect(() => {
    const onResize = () => {
      setHeight((h) => clampHeight(h));
      setStatsWidth((w) => clampStats(w, reserve));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [reserve]);

  const statsResizer = (
    <div
      className="stats-resizer"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the System panel"
      aria-valuenow={Math.round(statsWidth)}
      tabIndex={0}
      title="Drag to resize: narrow shows numbers, wide shows graphs · double-click to reset"
      onPointerDown={(e) => {
        e.preventDefault();
        (e.target as HTMLElement).setPointerCapture(e.pointerId);
        dragX.current = { startX: e.clientX, startW: statsWidth };
        document.body.classList.add('resizing-x');
      }}
      onPointerMove={(e) => {
        if (!dragX.current) return;
        setStatsWidth(clampStats(dragX.current.startW + (dragX.current.startX - e.clientX), reserve));
      }}
      onPointerUp={(e) => {
        dragX.current = null;
        (e.target as HTMLElement).releasePointerCapture(e.pointerId);
        document.body.classList.remove('resizing-x');
      }}
      onDoubleClick={() => setStatsWidth(clampStats(STATS_DEFAULT + reserve, reserve))}
      onKeyDown={(e) => {
        const step = e.shiftKey ? 80 : 24;
        if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
          e.preventDefault();
          setStatsWidth((w) => clampStats(w + (e.key === 'ArrowLeft' ? step : -step), reserve));
        }
      }}
    />
  );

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
        aria-label="Running agents and system stats"
        style={collapsed ? undefined : { height }}
      >
        <div className="dock-main">
          <button className="dock-head" onClick={() => setCollapsed(!collapsed)} aria-expanded={!collapsed}>
            <span className="dock-title">
              {working > paused && <span className="pulse" />}
              Agents
              <span className="count">{working}</span>
            </span>
            <span className="muted small">{working === 0 ? 'No agents running' : `${paused} paused`}</span>
            <span className="spacer" />
            <span className="muted small">{collapsed ? '▴ Show' : '▾ Hide'}</span>
          </button>
          {!collapsed && items.length === 0 && (
            <div className="dock-empty muted small">
              Drag a ticket into a stage to start an agent. It shows up here while it works, and so do replies to your Telegram messages.
            </div>
          )}
          {!collapsed && items.length > 0 && (
            <div className="dock-list">
              {items.map((item) => {
                if (item.kind === 'chat') {
                  const { run } = item;
                  const last = [...run.log].reverse().find((e) => e.kind !== 'tool_result' && e.kind !== 'user');
                  return (
                    <button key={item.id} className={`agent-tile chat ${run.status}`} onClick={() => setOpenChatId(run.id)}>
                      <div className="agent-top">
                        <span className="key">Telegram</span>
                        <span className="chip">Chat reply</span>
                        <StatusPill status={run.status} />
                        <span className="spacer" />
                        <span className="muted small mono">{duration(run.startedAt, run.endedAt)}</span>
                      </div>
                      <div className="agent-summary">“{run.prompt}”</div>
                      <div className="agent-last mono">{last ? summarize(last) : 'Thinking…'}</div>
                      <div className="muted small">{modelLabel(run.model)} · {run.effort}</div>
                    </button>
                  );
                }
                const { card, stage, id } = item;
                const run = card.runs[stage]!;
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
        </div>
        {statsResizer}
        <div className="dock-side" style={{ width: statsWidth }}>
          <SystemPanel collapsed={collapsed} onExpand={() => setCollapsed(false)} />
        </div>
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
      {openChat && <ChatAgentModal run={openChat} onClose={() => setOpenChatId(null)} notify={props.notify} />}
    </>
  );
}

function ChatAgentModal(props: { run: ChatRun; onClose: () => void; notify: (m: string) => void }) {
  const { run } = props;
  const active = run.status === 'running';
  const [busy, setBusy] = useState(false);
  useTick(active);
  useEscape(props.onClose);

  const stop = async () => {
    setBusy(true);
    try {
      await api.stopChatRun(run.id);
    } catch (err) {
      props.notify((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="modal-backdrop" onClick={props.onClose}>
      <div className="modal" role="dialog" aria-label="Telegram chat reply agent" onClick={(e) => e.stopPropagation()}>
        <header className="modal-head">
          <div className="row">
            <span className="key">Telegram</span>
            <span className="chip">Chat reply</span>
            <StatusPill status={run.status} />
            <span className="spacer" />
            <button className="btn ghost sm" onClick={props.onClose} aria-label="Close">✕</button>
          </div>
          <h2>“{run.prompt}”</h2>
          <span className="muted small">
            {modelLabel(run.model)} · {run.effort} · {duration(run.startedAt, run.endedAt)} · can use Flowboard’s actions only (no files or shell)
          </span>
        </header>

        <LogLines log={run.log} empty="Waiting for the agent…" />

        <footer className="modal-foot row">
          <span className="muted small">
            {active
              ? 'Answering your Telegram message. To continue the conversation, reply in Telegram.'
              : run.status === 'done'
                ? 'Finished. The reply is in your Telegram chat.'
                : `This agent has finished (${run.status === 'cancelled' ? 'stopped' : run.status}).`}
          </span>
          <span className="spacer" />
          {active ? (
            <button className="btn danger" disabled={busy} onClick={stop}>■ Stop</button>
          ) : (
            <button className="btn" onClick={props.onClose}>Close</button>
          )}
        </footer>
      </div>
    </div>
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
  const input = useRef<HTMLTextAreaElement>(null);
  useTick(active);
  useEscape(props.onClose);

  useEffect(() => {
    api.stage(card.key, stage).then((d) => setLog(d.log)).catch(() => {});
    return subscribe((e) => {
      if (e.type === 'log' && e.key === card.key && e.stage === stage) setLog((l) => [...l, e.event]);
    });
  }, [card.key, stage]);

  useEffect(() => input.current?.focus(), []);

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

        <LogLines log={log} empty="Waiting for the agent…" />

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
