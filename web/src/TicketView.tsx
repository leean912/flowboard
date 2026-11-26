// The drawer's "Ticket" tab: everything Jira has for the ticket.
import { useCallback, useEffect, useState } from 'react';
import type { TicketDetail } from '../../shared/types.ts';

type Attachment = TicketDetail['attachments'][number];
import { api } from './api.ts';
import { timeAgo } from './ui.tsx';

const fmtDate = (iso?: string) => (iso ? new Date(iso).toLocaleDateString([], { year: 'numeric', month: 'short', day: 'numeric' }) : undefined);
const isImage = (a: Attachment) => /^image\/(png|jpe?g|gif|webp|bmp|avif)$/i.test(a.mimeType);

/** Ticket text with "[attachment: name]" placeholders replaced by the actual image. */
function RichText(props: { text: string; attachments: Attachment[]; fileUrl: (a: Attachment) => string; onOpen: (a: Attachment) => void }) {
  const parts = props.text.split(/\[attachment: ([^\]]+)\]/g);
  return (
    <div className="ticket-text">
      {parts.map((part, i) => {
        if (i % 2 === 0) return part;
        const name = part.trim().toLowerCase();
        const file = props.attachments.find((a) => a.filename.toLowerCase() === name || a.id === part.trim());
        if (file && isImage(file)) {
          return (
            <button key={i} className="inline-image" onClick={() => props.onOpen(file)} title={`${file.filename}: click to enlarge`}>
              <img src={props.fileUrl(file)} alt={file.filename} loading="lazy" />
            </button>
          );
        }
        return (
          <span key={i} className="muted">
            📎 {file ? <a href={`${props.fileUrl(file)}?download`}>{file.filename}</a> : part}
          </span>
        );
      })}
    </div>
  );
}

