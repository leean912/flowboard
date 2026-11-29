import { useEffect, useRef, useState } from 'react';
import type { Card, LogEvent, StageDef, StageId, StageOverride } from '../../shared/types.ts';
import { isActiveStatus, STAGE_IDS } from '../../shared/types.ts';
import { api, onResync, subscribe } from './api.ts';
import { EffortSelect, ModelSelect, SkillPicker } from './fields.tsx';
import { TicketView } from './TicketView.tsx';
import { QuestionPanel } from './Question.tsx';
import { accessLabel, COST_HINT, duration, modelLabel, PrChip, StatusPill, timeAgo, Toggle, totalCost, VerdictChip, YoloBadge, yoloOn } from './ui.tsx';

function YoloControl({ card, yoloDefault, notify }: { card: Card; yoloDefault: boolean; notify: (m: string) => void }) {
  const on = yoloOn(card, yoloDefault);
  const p = card.pipeline;
  const set = (value: boolean | null) => api.setYolo(card.key, value).catch((err: Error) => notify(err.message));
  return (
    <div className="yolo-row">
      <Toggle
        checked={on}
        label="⚡ YOLO for this ticket"
        title="Advance through Plan, Build, Review and Testing automatically, stopping at checkpoints"
        onChange={(v) => set(v === yoloDefault ? null : v)}
      />
      <span className="muted small">{card.yolo === undefined ? `(default: ${yoloDefault ? 'on' : 'off'})` : '(set for this card)'}</span>
      {card.yolo !== undefined && (
        <button className="btn ghost sm" onClick={() => set(null)}>
          Use default
        </button>
      )}
      {on && p && p.state !== 'idle' && (
        <div className={`yolo-status yolo-status-${p.state}`}>
          <YoloBadge card={card} yoloDefault={yoloDefault} />
          <span>{p.reason ?? (p.state === 'running' ? 'Advancing automatically…' : '')}</span>
          <span className="muted small">
            {p.fixRounds > 0 && `fix rounds: ${p.fixRounds} · `}
            {p.spentUsd > 0 && `~$${p.spentUsd.toFixed(2)} est.`}
          </span>
        </div>
      )}
    </div>
  );
}

/** Pushes new local commits (or an amended / rebased branch) to the card's open PR, after showing what will happen. */
function PushButton({ card, disabled, notify }: { card: Card; disabled: boolean; notify: (m: string) => void }) {
  const [busy, setBusy] = useState<'checking' | 'pushing' | null>(null);
  const push = async () => {
    setBusy('checking');
    try {
      const p = await api.previewPush(card.key);
      if (!p.uncommitted.length && !p.ahead.length && !p.replaced.length) {
        notify('Nothing new to push: the PR already has the latest commit.');
        return;
      }
      const list = (items: string[], max = 8) =>
        items.slice(0, max).map((i) => `  • ${i}`).join('\n') + (items.length > max ? `\n  … and ${items.length - max} more` : '');
      const n = (k: number, what: string) => `${k} ${what}${k === 1 ? '' : 's'}`;
      const parts: string[] = [];
      if (p.uncommitted.length) {
        parts.push(`First commits ${n(p.uncommitted.length, 'uncommitted file')}, with a message Claude writes from the changes:\n${list(p.uncommitted)}`);
      }
      if (p.ahead.length) parts.push(`Adds ${n(p.ahead.length, 'commit')}:\n${list(p.ahead)}`);
      if (p.replaced.length) {
        parts.push(
          `⚠️ Replaces ${n(p.replaced.length, 'commit')} on GitHub that your local branch no longer has, as after an amend or rebase. ` +
            `This is a force-push:\n${list(p.replaced)}`,
        );
      }
      if (!confirm(`Push ${p.branch} to its PR?\n\n${parts.join('\n\n')}`)) return;
      setBusy('pushing');
      const { result } = await api.push(card.key, p.remote);
      notify(result);
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setBusy(null);
    }
  };
  return (
    <button
      className="btn sm"
      disabled={disabled || !!busy}
      title="Push new commits on this ticket's branch (including an amended commit) to its PR"
      onClick={push}
    >
      {busy === 'checking' ? 'Checking…' : busy === 'pushing' ? 'Pushing…' : '⬆ Push to PR'}
    </button>
  );
}

