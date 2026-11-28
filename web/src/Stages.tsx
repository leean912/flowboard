// The "Stages" tab: defaults for each workflow stage (model, effort, skills, instructions).
import { useEffect, useRef, useState } from 'react';
import type { ImageMode, StageDef, StagesResponse, YoloSettings } from '../../shared/types.ts';
import { IMAGE_MODES } from '../../shared/types.ts';
import { api, subscribe } from './api.ts';
import { EffortSelect, ModelSelect, SkillPicker } from './fields.tsx';
import { accessLabel, Toggle } from './ui.tsx';

export function Stages(props: { notify: (m: string) => void; onSaved: () => void }) {
  const [data, setData] = useState<StagesResponse | null>(null);

  useEffect(() => {
    api.stages().then(setData).catch((err: Error) => props.notify(err.message));
    // Stay in sync with changes made from the board's column headers.
    return subscribe((e) => {
      if (e.type === 'stages') void api.stages().then(setData).catch(() => {});
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!data) return <div className="settings"><p className="muted">Loading…</p></div>;
  return (
    <div className="settings stages-page">
      <header className="page-head">
        <h1>Stages</h1>
        <p className="muted small">
          How each stage works for every card: model, effort, skills and instructions. A card can still override these in its
          drawer. Your changes are saved on this machine in <code>.flowboard/stages.local.json</code>; the team defaults in{' '}
          <code>stages.config.json</code> stay as they are.
        </p>
      </header>
      <QuestionsPanel notify={props.notify} />
      <YoloPanel notify={props.notify} onSaved={props.onSaved} />
      {data.stages.map((stage) => (
        <StageEditor
          key={stage.id}
          stage={stage}
          base={data.defaults.find((d) => d.id === stage.id)!}
          customized={data.customized.includes(stage.id)}
          onSaved={setData}
          notify={props.notify}
        />
      ))}
    </div>
  );
}

function StageEditor(props: {
  stage: StageDef;
  base: StageDef;
  customized: boolean;
  onSaved: (d: StagesResponse) => void;
  notify: (m: string) => void;
}) {
  const { stage, base } = props;
  const [showInstructions, setShowInstructions] = useState(false);
  const [instructions, setInstructions] = useState(stage.instructions);
  useEffect(() => setInstructions(stage.instructions), [stage.instructions]);

  const save = async (edit: Parameters<typeof api.updateStage>[1]) => {
    try {
      props.onSaved(await api.updateStage(stage.id, edit));
    } catch (err) {
      props.notify((err as Error).message);
    }
  };

  const instructionsDirty = instructions !== stage.instructions;

  return (
    <div className="stage-edit">
      <div className="stage-edit-head">
        <h3>{stage.title}</h3>
        <span className="muted small">{accessLabel(stage)}</span>
        {props.customized && <span className="badge">customized</span>}
        <span className="spacer" />
        {props.customized && (
          <button
            type="button"
            className="btn ghost sm"
            onClick={async () => {
              if (!confirm(`Reset ${stage.title} to the team defaults from stages.config.json?`)) return;
              try {
                props.onSaved(await api.resetStage(stage.id));
              } catch (err) {
                props.notify((err as Error).message);
              }
            }}
          >
            Reset to default
          </button>
        )}
      </div>
      <div className="form-grid">
        <label>
          Model
          <ModelSelect value={stage.model} defaultValue={base.model} onChange={(m) => save({ model: m ?? base.model })} />
        </label>
        <label>
          Effort
          <EffortSelect value={stage.effort} defaultValue={base.effort} onChange={(e) => save({ effort: e ?? base.effort })} />
        </label>
        <label className="full">
          Ticket images (mockups, screenshots)
          <select value={stage.images ?? 'off'} onChange={(e) => save({ images: e.target.value as ImageMode })}>
            {IMAGE_MODES.map((m) => (
              <option key={m.id} value={m.id}>
                {m.label}
                {m.id === (base.images ?? (base.tools === 'read-only' ? 'attach' : 'files')) ? ' (default)' : ''}
              </option>
            ))}
          </select>
          <span className="hint-text">
            {stage.images === 'attach'
              ? 'Included in the agent’s first message, so it always looks at them. Uses more of your plan per run.'
              : stage.images === 'files'
                ? 'Saved next to the run; the agent opens them only when it needs to, e.g. while building UI.'
                : 'The agent only sees the attachment names.'}
          </span>
        </label>
      </div>
      <div>
        <span className="label">Skills</span>
        <SkillPicker
          selected={stage.skills}
          onChange={(skills) => save({ skills })}
          emptyText="No skills by default. Add skills every card should get in this stage."
        />
      </div>
      <button type="button" className="config-toggle" onClick={() => setShowInstructions(!showInstructions)} aria-expanded={showInstructions}>
        <span>{showInstructions ? '▾' : '▸'} Instructions</span>
        <span className="muted small">{instructions !== base.instructions ? 'customized' : 'team default'}</span>
      </button>
      {showInstructions && (
        <>
          <textarea className="autogrow" rows={Math.max(8, instructions.split("\n").length + 2)} value={instructions} onChange={(e) => setInstructions(e.target.value)} aria-label={`${stage.title} instructions`} />
          <div className="row">
            <button type="button" className="btn primary sm" disabled={!instructionsDirty} onClick={() => save({ instructions })}>
              Save instructions
            </button>
            {instructionsDirty && (
              <button type="button" className="btn ghost sm" onClick={() => setInstructions(stage.instructions)}>Discard</button>
            )}
            {instructions !== base.instructions && !instructionsDirty && (
              <button type="button" className="btn ghost sm" onClick={() => save({ instructions: base.instructions })}>
                Use team default
              </button>
            )}
            {stage.id === 'review' && <span className="muted small">{'{{baseBranch}}'} is replaced with the ticket’s base branch.</span>}
          </div>
        </>
      )}
    </div>
  );
}

function YoloPanel(props: { notify: (m: string) => void; onSaved: () => void }) {
  const [y, setY] = useState<YoloSettings | null>(null);
  const timer = useRef<number>(undefined);

  useEffect(() => {
    api.settings().then((s) => setY(s.yolo)).catch(() => {});
  }, []);
  if (!y) return null;

  const update = (patch: Partial<YoloSettings>, immediate = false) => {
    const next = { ...y, ...patch };
    setY(next);
    window.clearTimeout(timer.current);
    const save = () =>
      api
        .saveSettings({ yolo: next })
        .then((s) => {
          setY(s.yolo);
          props.onSaved();
        })
        .catch((err: Error) => props.notify(err.message));
    if (immediate) void save();
    else timer.current = window.setTimeout(save, 500);
  };

  return (
    <section className="panel">
      <h2>⚡ YOLO</h2>
      <p className="muted small">
        With YOLO on, a ticket you drag into a stage runs through Plan, Build, Review and Testing on its own. It stops for you when a
        stage fails, an agent needs your input, tests keep failing in Build, review still wants changes after the fix rounds, Testing
        finds a failure, or the cost cap is reached. It always stops before pushing: opening the PR stays a click.
      </p>
      <Toggle checked={y.defaultOn} label="On by default for all tickets" onChange={(v) => update({ defaultOn: v }, true)} />
      <div className="form-grid">
        <label>
          Tickets running at once
          <input type="number" min={1} max={10} value={y.maxConcurrent} onChange={(e) => update({ maxConcurrent: Number(e.target.value) })} />
          <span className="hint-text">Others wait in a queue. Keep this low on a Claude Pro plan.</span>
        </label>
        <label>
          Build ↔ Review fix rounds
          <input type="number" min={0} max={5} value={y.maxFixRounds} onChange={(e) => update({ maxFixRounds: Number(e.target.value) })} />
          <span className="hint-text">When Review requests changes, Build fixes them this many times before stopping.</span>
        </label>
        <label>
          Cost cap per ticket (USD, estimated)
          <input
            type="number"
            min={0}
            step={0.5}
            value={y.costCapUsd}
            onChange={(e) => update({ costCapUsd: Number(e.target.value) })}
          />
          <span className="hint-text">0 = no cap. Estimates use API prices; on a Claude plan it limits usage, not money.</span>
        </label>
      </div>
    </section>
  );
}

function QuestionsPanel(props: { notify: (m: string) => void }) {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    api.settings().then((s) => setOn(s.askQuestions !== false)).catch(() => {});
  }, []);
  if (on === null) return null;
  return (
    <section className="panel">
      <h2>❓ Questions</h2>
      <Toggle
        checked={on}
        label="Agents can ask me questions while they work"
        onChange={async (v) => {
          setOn(v);
          try {
            await api.saveSettings({ askQuestions: v });
          } catch (err) {
            setOn(!v);
            props.notify((err as Error).message);
          }
        }}
      />
      <span className="hint-text small">
        When an agent needs a decision it can’t safely assume, it asks and waits. Answer on the card, in the Agents bar, or in
        Telegram. Skills that ask questions (e.g. a brainstorm skill) use this too. When off, agents make an assumption and list
        their questions at the end of the stage instead.
      </span>
    </section>
  );
}

