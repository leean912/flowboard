import { useEffect, useRef, useState } from 'react';
import { api } from './api.ts';
import { EffortSelect, ModelSelect, SkillPicker } from './fields.tsx';
import type { Card, Column, StageDef, StageId } from '../../shared/types.ts';
import { COLUMNS, isActiveStatus, STAGE_IDS } from '../../shared/types.ts';
import { accessLabel, COST_HINT, modelLabel, PrChip, StatusPill, totalCost, VerdictChip, YoloBadge, yoloOn } from './ui.tsx';

const TITLES: Record<Column, string> = {
  todo: 'To Do', brainstorm: 'Brainstorm', plan: 'Plan', build: 'Build', review: 'Review', testing: 'Testing', done: 'Done',
};

function isStage(c: Column): c is StageId {
  return (STAGE_IDS as readonly string[]).includes(c);
}

function canDrop(card: Card, to: Column): boolean {
  const run = isStage(card.column) ? card.runs[card.column] : undefined;
  if (isActiveStatus(run?.status)) return false;
  if (to === card.column) return false;
  if ((to === 'review' || to === 'testing') && !card.worktreePath) return false;
  return true;
}

export function Board(props: {
  cards: Card[];
  stages: StageDef[];
  yoloDefault: boolean;
  loading: boolean;
  onMove: (key: string, to: Column) => void;
  onOpen: (key: string) => void;
  notify: (m: string) => void;
  onOpenStageSettings: () => void;
}) {
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [over, setOver] = useState<Column | null>(null);
  const dragging = props.cards.find((c) => c.key === dragKey);

  const byColumn = (col: Column) =>
    props.cards
      .filter((c) => c.column === col)
      .sort((a, b) => (col === 'todo' ? b.ticket.updated.localeCompare(a.ticket.updated) : b.updatedAt.localeCompare(a.updatedAt)));

  return (
    <main className="board">
      {COLUMNS.map((col) => {
        const stage = isStage(col) ? props.stages.find((s) => s.id === col) : undefined;
        const items = byColumn(col);
        const allowed = dragging ? canDrop(dragging, col) : false;
        return (
          <section
            key={col}
            className={`column ${over === col && allowed ? 'over' : ''} ${dragging && !allowed && col !== dragging.column ? 'blocked' : ''}`}
            onDragOver={(e) => {
              if (dragging && canDrop(dragging, col)) {
                e.preventDefault();
                setOver(col);
              }
            }}
            onDragLeave={() => setOver((o) => (o === col ? null : o))}
            onDrop={(e) => {
              e.preventDefault();
              setOver(null);
              if (dragging && canDrop(dragging, col)) props.onMove(dragging.key, col);
              setDragKey(null);
            }}
          >
            <header className="column-head">
              <div>
                <h2>{TITLES[col]}</h2>
                {stage && <StageModelControl stage={stage} notify={props.notify} onMore={props.onOpenStageSettings} />}
              </div>
              <span className="count">{items.length}</span>
            </header>
            <div className="column-body">
              {items.map((card) => (
                <CardTile
                  key={card.key}
                  card={card}
                  yoloDefault={props.yoloDefault}
                  onOpen={() => props.onOpen(card.key)}
                  onDragStart={() => setDragKey(card.key)}
                  onDragEnd={() => {
                    setDragKey(null);
                    setOver(null);
                  }}
                />
              ))}
              {items.length === 0 && (
                <div className="empty">
                  {col === 'todo' ? (props.loading ? 'Loading tickets…' : 'No open tickets') : stage ? 'Drop a ticket here to start' : ''}
                </div>
              )}
            </div>
          </section>
        );
      })}
    </main>
  );
}

