// An agent's mid-run question, answerable with an option, your own words, or "let the agent decide".
import { useState } from 'react';
import type { PendingQuestion } from '../../shared/types.ts';
import { api } from './api.ts';

export function QuestionPanel(props: { cardKey: string; question: PendingQuestion; notify: (m: string) => void }) {
  const { question: q } = props;
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);

  const answer = async (body: Parameters<typeof api.answer>[1]) => {
    setBusy(true);
    try {
      const { result } = await api.answer(props.cardKey, { ...body, questionId: q.id });
      props.notify(result);
    } catch (err) {
      props.notify((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="question" aria-label="The agent is asking you">
      <div className="question-head">
        <span className="pill pill-asking">❓ Waiting for you</span>
        <span className="muted small">The agent paused to ask. It continues as soon as you answer.</span>
      </div>
      {q.items.map((item, i) => {
        const given = q.answers[item.question];
        return (
          <div key={i} className={`question-item ${given ? 'answered' : ''}`}>
            <div>
              {item.header && <span className="chip">{item.header}</span>} <strong>{item.question}</strong>
            </div>
            {given ? (
              <span className="small">✓ {given}</span>
            ) : (
              <>
                <div className="question-options">
                  {item.options.map((o) => (
                    <button key={o.label} type="button" className="option" disabled={busy} onClick={() => answer({ index: i, text: o.label })}>
                      <strong>{o.label}</strong>
                      {o.description && <span className="muted small">{o.description}</span>}
                    </button>
                  ))}
                </div>
                <form
                  className="question-own"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (drafts[i]?.trim()) void answer({ index: i, text: drafts[i] });
                  }}
                >
                  <input
                    value={drafts[i] ?? ''}
                    onChange={(e) => setDrafts({ ...drafts, [i]: e.target.value })}
                    placeholder={item.multiSelect ? 'Or type your own answer (several are fine)' : 'Or type your own answer'}
                    aria-label="Your answer"
                  />
                  <button className="btn" type="submit" disabled={busy || !drafts[i]?.trim()}>Answer</button>
                </form>
              </>
            )}
          </div>
        );
      })}
      <div className="row">
        <button type="button" className="btn ghost sm" disabled={busy} onClick={() => answer({ skipAll: true })}>
          🤷 Let the agent decide
        </button>
      </div>
    </section>
  );
}
