import type { Card, PipelineState, RunStatus, StageDef, Verdict } from '../../shared/types.ts';
import { MODEL_OPTIONS } from '../../shared/types.ts';

export function modelLabel(id: string): string {
  return MODEL_OPTIONS.find((m) => m.id === id)?.label ?? id.replace(/^claude-/, '');
}

export const COST_HINT =
  'Estimated at API prices. With an API key this is roughly what you pay; on a Claude plan you are not charged, it counts toward your usage limits instead.';

export function totalCost(card: Card): number {
  return Object.values(card.runs).reduce((sum, r) => sum + (r?.costUsd ?? 0), 0);
}

const STATUS_TEXT: Record<RunStatus, string> = {
  idle: 'Idle', running: 'Running', paused: 'Paused', done: 'Done', failed: 'Failed', cancelled: 'Stopped',
};

export function StatusPill({ status, asking }: { status: RunStatus; asking?: boolean }) {
  if (asking) return <span className="pill pill-asking">❓ Waiting for you</span>;
  return (
    <span className={`pill pill-${status}`}>
      {status === 'running' && <span className="pulse" aria-hidden />}
      {STATUS_TEXT[status]}
    </span>
  );
}

export function timeAgo(iso: string): string {
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

export function duration(from: string, to?: string): string {
  const s = Math.round(((to ? new Date(to).getTime() : Date.now()) - new Date(from).getTime()) / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}


export const yoloOn = (card: Card, yoloDefault: boolean) => card.yolo ?? yoloDefault;

/** What a stage's agent may do, in a few words. Testing runs the app and test tools but can't commit. */
export const accessLabel = (stage: Pick<StageDef, 'id' | 'tools'>) =>
  stage.id === 'testing' ? "tests the app, can't commit" : stage.tools === 'edit' ? 'can edit code' : 'read-only';

const PIPELINE_TEXT: Record<PipelineState['state'], string> = {
  idle: 'YOLO', queued: 'Queued', running: 'Auto', stopped: 'Stopped', finished: 'Ready for PR',
};

/** ⚡ badge for YOLO cards, showing what the pipeline is doing. */
export function YoloBadge({ card, yoloDefault }: { card: Card; yoloDefault: boolean }) {
  if (!yoloOn(card, yoloDefault)) return null;
  const state = card.pipeline?.state ?? 'idle';
  return (
    <span className={`yolo-badge yolo-${state}`} title={card.pipeline?.reason ?? 'YOLO: stages advance automatically'}>
      ⚡ {PIPELINE_TEXT[state]}
    </span>
  );
}

const VERDICT_TEXT: Record<Verdict['code'], string> = {
  READY: 'Ready', NEEDS_INPUT: 'Needs input', TESTS_FAILING: 'Tests failing', APPROVED: 'Approved', CHANGES_REQUESTED: 'Changes requested',
  PASSED: '✓ Tests passed', FAILED: '✕ Tests failed',
};

export function VerdictChip({ verdict }: { verdict?: Verdict }) {
  if (!verdict) return null;
  const tone = ['READY', 'APPROVED', 'PASSED'].includes(verdict.code) ? 'ok' : verdict.code === 'FAILED' ? 'fail' : 'warn';
  return (
    <span className={`verdict verdict-${tone}`} title={verdict.detail}>
      {VERDICT_TEXT[verdict.code]}
    </span>
  );
}

/** A small on/off switch. */
export function Toggle(props: { checked: boolean; onChange: (v: boolean) => void; label: string; title?: string }) {
  return (
    <label className="toggle" title={props.title}>
      <input type="checkbox" checked={props.checked} onChange={(e) => props.onChange(e.target.checked)} />
      <span className="toggle-track" aria-hidden><span className="toggle-thumb" /></span>
      <span>{props.label}</span>
    </label>
  );
}

const PR_TEXT: Record<NonNullable<Card['prState']>, string> = { DRAFT: 'Draft PR', OPEN: 'PR open', MERGED: 'Merged ✓', CLOSED: 'PR closed' };

/** Link to the ticket's pull request, labelled with its last known state. */
export function PrChip({ card }: { card: Card }) {
  if (!card.prUrl) return null;
  const state = card.prState ?? 'DRAFT';
  return (
    <a className={`chip link pr-${state.toLowerCase()}`} href={card.prUrl} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()}>
      {PR_TEXT[state]} ↗
    </a>
  );
}