export function CardDrawer(props: {
  card: Card;
  stages: StageDef[];
  yoloDefault: boolean;
  onClose: () => void;
  notify: (m: string) => void;
}) {
  const { card, notify } = props;
  const initial: StageId = (STAGE_IDS as readonly string[]).includes(card.column) ? (card.column as StageId) : 'brainstorm';
  const [stage, setStage] = useState<StageId>(initial);
  // Tickets not yet in a stage open on their Jira details.
  const [showTicket, setShowTicket] = useState(card.column === 'todo' || card.column === 'done');
  const def = props.stages.find((s) => s.id === stage)!;
  const run = card.runs[stage];
  const anyRunning = Object.values(card.runs).some((r) => isActiveStatus(r?.status));

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && props.onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [props]);

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      notify((err as Error).message);
    }
  };

  return (
    <div className="drawer-backdrop" onClick={props.onClose}>
      <aside className="drawer" onClick={(e) => e.stopPropagation()} aria-label={`${card.key} details`}>
        <header className="drawer-head">
          <div className="drawer-title">
            <a className="key" href={card.ticket.url} target="_blank" rel="noreferrer">{card.key} ↗</a>
            <span className="muted small">{card.ticket.issueType} · {card.ticket.status}</span>
            <button className="btn ghost sm close" onClick={props.onClose} aria-label="Close">✕</button>
          </div>
          <h2>{card.ticket.summary}</h2>
          <div className="meta-row">
            {card.branch && <span className="chip mono" title={card.worktreePath}>⎇ {card.branch}</span>}
            {totalCost(card) > 0 && <span className="chip mono" title={COST_HINT}>~${totalCost(card).toFixed(2)} est. total</span>}
            {card.prUrl && <PrChip card={card} />}
            {card.prUrl && card.prState !== 'MERGED' && card.prState !== 'CLOSED' && card.worktreePath && (
              <PushButton card={card} disabled={anyRunning} notify={notify} />
            )}
            {card.cleanedUpAt && <span className="chip" title={new Date(card.cleanedUpAt).toLocaleString()}>🧹 Cleaned up</span>}
          </div>
          {card.prState === 'MERGED' && !card.cleanedUpAt && (
            <div className="banner info inline">
              <span>
                PR merged.{' '}
                {card.cleanupNote ? `Cleanup skipped: ${card.cleanupNote}` : 'The worktree and local branch can be removed.'}
              </span>
              <button
                className="btn sm"
                onClick={async () => {
                  try {
                    const { result } = await api.cleanup(card.key);
                    notify(`Cleaned up: ${result}`);
                  } catch (err) {
                    notify((err as Error).message);
                  }
                }}
              >
                🧹 Clean up
              </button>
            </div>
          )}
          <YoloControl card={card} yoloDefault={props.yoloDefault} notify={notify} />
        </header>

        <nav className="stage-tabs">
          <button className={showTicket ? 'active' : ''} onClick={() => setShowTicket(true)}>
            Ticket
          </button>
          <span className="tab-sep" aria-hidden />
          {STAGE_IDS.map((s) => {
            const r = card.runs[s];
            return (
              <button
                key={s}
                className={!showTicket && s === stage ? 'active' : ''}
                onClick={() => {
                  setShowTicket(false);
                  setStage(s);
                }}
              >
                {props.stages.find((d) => d.id === s)?.title ?? s}
                {r && <span className={`dot dot-${r.status}`} />}
              </button>
            );
          })}
        </nav>

        <div className="drawer-body">
          {showTicket ? (
            <TicketView cardKey={card.key} notify={notify} />
          ) : (
          <>
          {/* Keys must differ from StageOutput's: siblings with the same key get duplicated when switching tabs. */}
          <StageConfig key={`config-${card.key}-${stage}`} card={card} def={def} notify={notify} />

          <div className="actions">
            {isActiveStatus(run?.status) ? (
              <>
                {run?.status === 'paused' ? (
                  <button className="btn primary" onClick={() => act(() => api.resume(card.key))}>Resume</button>
                ) : (
                  <button className="btn" onClick={() => act(() => api.pause(card.key))}>Pause</button>
                )}
                <button className="btn danger" onClick={() => act(() => api.stop(card.key))}>Stop</button>
              </>
            ) : (
              <button className="btn primary" disabled={anyRunning} onClick={() => act(() => api.run(card.key, stage))}>
                {run ? `Re-run ${def.title}` : `Run ${def.title}`}
              </button>
            )}
            {run?.status === 'done' && !card.prUrl &&
              (stage === 'review' ? card.runs.review?.hasOutput : stage === 'testing' && run.verdict?.code === 'PASSED') && (
              <button
                className="btn"
                onClick={() =>
                  act(async () => {
                    const from = card.runs.review?.hasOutput
                      ? 'The Review output is the PR description.'
                      : 'There is no Review, so Claude first writes the PR description from the ticket and the diff, which takes a moment.';
                    if (!confirm(`Push ${card.branch} to origin and open a draft PR on GitHub?\n\n${from} Uncommitted changes in the worktree are committed first.`)) return;
                    const { url } = await api.openPr(card.key);
                    notify(`Draft PR opened: ${url}`);
                  })
                }
              >
                Push & open draft PR
              </button>
            )}
            {run && (
              <span className="muted small run-meta">
                <StatusPill status={run.status} asking={!!run.question} /> {modelLabel(run.model)} · {run.effort}
                {' · '}
                {duration(run.startedAt, run.endedAt)}
                {run.costUsd !== undefined && ` · ~$${run.costUsd.toFixed(2)} est.`}
                {run.turns !== undefined && ` · ${run.turns} turns`}
                {run.status === 'done' && <VerdictChip verdict={run.verdict} />}
              </span>
            )}
          </div>
          {run?.error && !isActiveStatus(run.status) && <div className="banner error inline">{run.error}</div>}
          {run?.status === 'done' && run.verdict?.code === 'FAILED' && (
            <div className="banner error inline">
              <strong>Tests failed.</strong> {run.verdict.detail ?? 'See the test report below.'}
            </div>
          )}
          {run?.status === 'done' && run.verdict?.detail && !['READY', 'APPROVED', 'PASSED', 'FAILED'].includes(run.verdict.code) && (
            <div className="banner info inline">
              <strong>{run.verdict.code === 'NEEDS_INPUT' ? 'The agent needs your input:' : 'Agent status:'}</strong>{' '}
              {run.verdict.detail}
              {run.verdict.code === 'NEEDS_INPUT' && ' Answer below with a follow-up.'}
            </div>
          )}
          {!run && (stage === 'review' || stage === 'testing') && !card.worktreePath && (
            <p className="muted small">{def.title} runs on the branch that Build creates, so run Build first.</p>
          )}

          {run?.question && <QuestionPanel cardKey={card.key} question={run.question} notify={notify} />}
          {run && <StageOutput key={`output-${card.key}-${stage}`} card={card} stage={stage} notify={notify} />}
          </>
          )}
        </div>

        <footer className="drawer-foot">
          <span className="muted small">Updated {timeAgo(card.updatedAt)}</span>
          <button
            className="btn ghost danger-text sm"
            disabled={anyRunning}
            onClick={() =>
              act(async () => {
                if (!confirm(`Reset ${card.key}? This deletes stage outputs and logs and removes the worktree. The git branch is kept.`)) return;
                await api.reset(card.key);
              })
            }
          >
            Reset card
          </button>
        </footer>
      </aside>
    </div>
  );
}

