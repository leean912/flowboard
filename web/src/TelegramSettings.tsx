// Settings → Telegram: connect a bot, pair your chat, choose notifications.
import { useEffect, useState } from 'react';
import type { TelegramNotify, TelegramPublic } from '../../shared/types.ts';
import { api, subscribe } from './api.ts';
import { Toggle } from './ui.tsx';

const NOTIFY_LABELS: [keyof TelegramNotify, string][] = [
  ['stageDone', 'A stage finished (with a button to move on)'],
  ['needsInput', 'An agent has a question (reply to answer)'],
  ['failures', 'A stage failed'],
  ['yolo', 'YOLO stopped or finished'],
  ['prMerged', 'A PR was merged and cleaned up'],
  ['usage', 'Claude plan usage passed 80%'],
];

export function TelegramSettings(props: { initial: TelegramPublic; notify: (m: string) => void }) {
  const [t, setT] = useState<TelegramPublic>(props.initial);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Pairing happens in Telegram; the server tells us when it's done.
  useEffect(() => subscribe((e) => e.type === 'telegram' && setT(e.telegram)), []);

  const run = async (fn: () => Promise<TelegramPublic | void>, success?: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await fn();
      if (next) setT(next);
      if (success) props.notify(success);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const saveNotify = (patch: Partial<TelegramNotify>, includeDetails?: boolean) => {
    const next = { ...t, notify: { ...t.notify, ...patch }, includeDetails: includeDetails ?? t.includeDetails };
    setT(next);
    api
      .saveSettings({ telegram: { notify: next.notify, includeDetails: next.includeDetails } })
      .then((s) => setT(s.telegram))
      .catch((err: Error) => props.notify(err.message));
  };

  if (!t.tokenSet) {
    return (
      <ol className="steps">
        <li>
          <span className="step-n">1</span>
          <div className="step-body">
            <strong>Create a bot</strong>
            <div className="row">
              <a className="btn" href="https://t.me/BotFather" target="_blank" rel="noreferrer">Open @BotFather ↗</a>
              <span className="muted small">Send <code>/newbot</code>, pick a name and a username ending in “bot”, then copy the token it gives you.</span>
            </div>
          </div>
        </li>
        <li>
          <span className="step-n">2</span>
          <div className="step-body">
            <strong>Paste the token and connect</strong>
            <div className="token-row">
              <input
                type="password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder="123456789:ABCdef…"
                autoComplete="off"
                aria-label="Telegram bot token"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    if (token.trim() && !busy) void run(() => api.telegramConnect(token).then((r) => (setToken(''), r)));
                  }
                }}
              />
              <button
                type="button"
                className="btn"
                onClick={async () => {
                  try {
                    setToken((await navigator.clipboard.readText()).trim());
                  } catch {
                    setError('Couldn’t read the clipboard. Paste with ⌘V instead.');
                  }
                }}
              >
                Paste
              </button>
              <button
                type="button"
                className="btn primary"
                disabled={!token.trim() || busy}
                onClick={() => run(() => api.telegramConnect(token).then((r) => (setToken(''), r)))}
              >
                {busy ? 'Checking…' : 'Connect'}
              </button>
            </div>
            {error && <div className="banner error inline">{error}</div>}
          </div>
        </li>
      </ol>
    );
  }

  if (!t.paired) {
    const link = `https://t.me/${t.botUsername}?start=${t.pairingCode}`;
    return (
      <div className="tg">
        <p className="small">
          Bot <strong>@{t.botUsername}</strong> is connected. Now pair it with your Telegram account, so only you can use it:
        </p>
        <div className="row">
          <a className="btn primary" href={link} target="_blank" rel="noreferrer">Open @{t.botUsername} and pair ↗</a>
          <span className="muted small">
            Press <strong>Start</strong> in Telegram. Or send it this code: <code className="pair-code">{t.pairingCode}</code>
          </span>
        </div>
        <p className="muted small row"><span className="pulse" /> Waiting for you in Telegram…</p>
        <div className="row">
          <button type="button" className="btn ghost sm" onClick={() => run(() => api.telegramRepair())}>New code</button>
          <button type="button" className="btn ghost sm danger-text" onClick={() => run(() => api.telegramDisconnect())}>Disconnect</button>
        </div>
        {error && <div className="banner error inline">{error}</div>}
      </div>
    );
  }

  return (
    <div className="tg">
      <div className="connected">
        <span className="dot dot-done" />
        <div className="connected-text">
          <strong>@{t.botUsername} ↔ {t.chatName}</strong>
          <span className="muted small">Chat with it in plain language, e.g. “what are my todo tasks?”. Each message uses a little of your Claude plan (Haiku).</span>
        </div>
        <button type="button" className="btn sm" disabled={busy} onClick={() => run(() => api.telegramTest(), 'Test message sent')}>
          Send test
        </button>
        <a className="btn ghost sm" href={`https://t.me/${t.botUsername}`} target="_blank" rel="noreferrer">Open ↗</a>
        <button
          type="button"
          className="btn ghost sm danger-text"
          onClick={() => confirm('Disconnect Telegram? The bot stops answering and the token is removed from this machine.') && run(() => api.telegramDisconnect())}
        >
          Disconnect
        </button>
      </div>

      <span className="label">Notify me when</span>
      <div className="tg-toggles">
        {NOTIFY_LABELS.map(([k, label]) => (
          <Toggle key={k} checked={t.notify[k]} label={label} onChange={(v) => saveNotify({ [k]: v })} />
        ))}
      </div>
      <Toggle
        checked={t.includeDetails}
        label="Include output snippets in messages"
        title="Messages pass through Telegram's servers. Turn off to send only ticket keys, titles and statuses."
        onChange={(v) => saveNotify({}, v)}
      />
      <span className="hint-text small">
        Messages pass through Telegram’s servers. Turn snippets off if your tickets or code shouldn’t leave your machine.
        Only your paired chat can control Flowboard.{' '}
        <button type="button" className="btn ghost sm" onClick={() => confirm('Pair a different Telegram chat? The current one stops working.') && run(() => api.telegramRepair())}>
          Pair a different chat
        </button>
      </span>
      {error && <div className="banner error inline">{error}</div>}
    </div>
  );
}
