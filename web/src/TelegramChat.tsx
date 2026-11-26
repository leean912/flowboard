// Floating Telegram button (bottom right) and a chat window with the conversation Flowboard recorded.
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import type { TelegramHistoryEntry, TelegramPublic } from '../../shared/types.ts';
import { api, subscribe } from './api.ts';

// Which messages you've seen is a per-browser convenience; storage may be unavailable.
function readPref(key: string): string {
  try {
    return window.localStorage.getItem(key) ?? '';
  } catch {
    return '';
  }
}
function writePref(key: string, value: string) {
  try {
    window.localStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

const PlaneIcon = () => (
  <svg viewBox="0 0 24 24" width="24" height="24" aria-hidden>
    <path fill="currentColor" d="M21.5 4.2 2.9 11.4c-1 .4-1 1.8.1 2.1l4.7 1.5 1.8 5.6c.3.9 1.4 1.1 2 .4l2.6-2.6 4.8 3.5c.8.6 1.9.1 2.1-.9l3-14.6c.2-1.1-.9-2-1.9-1.6Zm-3.7 3.5-8.6 7.7-.4 3.4-1.3-4.2 10.3-6.9Z" />
  </svg>
);

const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

/** Turns URLs into links. */
function linkify(text: string, keyBase: string): ReactNode[] {
  return text.split(/(https?:\/\/[^\s<>"]+)/g).map((part, i) =>
    /^https?:\/\//.test(part) ? (
      <a key={`${keyBase}-${i}`} href={part} target="_blank" rel="noreferrer">{part}</a>
    ) : (
      <Fragment key={`${keyBase}-${i}`}>{part}</Fragment>
    ),
  );
}

/**
 * Renders a bot message. The bot only ever produces <b> and <i> and escapes everything else,
 * so this tiny parser is enough; nothing is injected as HTML.
 */
export function renderText(text: string, html?: boolean): ReactNode[] {
  if (!html) return linkify(text, 't');
  const out: ReactNode[] = [];
  let bold = false;
  let italic = false;
  text.split(/(<\/?[bi]>)/g).forEach((tok, i) => {
    if (tok === '<b>') bold = true;
    else if (tok === '</b>') bold = false;
    else if (tok === '<i>') italic = true;
    else if (tok === '</i>') italic = false;
    else if (tok) {
      let node: ReactNode = linkify(unescape(tok), `h${i}`);
      if (italic) node = <em key={`i${i}`}>{node}</em>;
      if (bold) node = <strong key={`b${i}`}>{node}</strong>;
      out.push(<Fragment key={i}>{node}</Fragment>);
    }
  });
  return out;
}

const dayLabel = (iso: string) => {
  const d = new Date(iso);
  const today = new Date();
  const yesterday = new Date(Date.now() - 86_400_000);
  if (d.toDateString() === today.toDateString()) return 'Today';
  if (d.toDateString() === yesterday.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
};
const timeLabel = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

export function TelegramChat(props: { telegram: TelegramPublic; hidden?: boolean; notify: (m: string) => void }) {
  const { telegram } = props;
  const [open, setOpen] = useState(false);
  const [items, setItems] = useState<TelegramHistoryEntry[]>([]);
  const [seen, setSeen] = useState(() => readPref('flowboard.telegramSeen'));
  const bottom = useRef<HTMLDivElement>(null);

  useEffect(() => {
    api.telegramHistory().then(setItems).catch(() => {});
    return subscribe((e) => {
      if (e.type === 'telegramMessage') setItems((prev) => [...prev, e.message]);
    });
  }, []);

  const latest = items.at(-1)?.at ?? '';
  useEffect(() => {
    if (!open) return;
    bottom.current?.scrollIntoView({ block: 'end' });
    if (latest && latest > seen) {
      setSeen(latest);
      writePref('flowboard.telegramSeen', latest);
    }
  }, [open, latest, seen]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);

  const unread = open ? 0 : items.filter((m) => m.from === 'bot' && m.at > seen).length;

  return (
    <>
      {!props.hidden && (
        <button
          className={`tg-fab ${open ? 'open' : ''}`}
          onClick={() => setOpen(!open)}
          aria-label={open ? 'Close Telegram chat' : `Telegram chat${unread ? `, ${unread} new` : ''}`}
          title="Telegram chat history"
        >
          {open ? <span className="tg-fab-x">✕</span> : <PlaneIcon />}
          {unread > 0 && <span className="tg-badge">{unread > 99 ? '99+' : unread}</span>}
        </button>
      )}

      {open && !props.hidden && (
        <section className="tg-window" role="dialog" aria-label="Telegram chat history">
          <header className="tg-head">
            <span className="tg-avatar"><PlaneIcon /></span>
            <div className="tg-title">
              <strong>@{telegram.botUsername}</strong>
              <span className="muted small">with {telegram.chatName ?? 'you'}</span>
            </div>
            <a className="btn ghost sm" href={`https://t.me/${telegram.botUsername}`} target="_blank" rel="noreferrer">Open ↗</a>
            <button
              className="btn ghost sm"
              disabled={!items.length}
              onClick={async () => {
                if (!confirm('Clear the chat history saved in Flowboard? Your Telegram app keeps its own copy.')) return;
                try {
                  await api.clearTelegramHistory();
                  setItems([]);
                } catch (err) {
                  props.notify((err as Error).message);
                }
              }}
            >
              Clear
            </button>
            <button className="btn ghost sm" onClick={() => setOpen(false)} aria-label="Close">✕</button>
          </header>

          <div className="tg-body">
            {items.length === 0 && (
              <p className="tg-empty muted small">
                No messages yet. Everything you and the bot send from now on shows up here, e.g. try “what are my todo tasks?” in Telegram.
              </p>
            )}
            {items.map((m, i) => {
              const newDay = i === 0 || dayLabel(items[i - 1].at) !== dayLabel(m.at);
              return (
                <Fragment key={m.id}>
                  {newDay && <div className="tg-day"><span>{dayLabel(m.at)}</span></div>}
                  <div className={`tg-msg ${m.from} ${m.kind === 'button' ? 'tap' : ''}`}>
                    <div className="tg-bubble">
                      <div className="tg-text">
                        {m.kind === 'button' ? <em>Tapped “{m.text}”</em> : renderText(m.text, m.html)}
                      </div>
                      {m.buttons && m.buttons.length > 0 && (
                        <div className="tg-buttons">
                          {m.buttons.map((b, bi) =>
                            b.url ? (
                              <a key={bi} className="tg-btn" href={b.url} target="_blank" rel="noreferrer">{b.text}</a>
                            ) : (
                              <span key={bi} className="tg-btn" title="Tap it in Telegram">{b.text}</span>
                            ),
                          )}
                        </div>
                      )}
                      <span className="tg-time">{timeLabel(m.at)}</span>
                    </div>
                  </div>
                </Fragment>
              );
            })}
            <div ref={bottom} />
          </div>
          <footer className="tg-foot muted small">Recorded by Flowboard since Telegram was connected. Reply and tap buttons in Telegram.</footer>
        </section>
      )}
    </>
  );
}