function StageConfig({ card, def, notify }: { card: Card; def: StageDef; notify: (m: string) => void }) {
  const [ov, setOv] = useState<StageOverride>(card.overrides[def.id] ?? {});
  const [open, setOpen] = useState(!card.runs[def.id]);
  const saveTimer = useRef<number>(undefined);

  const update = (patch: Partial<StageOverride>) => {
    const next = { ...ov, ...patch };
    setOv(next);
    window.clearTimeout(saveTimer.current);
    saveTimer.current = window.setTimeout(() => {
      api.setOverride(card.key, def.id, next).catch((err: Error) => notify(err.message));
    }, 400);
  };

  const model = ov.model || def.model;
  const effort = ov.effort || def.effort;
  const selected = ov.skills ?? def.skills;

  return (
    <section className="config">
      <button className="config-toggle" onClick={() => setOpen(!open)} aria-expanded={open}>
        <span>{open ? '▾' : '▸'} Stage settings for this card</span>
        <span className="muted small">
          {modelLabel(model)} · {effort}
          {selected.length > 0 && ` · ${selected.length} skill${selected.length > 1 ? 's' : ''}`}
          {` · ${accessLabel(def)}`}
        </span>
      </button>
      {open && (
        <div className="config-grid">
          <label>
            Model
            <ModelSelect value={model} defaultValue={def.model} onChange={(m) => update({ model: m })} />
          </label>
          <label>
            Effort
            <EffortSelect value={effort} defaultValue={def.effort} onChange={(e) => update({ effort: e })} />
          </label>
          <div className="full">
            <span className="label">Skills</span>
            <SkillPicker selected={selected} onChange={(skills) => update({ skills })} />
          </div>
          <label className="full">
            Extra instructions for this card
            <textarea
              rows={3}
              value={ov.extraInstructions ?? ''}
              placeholder={`Added to the ${def.title} prompt, e.g. "Keep the public API unchanged."`}
              onChange={(e) => update({ extraInstructions: e.target.value || undefined })}
            />
          </label>
          <p className="muted small full">
            “Default” is this stage’s setting for all cards. Change those defaults from the board’s column headers or the Stages tab.
          </p>
        </div>
      )}
    </section>
  );
}

