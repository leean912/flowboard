import { useEffect, useState } from 'react';
import type {
  GhLoginState, HealthStatus, PublicSettings, RepoCandidates, StageDef, StagesResponse,
} from '../../shared/types.ts';
import { api, subscribe } from './api.ts';
import { TelegramSettings } from './TelegramSettings.tsx';
import { Toggle } from './ui.tsx';

export function Settings(props: { onSaved: () => void; notify: (m: string) => void }) {
  const [s, setS] = useState<PublicSettings | null>(null);
  const [apiKey, setApiKey] = useState('');
  const [repos, setRepos] = useState<{ project: string; path: string }[]>([]);
  const [candidates, setCandidates] = useState<RepoCandidates | null>(null);
  const [health, setHealth] = useState<HealthStatus | null>(null);
  const [saving, setSaving] = useState(false);

  const checkHealth = () => {
    setHealth(null);
    api.health().then(setHealth).catch((err: Error) => props.notify(err.message));
  };

  useEffect(() => {
    api.repoCandidates().then(setCandidates).catch(() => {});
    api.settings().then((data) => {
      setS(data);
      const rows = Object.entries(data.repos).map(([project, path]) => ({ project, path }));
      setRepos(rows.length ? rows : [{ project: '', path: '' }]);
    });
    checkHealth();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!s) return <div className="settings"><p className="muted">Loading…</p></div>;

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const next = await api.saveSettings({
        jira: { jql: s.jira.jql },
        anthropicApiKey: apiKey || undefined,
        repos: Object.fromEntries(repos.filter((r) => r.project && r.path).map((r) => [r.project, r.path])),
        baseBranch: s.baseBranch,
        branchPrefix: s.branchPrefix,
      });
      setS(next);
      setApiKey('');
      props.notify('Settings saved');
      checkHealth();
      props.onSaved();
    } catch (err) {
      props.notify((err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const setJira = (patch: Partial<PublicSettings['jira']>) => setS({ ...s, jira: { ...s.jira, ...patch } });

  return (
    <form className="settings" onSubmit={save}>
      <section className="panel">
        <div className="panel-head">
          <h2>Connections</h2>
          <button type="button" className="btn ghost sm" onClick={checkHealth}>Re-check</button>
        </div>
        <ul className="health">
          {(['jira', 'github', 'anthropic'] as const).map((k) => (
            <li key={k}>
              <span className={`dot ${health ? (health[k].ok ? 'dot-done' : 'dot-failed') : 'dot-idle'}`} />
              <strong>{k === 'jira' ? 'Jira' : k === 'github' ? 'GitHub' : 'Claude'}</strong>
              <span className="muted small">{health ? health[k].detail : 'Checking…'}</span>
            </li>
          ))}
        </ul>
        <p className="muted small">
          Everything is stored on this machine in <code>.flowboard/settings.json</code> (gitignored, readable only by you).
        </p>
      </section>

      <section className="panel">
        <h2>Jira Cloud</h2>
        <JiraConnect
          settings={s}
          onConnected={(next) => {
            setS({ ...next, jira: { ...next.jira, jql: s.jira.jql } });
            checkHealth();
            props.onSaved();
          }}
          notify={props.notify}
        />
        <label>
          Tickets to show (JQL)
          <input className="mono" value={s.jira.jql} onChange={(e) => setJira({ jql: e.target.value })} />
          <span className="hint-text">Saved with “Save settings” below.</span>
        </label>
      </section>

      <section className="panel">
        <h2>GitHub</h2>
        <GitHubConnect onChange={checkHealth} notify={props.notify} />
      </section>

      <section className="panel">
        <h2>Claude</h2>
        <p className="small">
          {s.anthropicKeySet ? (
            <>Runs are billed to your <strong>Anthropic API key</strong>.</>
          ) : (
            <>
              Runs use <strong>your Claude plan</strong> (Pro or Max) through your Claude Code sign-in on this machine. No
              credits needed; runs count toward your plan’s usage limits.
            </>
          )}
        </p>
        <label>
          Anthropic API key (optional)
          <div className="token-row two">
            <input
              type="password"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={s.anthropicKeySet ? '•••••••• saved (leave empty to keep)' : 'Leave empty to use your Claude plan'}
              autoComplete="off"
            />
            {s.anthropicKeySet && (
              <button
                type="button"
                className="btn ghost danger-text"
                onClick={async () => {
                  try {
                    setS(await api.saveSettings({ clearAnthropicKey: true }));
                    checkHealth();
                  } catch (err) {
                    props.notify((err as Error).message);
                  }
                }}
              >
                Remove key
              </button>
            )}
          </div>
          <span className="hint-text">
            Pay-as-you-go instead of plan limits. Create one at{' '}
            <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noreferrer">console.anthropic.com</a> (needs credits).
          </span>
        </label>
      </section>

      <section className="panel">
        <h2>Telegram</h2>
        <TelegramSettings initial={s.telegram} notify={props.notify} />
      </section>

      <section className="panel">
        <h2>Sleep</h2>
        {s.keepAwake.supported ? (
          <>
            <Toggle
              checked={s.keepAwake.on}
              label="Keep this Mac awake while Flowboard runs"
              title="Uses macOS's built-in caffeinate. The screen still turns off and locks."
              onChange={async (v) => {
                setS({ ...s, keepAwake: { ...s.keepAwake, on: v } });
                try {
                  setS(await api.saveSettings({ keepAwake: v }));
                } catch (err) {
                  props.notify((err as Error).message);
                }
              }}
            />
            <span className="hint-text small">
              {s.keepAwake.on && !s.keepAwake.active && <strong>Couldn’t keep the Mac awake (see the server log). </strong>}
              Stops the Mac from going to sleep on its own, so the Telegram bot answers and agents keep working while you’re
              away. The screen still turns off and locks as usual. Closing the lid still puts it to sleep, and it uses a little
              more power, so it’s best when plugged in. Ends when Flowboard stops.
            </span>
          </>
        ) : (
          <span className="hint-text small">
            Keeping the computer awake is only available on macOS. On other systems, change the sleep settings so the
            computer stays on while you use the Telegram bot.
          </span>
        )}
      </section>

      <section className="panel">
        <h2>Repositories</h2>
        <p className="muted small">
          Map each Jira project key to a local git checkout. Brainstorm and Plan read it; Build, Review and Testing work in a
          separate git worktree per ticket, so your checkout is never touched.
        </p>
        <div className="repo-rows">
          <div className="repo-row repo-head muted small">
            <span>Jira project</span>
            <span>Folder {candidates && <>in <code>{candidates.parent}</code></>}</span>
            <span />
          </div>
          {repos.map((r, i) => (
            <div key={i} className="repo-row">
              <input
                className="mono"
                value={r.project}
                placeholder="PROJ"
                list="jira-project-keys"
                aria-label="Jira project key"
                onChange={(e) => setRepos(repos.map((x, j) => (j === i ? { ...x, project: e.target.value.toUpperCase() } : x)))}
              />
              <RepoPathPicker
                value={r.path}
                folders={candidates?.folders ?? []}
                onChange={(path) => setRepos(repos.map((x, j) => (j === i ? { ...x, path } : x)))}
              />
              <button type="button" className="btn ghost sm" aria-label="Remove" onClick={() => setRepos(repos.filter((_, j) => j !== i))}>
                ✕
              </button>
            </div>
          ))}
          <datalist id="jira-project-keys">
            {candidates?.projectKeys.map((k) => <option key={k} value={k} />)}
          </datalist>
        </div>
        <button type="button" className="btn ghost sm" onClick={() => setRepos([...repos, { project: '', path: '' }])}>
          + Add repository
        </button>
        <div className="form-grid">
          <label>
            Base branch
            <input className="mono" value={s.baseBranch} onChange={(e) => setS({ ...s, baseBranch: e.target.value })} placeholder="auto (origin's default)" />
          </label>
          <label>
            Branch prefix
            <input className="mono" value={s.branchPrefix} onChange={(e) => setS({ ...s, branchPrefix: e.target.value })} placeholder="e.g. feature/" />
          </label>
        </div>
        <Toggle
          checked={s.autoCleanup !== false}
          label="Clean up after the PR is merged"
          title="Removes the ticket's worktree and local branch and moves the card to Done. Never touches GitHub."
          onChange={async (v) => {
            setS({ ...s, autoCleanup: v });
            try {
              setS(await api.saveSettings({ autoCleanup: v }));
            } catch (err) {
              props.notify((err as Error).message);
            }
          }}
        />
        <span className="hint-text small">
          Checked every 5 minutes and on Refresh. Skipped, with a note on the card, if the worktree has uncommitted changes or
          commits that aren’t in the PR.
        </span>
      </section>

      <div className="settings-actions">
        <button className="btn primary" type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save settings'}</button>
      </div>
    </form>
  );
}

const TOKEN_PAGE = 'https://id.atlassian.com/manage-profile/security/api-tokens';

function JiraConnect(props: {
  settings: PublicSettings;
  onConnected: (next: PublicSettings) => void;
  notify: (m: string) => void;
}) {
  const { jira } = props.settings;
  const [editing, setEditing] = useState(!jira.tokenSet);
  const [site, setSite] = useState(jira.site);
  const [email, setEmail] = useState(jira.email);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);

  // Empty token = re-check the token that's already saved.
  const connect = async (useSaved = false) => {
    setError(null);
    setBusy(true);
    try {
      const next = await api.connectJira(useSaved ? jira.site : site, useSaved ? jira.email : email, useSaved ? '' : token);
      setToken('');
      setEditing(false);
      props.notify(`Connected to Jira as ${next.jira.connectedAs}`);
      props.onConnected(next);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const paste = async () => {
    try {
      const text = (await navigator.clipboard.readText()).trim();
      if (!text) throw new Error();
      setToken(text);
      setError(null);
    } catch {
      setError('Couldn’t read the clipboard. Click the token field and paste with ⌘V / Ctrl+V.');
    }
  };

  const disconnect = async () => {
    if (!confirm('Disconnect Jira? The saved API token is deleted from this machine.')) return;
    try {
      const next = await api.disconnectJira();
      setEditing(true);
      props.onConnected(next);
    } catch (err) {
      props.notify((err as Error).message);
    }
  };

  if (jira.tokenSet && !editing) {
    return (
      <div className="connected">
        <span className={`dot ${jira.connectedAs ? 'dot-done' : 'dot-idle'}`} />
        <div className="connected-text">
          <strong>{jira.connectedAs ? `Connected as ${jira.connectedAs}` : 'API token saved'}</strong>
          <span className="muted small">{jira.email} · {jira.site}</span>
        </div>
        {!jira.connectedAs && (
          <button type="button" className="btn sm" disabled={busy} onClick={() => connect(true)}>
            {busy ? 'Checking…' : 'Verify'}
          </button>
        )}
        <button type="button" className="btn ghost sm" onClick={() => setEditing(true)}>Change token</button>
        <button type="button" className="btn ghost sm danger-text" onClick={disconnect}>Disconnect</button>
        {error && <div className="banner error inline full-row">{error}</div>}
      </div>
    );
  }

  const ready = site.trim() && email.trim() && token.trim();

  return (
    <ol className="steps">
      <li>
        <span className="step-n">1</span>
        <div className="step-body">
          <strong>Your Jira site and email</strong>
          <div className="form-grid">
            <input value={site} onChange={(e) => setSite(e.target.value)} placeholder="yourcompany.atlassian.net" aria-label="Jira site" />
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder="you@company.com" aria-label="Atlassian email" />
          </div>
        </div>
      </li>
      <li>
        <span className="step-n">2</span>
        <div className="step-body">
          <strong>Create an API token</strong>
          <div className="row">
            <a className="btn" href={TOKEN_PAGE} target="_blank" rel="noreferrer" onClick={() => setOpened(true)}>
              Create API token ↗
            </a>
            <span className="muted small">
              {opened
                ? 'In the Atlassian tab: Create API token → name it “Flowboard” → Create → Copy. Then come back here.'
                : 'Opens Atlassian in a new tab, signed in as you.'}
            </span>
          </div>
        </div>
      </li>
      <li>
        <span className="step-n">3</span>
        <div className="step-body">
          <strong>Paste it and connect</strong>
          <div className="token-row">
            <input
              type="password"
              value={token}
              onChange={(e) => setToken(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (ready && !busy) void connect();
                }
              }}
              placeholder="Paste your API token"
              autoComplete="off"
              aria-label="Atlassian API token"
            />
            <button type="button" className="btn" onClick={paste}>Paste</button>
            <button type="button" className="btn primary" disabled={!ready || busy} onClick={() => connect()}>
              {busy ? 'Checking…' : 'Connect'}
            </button>
          </div>
          {error && <div className="banner error inline">{error}</div>}
          {jira.tokenSet && (
            <button type="button" className="btn ghost sm" onClick={() => { setEditing(false); setError(null); }}>
              Cancel
            </button>
          )}
        </div>
      </li>
    </ol>
  );
}

function GitHubConnect(props: { onChange: () => void; notify: (m: string) => void }) {
  const [status, setStatus] = useState<{ ok: boolean; detail: string } | null>(null);
  const [login, setLogin] = useState<GhLoginState>({ status: 'idle' });
  const [mode, setMode] = useState<'none' | 'code' | 'terminal'>('none');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const refresh = () => api.githubStatus().then(setStatus).catch(() => setStatus({ ok: false, detail: 'Could not check' }));

  useEffect(() => {
    void refresh();
    // Pick up a sign-in that was already in progress (e.g. after a page reload).
    api.githubLoginState().then((s) => {
      if (s.status === 'waiting') {
        setLogin(s);
        setMode('code');
      }
    }).catch(() => {});
  }, []);

  // Poll until signed in.
  useEffect(() => {
    if (mode === 'none') return;
    const finish = () => {
      setMode('none');
      void refresh();
      props.onChange();
      props.notify('Signed in to GitHub');
    };
    const timer = window.setInterval(async () => {
      try {
        if (mode === 'code') {
          const s = await api.githubLoginState();
          setLogin(s);
          if (s.status === 'done') finish();
          else if (s.status === 'failed') {
            setError(s.error ?? 'Sign-in failed');
            setMode('none');
          } else if (s.status === 'idle') setMode('none');
        } else {
          const st = await api.githubStatus();
          if (st.ok) finish();
        }
      } catch {
        /* server restarting; keep polling */
      }
    }, 2500);
    return () => window.clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const startCode = async () => {
    setError(null);
    setBusy(true);
    try {
      const s = await api.githubLogin();
      if (s.status === 'failed') setError(s.error ?? 'Sign-in failed');
      else {
        setLogin(s);
        setMode('code');
        setCopied(!!s.copied);
      }
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const startTerminal = async () => {
    setError(null);
    try {
      await api.githubTerminal();
      setMode('terminal');
    } catch (err) {
      setError((err as Error).message);
    }
  };

  const cancel = async () => {
    if (mode === 'code') await api.githubCancel().catch(() => {});
    setMode('none');
  };

  const signOut = async () => {
    if (!confirm('Sign out of GitHub? This signs the GitHub CLI (gh) out on this machine, for every app that uses it.')) return;
    try {
      await api.githubLogout();
      await refresh();
      props.onChange();
    } catch (err) {
      props.notify((err as Error).message);
    }
  };

  if (!status) return <p className="muted small">Checking…</p>;

  if (mode === 'code' && login.code) {
    return (
      <div className="device">
        <p className="small">Enter this code on GitHub, then approve access:</p>
        <div className="device-code mono">{login.code}</div>
        <div className="row center">
          <button
            type="button"
            className="btn"
            onClick={async () => {
              await navigator.clipboard.writeText(login.code!).catch(() => {});
              setCopied(true);
            }}
          >
            {copied ? 'Copied ✓' : 'Copy code'}
          </button>
          <a className="btn primary" href={login.url} target="_blank" rel="noreferrer">Open GitHub ↗</a>
        </div>
        <p className="muted small row center">
          <span className="pulse" /> Waiting for you to approve on GitHub…
          <button type="button" className="btn ghost sm" onClick={cancel}>Cancel</button>
        </p>
      </div>
    );
  }

  if (mode === 'terminal') {
    return (
      <div className="device">
        <p className="small">
          A Terminal window opened with <code>gh auth login</code>. Follow the prompts there: press Enter to open GitHub,
          then approve the code it shows.
        </p>
        <p className="muted small row center">
          <span className="pulse" /> This page updates when you’re signed in…
          <button type="button" className="btn ghost sm" onClick={cancel}>Stop waiting</button>
        </p>
      </div>
    );
  }

  if (status.ok) {
    return (
      <div className="connected">
        <span className="dot dot-done" />
        <div className="connected-text">
          <strong>{status.detail}</strong>
          <span className="muted small">Through the GitHub CLI. Used to push branches and open draft PRs.</span>
        </div>
        <button type="button" className="btn ghost sm danger-text" onClick={signOut}>Sign out</button>
      </div>
    );
  }

  return (
    <div className="gh-signin">
      <div className="row">
        <button type="button" className="btn primary" disabled={busy} onClick={startCode}>
          {busy ? 'Starting…' : 'Sign in with GitHub'}
        </button>
        <button type="button" className="btn ghost" onClick={startTerminal}>Use Terminal instead</button>
      </div>
      <span className="muted small">
        {status.detail}. Signing in uses the GitHub CLI and also lets <code>git push</code> over HTTPS use this account.
      </span>
      {error && <div className="banner error inline">{error}</div>}
    </div>
  );
}

/** Dropdown of folders next to Flowboard, with "Other path…" for anything else. */
function RepoPathPicker(props: {
  value: string;
  folders: RepoCandidates['folders'];
  onChange: (path: string) => void;
}) {
  const known = props.folders.some((f) => f.path === props.value);
  const [custom, setCustom] = useState(!!props.value && !known);
  const showInput = custom || (props.folders.length === 0);

  if (showInput) {
    return (
      <div className="path-custom">
        <input
          className="mono"
          value={props.value}
          placeholder="/Users/you/code/project"
          aria-label="Repository path"
          onChange={(e) => props.onChange(e.target.value)}
          autoFocus={custom && !props.value}
        />
        {props.folders.length > 0 && (
          <button type="button" className="btn ghost sm" onClick={() => { setCustom(false); props.onChange(''); }}>
            List
          </button>
        )}
      </div>
    );
  }

  const gitFolders = props.folders.filter((f) => f.isGit);
  const otherFolders = props.folders.filter((f) => !f.isGit);
  return (
    <select
      value={known ? props.value : ''}
      aria-label="Repository folder"
      onChange={(e) => {
        if (e.target.value === '__other') {
          setCustom(true);
          props.onChange('');
        } else props.onChange(e.target.value);
      }}
    >
      <option value="">Choose a folder…</option>
      <optgroup label="Git repositories">
        {gitFolders.map((f) => (
          <option key={f.path} value={f.path}>{f.name}</option>
        ))}
      </optgroup>
      {otherFolders.length > 0 && (
        <optgroup label="Not git repositories (Build needs git)">
          {otherFolders.map((f) => (
            <option key={f.path} value={f.path} disabled>{f.name}</option>
          ))}
        </optgroup>
      )}
      <option value="__other">Other path…</option>
    </select>
  );
}
