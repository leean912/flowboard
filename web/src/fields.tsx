// Model, effort and skill pickers shared by the board, the card drawer and Settings.
import { useEffect, useState } from 'react';
import type { Effort, SkillInfo } from '../../shared/types.ts';
import { EFFORT_LEVELS, MODEL_OPTIONS } from '../../shared/types.ts';
import { api } from './api.ts';

let skillsCache: Promise<SkillInfo[]> | null = null;
export const loadSkills = () => (skillsCache ??= api.skills().catch(() => []));

/** `defaultValue` is marked "(default)"; choosing it calls onChange(undefined) so the default keeps applying. */
export function ModelSelect(props: {
  value: string;
  defaultValue?: string;
  onChange: (model: string | undefined) => void;
  ariaLabel?: string;
}) {
  const { value, defaultValue } = props;
  const isCustom = !MODEL_OPTIONS.some((m) => m.id === value);
  return (
    <select
      value={value}
      aria-label={props.ariaLabel ?? 'Model'}
      onChange={(e) => {
        const v = e.target.value;
        if (v === '__custom') {
          const id = prompt('Model ID (e.g. claude-opus-5-5)', value)?.trim();
          if (id) props.onChange(id === defaultValue ? undefined : id);
        } else props.onChange(v === defaultValue ? undefined : v);
      }}
    >
      {MODEL_OPTIONS.map((m) => (
        <option key={m.id} value={m.id}>
          {m.label}{m.id === defaultValue ? ' (default)' : ''}
        </option>
      ))}
      {isCustom && <option value={value}>{value}{value === defaultValue ? ' (default)' : ''}</option>}
      <option value="__custom">Other model ID…</option>
    </select>
  );
}

export function EffortSelect(props: {
  value: Effort;
  defaultValue?: Effort;
  onChange: (effort: Effort | undefined) => void;
  ariaLabel?: string;
}) {
  return (
    <select
      value={props.value}
      aria-label={props.ariaLabel ?? 'Effort'}
      onChange={(e) => props.onChange(e.target.value === props.defaultValue ? undefined : (e.target.value as Effort))}
    >
      {EFFORT_LEVELS.map((l) => (
        <option key={l} value={l}>
          {l}{l === props.defaultValue ? ' (default)' : ''}
        </option>
      ))}
    </select>
  );
}

export function SkillPicker(props: { selected: string[]; onChange: (skills: string[]) => void; emptyText?: string }) {
  const { selected } = props;
  const [skills, setSkills] = useState<SkillInfo[]>([]);
  const [custom, setCustom] = useState('');
  useEffect(() => {
    void loadSkills().then(setSkills);
  }, []);
  const available = skills.filter((s) => !selected.includes(s.name));
  const addCustom = () => {
    const name = custom.trim();
    if (name && !selected.includes(name)) props.onChange([...selected, name]);
    setCustom('');
  };

  return (
    <>
      <div className="skills">
        {selected.map((name) => (
          <span key={name} className="chip skill">
            {name}
            <button type="button" aria-label={`Remove ${name}`} onClick={() => props.onChange(selected.filter((s) => s !== name))}>
              ✕
            </button>
          </span>
        ))}
        {selected.length === 0 && (
          <span className="muted small">{props.emptyText ?? 'No skills: the agent works from the stage instructions alone.'}</span>
        )}
      </div>
      <div className="skill-add">
        <select
          value=""
          aria-label="Add a skill"
          onChange={(e) => e.target.value && props.onChange([...selected, e.target.value])}
          disabled={available.length === 0}
        >
          <option value="">{available.length ? 'Add a skill…' : 'No more skills found'}</option>
          {available.map((s) => (
            <option key={s.name} value={s.name} title={s.description}>
              {s.name} · {s.source}
            </option>
          ))}
        </select>
        <input
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              addCustom();
            }
          }}
          onBlur={addCustom}
          placeholder="or type a skill name (plugin:skill)"
          aria-label="Skill name"
        />
      </div>
    </>
  );
}
