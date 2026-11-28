import { useCallback, useEffect, useState } from 'react';
import type { Card, Column, StageDef, TelegramPublic } from '../../shared/types.ts';
import { api, onConnectionChange, onResync, subscribe } from './api.ts';
import { AgentsDock } from './Agents.tsx';
import { Board } from './Board.tsx';
import { CardDrawer } from './CardDrawer.tsx';
import { Settings } from './Settings.tsx';
import { Stages } from './Stages.tsx';
import { TelegramChat } from './TelegramChat.tsx';
import { Toggle } from './ui.tsx';
import { UsageBanner } from './Usage.tsx';

export function App() {
  const [view, setView] = useState<'board' | 'stages' | 'settings'>('board');
  const [cards, setCards] = useState<Record<string, Card>>({});
  const [stages, setStages] = useState<StageDef[]>([]);
  const [jiraError, setJiraError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [yoloDefault, setYoloDefault] = useState(false);
  const [telegram, setTelegram] = useState<TelegramPublic | null>(null);
  const chatOn = !!telegram?.tokenSet && telegram.paired;
  const [offline, setOffline] = useState(false);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    window.setTimeout(() => setToast((t) => (t === msg ? null : t)), 6000);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      api.settings().then((s) => {
        setYoloDefault(s.yolo.defaultOn);
        setTelegram(s.telegram);
      }).catch(() => {});
      const data = await api.board();
      setCards(Object.fromEntries(data.cards.map((c) => [c.key, c])));
      setStages(data.stages);
      setJiraError(data.jiraError);
    } catch (err) {
      notify((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [notify]);

  /** Reload cards from Flowboard (no Jira call). Used after reconnecting and after moves. */
  const resync = useCallback(async () => {
    try {
      const data = await api.cards();
      setCards(Object.fromEntries(data.cards.map((c) => [c.key, c])));
      setStages(data.stages);
      api.settings().then((s) => {
        setYoloDefault(s.yolo.defaultOn);
        setTelegram(s.telegram);
      }).catch(() => {});
    } catch {
      /* server still restarting: the next reconnect resyncs again */
    }
  }, []);

  useEffect(() => {
    let timer: number | undefined;
    const offConn = onConnectionChange((live) => {
      window.clearTimeout(timer);
      if (live) setOffline(false);
      else timer = window.setTimeout(() => setOffline(true), 1500); // ignore short blips
    });
    const offResync = onResync(() => void resync());
    return () => {
      offConn();
      offResync();
      window.clearTimeout(timer);
    };
  }, [resync]);

  useEffect(() => {
    void load();
    return subscribe((e) => {
      if (e.type === 'card') setCards((prev) => ({ ...prev, [e.card.key]: e.card }));
      if (e.type === 'stages') setStages(e.stages);
      if (e.type === 'telegram') setTelegram(e.telegram);
    });
  }, [load]);

  const move = async (key: string, to: Column) => {
    try {
      await api.move(key, to);
      void resync(); // don't depend only on the live update to place the card
    } catch (err) {
      notify((err as Error).message);
    }
  };

  const needsSetup = jiraError?.includes('Open Settings');

  return (
    <div className={`app ${view === 'board' ? '' : 'page'} ${chatOn ? 'has-fab' : ''}`}>
      <header className="topbar">
        <div className="brand">
          <span className="logo" aria-hidden>
            <i /><i /><i />
          </span>
          Flowboard
        </div>
        <nav className="tabs">
          <button className={view === 'board' ? 'active' : ''} onClick={() => setView('board')}>Board</button>
          <button className={view === 'stages' ? 'active' : ''} onClick={() => setView('stages')}>Stages</button>
          <button className={view === 'settings' ? 'active' : ''} onClick={() => setView('settings')}>Settings</button>
        </nav>
        <UsageBanner notify={notify} />
        <Toggle
          checked={yoloDefault}
          label="⚡ YOLO"
          title="When on, tickets you drag into a stage run through Plan, Build, Review and Testing automatically. Each card can override this."
          onChange={async (on) => {
            setYoloDefault(on);
            try {
              await api.saveSettings({ yolo: { defaultOn: on } });
              notify(on ? 'YOLO on: tickets advance through the stages automatically.' : 'YOLO off by default.');
            } catch (err) {
              setYoloDefault(!on);
              notify((err as Error).message);
            }
          }}
        />
        {view === 'board' && (
          <button className="btn ghost" onClick={load} disabled={loading}>
            {loading ? 'Loading…' : 'Refresh'}
          </button>
        )}
      </header>

      {offline && (
        <div className="banner info conn" role="status">
          <span className="pulse" /> Reconnecting to Flowboard… The board catches up automatically once it’s back.
        </div>
      )}

      {view === 'settings' ? (
        <Settings onSaved={() => { void load(); }} notify={notify} />
      ) : view === 'stages' ? (
        <Stages notify={notify} onSaved={() => { void load(); }} />
      ) : (
        <>
          {jiraError && (
            <div className={`banner ${needsSetup ? 'info' : 'error'}`}>
              <span>{needsSetup ? 'Connect Jira to load your tickets.' : `Couldn't load Jira tickets: ${jiraError}`}</span>
              {needsSetup && <button className="btn primary sm" onClick={() => setView('settings')}>Open Settings</button>}
            </div>
          )}
          <Board
            cards={Object.values(cards)}
            stages={stages}
            yoloDefault={yoloDefault}
            onMove={move}
            onOpen={setSelected}
            loading={loading}
            notify={notify}
            onOpenStageSettings={() => setView('stages')}
          />
          <AgentsDock cards={Object.values(cards)} stages={stages} yoloDefault={yoloDefault} fabSpace={chatOn} onOpenCard={setSelected} notify={notify} />
        </>
      )}

      {chatOn && <TelegramChat telegram={telegram!} hidden={!!selected} notify={notify} />}
      {selected && cards[selected] && (
        <CardDrawer card={cards[selected]} stages={stages} yoloDefault={yoloDefault} onClose={() => setSelected(null)} notify={notify} />
      )}
      {toast && (
        <div className="toast" role="status" onClick={() => setToast(null)}>
          {toast}
        </div>
      )}
    </div>
  );
}