function CardTile(props: { card: Card; yoloDefault: boolean; onOpen: () => void; onDragStart: () => void; onDragEnd: () => void }) {
  const { card } = props;
  const run = isStage(card.column) ? card.runs[card.column] : undefined;
  const running = isActiveStatus(run?.status);
  const cost = totalCost(card);
  const next = isStage(card.column) ? COLUMNS[COLUMNS.indexOf(card.column) + 1] : undefined;

  return (
    <article
      className={`card ${running ? 'running' : ''} ${run?.question ? 'asking' : ''}`}
      draggable={!running}
      onDragStart={(e) => {
        e.dataTransfer.setData('text/plain', card.key);
        e.dataTransfer.effectAllowed = 'move';
        props.onDragStart();
      }}
      onDragEnd={props.onDragEnd}
      onClick={props.onOpen}
      tabIndex={0}
      onKeyDown={(e) => e.key === 'Enter' && props.onOpen()}
    >
      <div className="card-top">
        <span className="key">{card.key}</span>
        <span className="muted small">{card.ticket.issueType}</span>
        {card.ticket.priority && <span className={`prio prio-${card.ticket.priority.toLowerCase()}`}>{card.ticket.priority}</span>}
        <YoloBadge card={card} yoloDefault={props.yoloDefault} />
      </div>
      <p className="summary">{card.ticket.summary}</p>
      {(run || cost > 0 || card.prUrl) && (
        <div className="card-foot">
          {run && <StatusPill status={run.status} asking={!!run.question} />}
          {run && <span className="chip">{modelLabel(run.model)}</span>}
          {run?.status === 'done' && <VerdictChip verdict={run.verdict} />}
          <span className="spacer" />
          {cost > 0 && <span className="muted small mono" title={COST_HINT}>~${cost.toFixed(2)}</span>}
          {card.prUrl && <PrChip card={card} />}
        </div>
      )}
      {card.pipeline && ['stopped', 'queued'].includes(card.pipeline.state) && yoloOn(card, props.yoloDefault) ? (
        <div className={`hint ${card.pipeline.state === 'stopped' ? 'warn' : ''}`} title={card.pipeline.reason}>{card.pipeline.reason}</div>
      ) : run?.status === 'done' && run.verdict?.code === 'FAILED' ? (
        <div className="hint warn" title={run.verdict.detail}>Tests failed{run.verdict.detail ? `: ${run.verdict.detail}` : ''}</div>
      ) : (
        run?.status === 'done' &&
        next &&
        next !== 'done' &&
        !(yoloOn(card, props.yoloDefault) && card.pipeline?.state === 'running') && <div className="hint">Ready: drag to {TITLES[next]} →</div>
      )}
    </article>
  );
}

/** Column-header control: change a stage's default model and effort for every card. */
function StageModelControl(props: { stage: StageDef; notify: (m: string) => void; onMore: () => void }) {
  const { stage } = props;
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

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

  const save = (edit: Parameters<typeof api.updateStage>[1]) =>
    api.updateStage(stage.id, edit).catch((err: Error) => props.notify(err.message));

  return (
    <div className="stage-ctl" ref={ref}>
      <button className="stage-ctl-btn" onClick={() => setOpen(!open)} aria-expanded={open} title="Change this stage's default model">
        {modelLabel(stage.model)} · {stage.effort}
        {stage.skills.length > 0 && ` · ${stage.skills.length} skill${stage.skills.length > 1 ? 's' : ''}`} ▾
      </button>
      {open && (
        <div className="popover" role="dialog" aria-label={`${stage.title} defaults`}>
          <strong className="small">{stage.title}: default for all cards</strong>
          <label>
            Model
            <ModelSelect value={stage.model} onChange={(m) => m && save({ model: m })} />
          </label>
          <label>
            Effort
            <EffortSelect value={stage.effort} onChange={(e) => e && save({ effort: e })} />
          </label>
          <div>
            <span className="label">Skills</span>
            <SkillPicker
              selected={stage.skills}
              onChange={(skills) => save({ skills })}
              emptyText="No skills. Add any this stage should use."
            />
          </div>
          <span className="muted small">{stage.tools === 'edit' ? `In the ticket worktree: ${accessLabel(stage)}` : 'Read-only'}</span>
          <button
            className="btn ghost sm"
            onClick={() => {
              setOpen(false);
              props.onMore();
            }}
          >
            Edit instructions →
          </button>
        </div>
      )}
    </div>
  );
}