function StageOutput({ card, stage, notify }: { card: Card; stage: StageId; notify: (m: string) => void }) {
  const run = card.runs[stage]!;
  const [tab, setTab] = useState<'output' | 'log'>(isActiveStatus(run.status) || !run.hasOutput ? 'log' : 'output');
  const [output, setOutput] = useState<string | null>(null);
  const [log, setLog] = useState<LogEvent[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [followUp, setFollowUp] = useState('');
  const logEnd = useRef<HTMLDivElement>(null);
  const [resyncs, setResyncs] = useState(0);

  // Activity lines sent while the live connection was down are lost: reload once it's back.
  useEffect(() => onResync(() => setResyncs((n) => n + 1)), []);

  // Load on open, whenever the run finishes or restarts, and after a reconnect.
  useEffect(() => {
    let live = true;
    api.stage(card.key, stage).then((d) => {
      if (!live) return;
      setOutput(d.output);
      setLog(d.log);
    }).catch((err: Error) => notify(err.message));
    return () => {
      live = false;
    };
  }, [card.key, stage, run.status, run.startedAt, resyncs, notify]);

  useEffect(() => {
    // A follow-up that was only answered keeps the Activity tab open, where the answer is.
    if (run.status === 'done') setTab(run.replyOnly ? 'log' : 'output');
    if (isActiveStatus(run.status)) setTab('log');
  }, [card.key, stage, run.status, run.startedAt, run.replyOnly]);

  useEffect(
    () =>
      subscribe((e) => {
        if (e.type === 'log' && e.key === card.key && e.stage === stage) setLog((l) => [...l, e.event]);
      }),
    [card.key, stage],
  );

  useEffect(() => {
    if (tab === 'log') logEnd.current?.scrollIntoView({ block: 'nearest' });
  }, [log, tab]);

  const active = isActiveStatus(run.status);
  const canFollowUp = !!run.sessionId && !active;

  return (
    <section className="output">
      <div className="subtabs">
        <button className={tab === 'output' ? 'active' : ''} onClick={() => setTab('output')}>
          {stage === 'review' ? 'PR description' : stage === 'build' ? 'Build report' : stage === 'testing' ? 'Test report' : 'Output'}
        </button>
        <button className={tab === 'log' ? 'active' : ''} onClick={() => setTab('log')}>
          Activity {active && <span className="pulse" />}
        </button>
        <span className="spacer" />
        {tab === 'output' && output !== null && editing === null && !active && (
          <button className="btn ghost sm" onClick={() => setEditing(output)}>Edit</button>
        )}
      </div>

      {tab === 'output' &&
        (editing !== null ? (
          <div className="editor">
            <textarea value={editing} onChange={(e) => setEditing(e.target.value)} rows={18} />
            <div className="row">
              <button
                className="btn primary sm"
                onClick={async () => {
                  try {
                    await api.saveOutput(card.key, stage, editing);
                    setOutput(editing);
                    setEditing(null);
                  } catch (err) {
                    notify((err as Error).message);
                  }
                }}
              >
                Save
              </button>
              <button className="btn ghost sm" onClick={() => setEditing(null)}>Cancel</button>
              <span className="muted small">The next stage reads this version.</span>
            </div>
          </div>
        ) : output ? (
          <pre className="doc">{output}</pre>
        ) : (
          <p className="muted small pad">{active ? 'The output appears here when the stage finishes.' : 'No output.'}</p>
        ))}

      {tab === 'log' && (
        <div className="log">
          {log.map((ev, i) => (
            <div key={i} className={`log-line k-${ev.kind} ${ev.isError ? 'is-error' : ''}`}>
              <span className="log-time">{new Date(ev.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
              <span className="log-text">{ev.text}</span>
            </div>
          ))}
          {log.length === 0 && <p className="muted small pad">Waiting for the agent…</p>}
          <div ref={logEnd} />
        </div>
      )}

      {(canFollowUp || active) && (
        <form
          className="followup"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!followUp.trim()) return;
            try {
              await (active ? api.steer(card.key, followUp) : api.message(card.key, stage, followUp));
              setFollowUp('');
              setTab('log');
            } catch (err) {
              notify((err as Error).message);
            }
          }}
        >
          <textarea
            rows={2}
            value={followUp}
            onChange={(e) => setFollowUp(e.target.value)}
            placeholder={active ? 'Message the agent while it works, e.g. “Skip the docs, focus on the API”' : 'Ask for changes or ask a question, e.g. “Drop approach 2 and go deeper on caching”'}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) (e.currentTarget.form as HTMLFormElement).requestSubmit();
            }}
          />
          <button className="btn" type="submit" disabled={!followUp.trim()}>Send</button>
        </form>
      )}
    </section>
  );
}
