// Finds Claude Code skills so the UI can offer them per stage:
//   - personal skills:  ~/.claude/skills/**/SKILL.md
//   - repo skills:      <repo>/.claude/skills/**/SKILL.md
//   - plugin skills:    installed Claude Code plugins (e.g. from a marketplace), named "plugin:skill"
// The Agent SDK's `skills` option filters by these names at run time.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { SkillInfo } from '../shared/types.ts';
import { getKnownSkills } from './store.ts';

const CLAUDE_DIR = path.join(os.homedir(), '.claude');

function findSkillFiles(dir: string, depth = 0, out: string[] = []): string[] {
  if (depth > 4 || !fs.existsSync(dir)) return out;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name === 'SKILL.md') out.push(full);
    else if ((e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.') && e.name !== 'node_modules') {
      findSkillFiles(full, depth + 1, out);
    }
  }
  return out;
}

function parseFrontmatter(file: string): { name?: string; description?: string } {
  try {
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!m) return {};
    const get = (k: string) => m[1].match(new RegExp(`^${k}:\\s*(.+)$`, 'm'))?.[1].trim().replace(/^["']|["']$/g, '');
    return { name: get('name'), description: get('description') };
  } catch {
    return {};
  }
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

// ---------- plugins ----------
export interface InstalledPlugin {
  /** e.g. "my-plugin@some-marketplace" */
  key: string;
  /** e.g. "my-plugin": the prefix of its skill names */
  name: string;
  installPath: string;
  /** Repo the plugin was installed for, when installed for one project only. */
  projectPath?: string;
}

interface InstalledPluginsFile {
  plugins?: Record<string, { scope?: string; installPath?: string; projectPath?: string; lastUpdated?: string }[]>;
}

export function listInstalledPlugins(): InstalledPlugin[] {
  const file = readJson<InstalledPluginsFile>(path.join(CLAUDE_DIR, 'plugins', 'installed_plugins.json'));
  const out: InstalledPlugin[] = [];
  for (const [key, installs] of Object.entries(file?.plugins ?? {})) {
    // Several entries = installed in several scopes; the user-wide one wins, else the newest.
    const valid = (installs ?? []).filter((i) => i.installPath && fs.existsSync(i.installPath));
    if (!valid.length) continue;
    const pick = valid.find((i) => i.scope === 'user') ?? [...valid].sort((a, b) => (b.lastUpdated ?? '').localeCompare(a.lastUpdated ?? ''))[0];
    out.push({
      key,
      name: key.split('@')[0],
      installPath: pick.installPath!,
      projectPath: pick.scope === 'user' ? undefined : pick.projectPath,
    });
  }
  return out;
}

/** Skill folders a plugin declares in .claude-plugin/plugin.json, else its default skills/ folder. */
function pluginSkillDirs(installPath: string): string[] {
  const manifest = readJson<{ skills?: string | string[] }>(path.join(installPath, '.claude-plugin', 'plugin.json'));
  const declared = manifest?.skills === undefined ? [] : Array.isArray(manifest.skills) ? manifest.skills : [manifest.skills];
  return [...new Set(['skills', ...declared])].map((d) => path.resolve(installPath, d));
}

/** Whether Claude Code would load this plugin anyway for a session in `repo` (so we don't load it twice). */
export function isPluginEnabled(pluginKey: string, repo?: string): boolean {
  const files = [path.join(CLAUDE_DIR, 'settings.json')];
  if (repo) files.push(path.join(repo, '.claude', 'settings.json'), path.join(repo, '.claude', 'settings.local.json'));
  let enabled = false;
  for (const f of files) {
    const value = readJson<{ enabledPlugins?: Record<string, boolean> }>(f)?.enabledPlugins?.[pluginKey];
    if (value !== undefined) enabled = value; // later (more specific) files win
  }
  return enabled;
}

/** Plugin folders to load explicitly so the chosen plugin skills work in this repo. */
export function pluginsForSkills(skills: string[], repo?: string): { type: 'local'; path: string }[] {
  const wanted = new Set(skills.filter((s) => s.includes(':')).map((s) => s.split(':')[0]));
  if (!wanted.size) return [];
  return listInstalledPlugins()
    .filter((p) => wanted.has(p.name) && !isPluginEnabled(p.key, repo))
    .map((p) => ({ type: 'local' as const, path: p.installPath }));
}

// ---------- discovery ----------
export function discoverSkills(repoPaths: string[]): SkillInfo[] {
  const found = new Map<string, SkillInfo>();
  const add = (info: SkillInfo) => !found.has(info.name) && found.set(info.name, info);

  const roots = [
    { dir: path.join(CLAUDE_DIR, 'skills'), source: 'personal' },
    ...repoPaths.map((r) => ({ dir: path.join(r, '.claude', 'skills'), source: `repo ${path.basename(r)}` })),
  ];
  for (const { dir, source } of roots) {
    for (const file of findSkillFiles(dir)) {
      const fm = parseFrontmatter(file);
      add({ name: fm.name || path.basename(path.dirname(file)), description: fm.description?.slice(0, 200), source });
    }
  }

  for (const plugin of listInstalledPlugins()) {
    const source = `plugin ${plugin.name}${plugin.projectPath ? ` (installed for ${path.basename(plugin.projectPath)})` : ''}`;
    for (const dir of pluginSkillDirs(plugin.installPath)) {
      for (const file of findSkillFiles(dir)) {
        const fm = parseFrontmatter(file);
        const skill = fm.name || path.basename(path.dirname(file));
        add({ name: `${plugin.name}:${skill}`, description: fm.description?.slice(0, 200), source });
      }
    }
  }

  // Skills reported by past sessions that aren't found on disk.
  for (const name of getKnownSkills()) add({ name, source: 'seen in a session' });

  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}