function Lightbox({ file, src, onClose }: { file: Attachment; src: string; onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  return (
    <div className="lightbox" onClick={onClose} role="dialog" aria-label={file.filename}>
      <img src={src} alt={file.filename} onClick={(e) => e.stopPropagation()} />
      <div className="lightbox-bar" onClick={(e) => e.stopPropagation()}>
        <span>{file.filename}</span>
        <a className="btn sm" href={`${src}?download`}>Download</a>
        <button className="btn sm" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

const fmtSize = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n} B`);

export function TicketView({ cardKey, notify }: { cardKey: string; notify: (m: string) => void }) {
  const [t, setT] = useState<TicketDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [viewing, setViewing] = useState<Attachment | null>(null);

  const load = useCallback(() => {
    setLoading(true);
    setError(null);
    api
      .ticket(cardKey)
      .then(setT)
      .catch((err: Error) => setError(err.message))
      .finally(() => setLoading(false));
  }, [cardKey]);

  useEffect(load, [load]);

  if (error) {
    return (
      <div className="banner error inline">
        Couldn’t load the ticket from Jira: {error}{' '}
        <button className="btn sm" onClick={load}>Try again</button>
      </div>
    );
  }
  if (!t) return <p className="muted small">Loading ticket from Jira…</p>;

  const fileUrl = (a: Attachment) => `/api/cards/${encodeURIComponent(cardKey)}/attachments/${a.id}`;
  const images = t.attachments.filter(isImage);
  const files = t.attachments.filter((a) => !isImage(a));
  const media = { attachments: t.attachments, fileUrl, onOpen: setViewing };

  const fields: [string, React.ReactNode][] = [
    ['Status', <span className="chip">{t.status}</span>],
    ['Type', t.issueType],
    ['Priority', t.priority],
    ['Assignee', t.assignee ?? 'Unassigned'],
    ['Reporter', t.reporter],
    ['Created', fmtDate(t.created)],
    ['Updated', t.updated ? `${fmtDate(t.updated)} (${timeAgo(t.updated)})` : undefined],
    ['Due', fmtDate(t.dueDate)],
    ['Resolution', t.resolution],
    ['Parent', t.parent && (
      <a href={t.parent.url} target="_blank" rel="noreferrer">
        {t.parent.key} {t.parent.summary}
      </a>
    )],
    ['Labels', t.labels.length > 0 && <span className="chips">{t.labels.map((l) => <span key={l} className="chip">{l}</span>)}</span>],
    ['Components', t.components.join(', ')],
    ['Fix versions', t.fixVersions.join(', ')],
    ['Affects versions', t.affectsVersions.join(', ')],
  ];
  // Short custom fields go in the grid; long ones (e.g. acceptance criteria) get their own section.
  const shortExtra = t.extraFields.filter((f) => f.value.length <= 80 && !f.value.includes('\n'));
  const longExtra = t.extraFields.filter((f) => !shortExtra.includes(f));

  return (
    <div className="ticket">
      <div className="ticket-actions">
        <a className="btn sm" href={t.url} target="_blank" rel="noreferrer">Open in Jira ↗</a>
        <button className="btn ghost sm" onClick={load} disabled={loading}>{loading ? 'Refreshing…' : 'Refresh'}</button>
        <span className="muted small">Agents get all of this, fetched fresh when a stage starts.</span>
      </div>

      <dl className="ticket-fields">
        {fields
          .filter(([, v]) => v !== undefined && v !== '' && v !== false && v !== null)
          .map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        {shortExtra.map((f) => (
          <div key={f.name}>
            <dt>{f.name}</dt>
            <dd>{f.value}</dd>
          </div>
        ))}
      </dl>

      <section>
        <h3>Description</h3>
        {t.description ? <RichText text={t.description} {...media} /> : <p className="muted small">No description.</p>}
      </section>

      {t.environment && (
        <section>
          <h3>Environment</h3>
          <RichText text={t.environment} {...media} />
        </section>
      )}

      {longExtra.map((f) => (
        <section key={f.name}>
          <h3>{f.name}</h3>
          <RichText text={f.value} {...media} />
        </section>
      ))}

      {t.subtasks.length > 0 && (
        <section>
          <h3>Subtasks <span className="count">{t.subtasks.length}</span></h3>
          <ul className="ticket-list">
            {t.subtasks.map((s) => (
              <li key={s.key}>
                <a className="key" href={s.url} target="_blank" rel="noreferrer">{s.key}</a>
                <span className="ticket-list-summary">{s.summary}</span>
                <span className="chip">{s.status}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {t.links.length > 0 && (
        <section>
          <h3>Linked issues <span className="count">{t.links.length}</span></h3>
          <ul className="ticket-list">
            {t.links.map((l, i) => (
              <li key={`${l.key}-${i}`}>
                <span className="muted small ticket-rel">{l.relation}</span>
                <a className="key" href={l.url} target="_blank" rel="noreferrer">{l.key}</a>
                <span className="ticket-list-summary">{l.summary}</span>
                <span className="chip">{l.status}</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {t.attachments.length > 0 && (
        <section>
          <h3>Attachments <span className="count">{t.attachments.length}</span></h3>
          {images.length > 0 && (
            <div className="gallery">
              {images.map((a) => (
                <button key={a.id} className="thumb" onClick={() => setViewing(a)} title={`${a.filename} · ${fmtSize(a.size)}`}>
                  <img src={fileUrl(a)} alt={a.filename} loading="lazy" />
                  <span className="thumb-name">{a.filename}</span>
                </button>
              ))}
            </div>
          )}
          {files.length > 0 && (
            <ul className="ticket-list">
              {files.map((a) => (
                <li key={a.id}>
                  <a href={`${fileUrl(a)}?download`} className="ticket-list-summary" title="Download">
                    📎 {a.filename}
                  </a>
                  <span className="muted small">{fmtSize(a.size)}{a.author ? ` · ${a.author}` : ''}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {viewing && <Lightbox file={viewing} src={fileUrl(viewing)} onClose={() => setViewing(null)} />}

      <section>
        <h3>Comments <span className="count">{t.comments.length}</span></h3>
        {t.comments.length === 0 && <p className="muted small">No comments.</p>}
        <ol className="comments">
          {t.comments.map((c, i) => (
            <li key={i}>
              <div className="comment-head">
                <strong>{c.author}</strong>
                <span className="muted small" title={new Date(c.created).toLocaleString()}>{timeAgo(c.created)}</span>
              </div>
              <RichText text={c.body} {...media} />
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}
