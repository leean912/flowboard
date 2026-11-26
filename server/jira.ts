// Jira Cloud REST API v3, authenticated with email + API token (Basic auth).
import type { Ticket, TicketDetail } from '../shared/types.ts';
import { getSettings } from './store.ts';

export function siteOrigin(site: string): string {
  let s = site.trim().replace(/\/+$/, '');
  if (!s) throw new Error('Jira site is not set. Open Settings.');
  if (!s.startsWith('http') && !s.includes('.') && !s.includes(':')) s += '.atlassian.net'; // "yourco" shorthand
  try {
    return s.startsWith('http') ? new URL(s).origin : new URL(`https://${s}`).origin;
  } catch {
    throw new Error(`"${site}" doesn't look like a Jira site. Use something like yourcompany.atlassian.net`);
  }
}

interface JiraCreds {
  site: string;
  email: string;
  token: string;
}

async function jira<T>(pathname: string, params: Record<string, string> = {}, creds?: JiraCreds): Promise<T> {
  const c = creds ?? getSettings().jira;
  if (!c.email || !c.token) throw new Error('Jira email or API token is not set. Open Settings.');
  const origin = siteOrigin(c.site);
  const url = new URL(pathname, origin);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${c.email}:${c.token}`).toString('base64'),
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new Error(`Couldn't reach ${new URL(origin).host}. Check the site address and your network.`);
  }
  if (!res.ok) {
    const body = (await res.text()).slice(0, 300);
    if (res.status === 401) throw new Error('Jira rejected the email or API token (401). Check both and try again.');
    if (res.status === 403) throw new Error('Jira refused access (403). Your organization may block API tokens; ask your Jira admin.');
    if (res.status === 404 && pathname.endsWith('/myself')) throw new Error(`No Jira site found at ${new URL(origin).host}.`);
    throw new Error(`Jira ${res.status} on ${url.pathname}: ${body}`);
  }
  return (await res.json()) as T;
}

/** Checks credentials without saving them. Returns the Jira display name. */
export async function verifyCredentials(creds: JiraCreds): Promise<string> {
  const me = await jira<{ displayName: string }>('/rest/api/3/myself', {}, creds);
  return me.displayName;
}

interface JiraIssue {
  key: string;
  fields: {
    summary: string;
    status?: { name: string; statusCategory?: { key: string } };
    issuetype?: { name: string };
    priority?: { name: string };
    assignee?: { displayName: string } | null;
    updated: string;
    project?: { key: string };
    description?: AdfNode | string | null;
    labels?: string[];
    comment?: { comments: { author?: { displayName: string }; created: string; body: AdfNode | string }[] };
  };
}

const LIST_FIELDS = 'summary,status,issuetype,priority,assignee,updated,project';

function toTicket(issue: JiraIssue, origin: string): Ticket {
  const f = issue.fields;
  return {
    key: issue.key,
    projectKey: f.project?.key ?? issue.key.split('-')[0],
    summary: f.summary,
    status: f.status?.name ?? '',
    statusCategory: f.status?.statusCategory?.key ?? '',
    issueType: f.issuetype?.name ?? '',
    priority: f.priority?.name,
    assignee: f.assignee?.displayName,
    updated: f.updated,
    url: `${origin}/browse/${issue.key}`,
  };
}

export async function searchTickets(): Promise<Ticket[]> {
  const { jira: cfg } = getSettings();
  const origin = siteOrigin(cfg.site);
  const tickets: Ticket[] = [];
  let nextPageToken: string | undefined;
  // /search/jql replaced the old /search endpoint; it pages with nextPageToken.
  do {
    const params: Record<string, string> = { jql: cfg.jql, fields: LIST_FIELDS, maxResults: '100' };
    if (nextPageToken) params.nextPageToken = nextPageToken;
    const page = await jira<{ issues: JiraIssue[]; nextPageToken?: string; isLast?: boolean }>(
      '/rest/api/3/search/jql',
      params,
    );
    tickets.push(...page.issues.map((i) => toTicket(i, origin)));
    nextPageToken = page.isLast === false ? page.nextPageToken : undefined;
  } while (nextPageToken && tickets.length < 300);
  return tickets;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Named = { name?: string; displayName?: string; value?: string; key?: string } | null | undefined;

// Custom fields that are internal plumbing, not information.
const HIDDEN_FIELDS = new Set(['Rank', 'Development', 'Vulnerability', 'Team Name', 'Request participants', 'Satisfaction date']);

/** Turns any Jira field value into readable text, or undefined if there's nothing to show. */
function fieldText(v: any): string | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s || s === '{}' || /^\d\|[a-z0-9]+:/i.test(s) || s.startsWith('com.atlassian')) return undefined;
    return s;
  }
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (Array.isArray(v)) {
    const parts = v.map(fieldText).filter(Boolean);
    return parts.length ? parts.join(', ') : undefined;
  }
  if (typeof v === 'object') {
    if (v.type === 'doc') return adfToText(v).trim() || undefined;
    if (v.child?.value) return `${v.value} → ${v.child.value}`; // cascading select
    const named = v.displayName ?? v.value ?? v.name ?? v.key;
    if (typeof named === 'string' || typeof named === 'number') return String(named);
  }
  return undefined;
}

const names = (list: Named[] | undefined) => (list ?? []).map((x) => x?.name ?? x?.value ?? '').filter(Boolean);

export async function getTicketDetail(key: string): Promise<TicketDetail> {
  const origin = siteOrigin(getSettings().jira.site);
  const issue = await jira<{ key: string; fields: Record<string, any>; names?: Record<string, string> }>(
    `/rest/api/3/issue/${encodeURIComponent(key)}`,
    { fields: '*all', expand: 'names' },
  );
  const f = issue.fields;
  const browse = (k: string) => `${origin}/browse/${k}`;

  const extraFields: TicketDetail['extraFields'] = [];
  for (const [id, value] of Object.entries(f)) {
    if (!id.startsWith('customfield_')) continue;
    const name = issue.names?.[id] ?? id;
    if (HIDDEN_FIELDS.has(name) || name.startsWith('[CHART]')) continue;
    const text = fieldText(value);
    if (text) extraFields.push({ name, value: text });
  }
  const tt = f.timetracking ?? {};
  const time = [
    tt.originalEstimate && `estimate ${tt.originalEstimate}`,
    tt.timeSpent && `spent ${tt.timeSpent}`,
    tt.remainingEstimate && `remaining ${tt.remainingEstimate}`,
  ].filter(Boolean);
  if (time.length) extraFields.push({ name: 'Time tracking', value: time.join(' · ') });
  extraFields.sort((a, b) => a.name.localeCompare(b.name));

  return {
    ...toTicket(issue as JiraIssue, origin),
    description: adfToText(f.description).trim(),
    environment: fieldText(f.environment),
    labels: f.labels ?? [],
    reporter: f.reporter?.displayName,
    created: f.created,
    dueDate: f.duedate ?? undefined,
    resolution: f.resolution?.name,
    components: names(f.components),
    fixVersions: names(f.fixVersions),
    affectsVersions: names(f.versions),
    parent: f.parent
      ? { key: f.parent.key, summary: f.parent.fields?.summary ?? '', issueType: f.parent.fields?.issuetype?.name, url: browse(f.parent.key) }
      : undefined,
    subtasks: (f.subtasks ?? []).map((s: any) => ({
      key: s.key, summary: s.fields?.summary ?? '', status: s.fields?.status?.name ?? '', url: browse(s.key),
    })),
    links: (f.issuelinks ?? []).flatMap((l: any) => {
      const other = l.outwardIssue ?? l.inwardIssue;
      if (!other) return [];
      return [{
        relation: (l.outwardIssue ? l.type?.outward : l.type?.inward) ?? l.type?.name ?? 'relates to',
        key: other.key, summary: other.fields?.summary ?? '', status: other.fields?.status?.name ?? '', url: browse(other.key),
      }];
    }),
    attachments: (f.attachment ?? []).map((a: any) => {
      attachmentOwners.set(String(a.id), { key: issue.key, mimeType: a.mimeType ?? '', filename: a.filename });
      return {
        id: String(a.id), filename: a.filename, size: a.size ?? 0, mimeType: a.mimeType ?? '', url: a.content,
        author: a.author?.displayName, created: a.created,
      };
    }),
    comments: (f.comment?.comments ?? []).map((c: any) => ({
      author: c.author?.displayName ?? 'unknown',
      created: c.created,
      body: adfToText(c.body).trim(),
    })),
    extraFields,
  };
}
/* eslint-enable @typescript-eslint/no-explicit-any */

// ---------- attachments ----------
/** attachment id → owning ticket, filled whenever a ticket is fetched. Only these ids can be downloaded. */
const attachmentOwners = new Map<string, { key: string; mimeType: string; filename: string }>();

/**
 * Downloads an attachment of `key` from Jira with the saved credentials, so the browser can show it
 * without a Jira session. Refuses ids that don't belong to that ticket.
 */
export async function fetchAttachment(key: string, id: string): Promise<{ body: ReadableStream<Uint8Array>; mimeType: string; filename: string }> {
  if (!/^\d+$/.test(id)) throw new Error('Invalid attachment id');
  let owner = attachmentOwners.get(id);
  if (owner?.key !== key) {
    await getTicketDetail(key); // refresh the list for this ticket
    owner = attachmentOwners.get(id);
  }
  if (!owner || owner.key !== key) throw new Error(`Attachment ${id} is not part of ${key}`);

  const c = getSettings().jira;
  const res = await fetch(new URL(`/rest/api/3/attachment/content/${id}`, siteOrigin(c.site)), {
    headers: { Authorization: 'Basic ' + Buffer.from(`${c.email}:${c.token}`).toString('base64') },
    redirect: 'follow', // Jira redirects to its media service with a signed URL
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok || !res.body) throw new Error(`Jira returned ${res.status} for attachment ${owner.filename}`);
  return { body: res.body, mimeType: owner.mimeType || res.headers.get('content-type') || 'application/octet-stream', filename: owner.filename };
}

export async function whoami(): Promise<string> {
  const me = await jira<{ displayName: string; emailAddress?: string }>('/rest/api/3/myself');
  return me.displayName;
}

// ---------- Atlassian Document Format → plain text ----------
interface AdfNode {
  type: string;
  text?: string;
  content?: AdfNode[];
  attrs?: Record<string, unknown>;
}

export function adfToText(node: AdfNode | string | null | undefined, depth = 0): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  const kids = (sep = '') => (node.content ?? []).map((c) => adfToText(c, depth)).join(sep);
  switch (node.type) {
    case 'text':
      return node.text ?? '';
    case 'hardBreak':
      return '\n';
    case 'mention':
      return String(node.attrs?.text ?? '@user');
    case 'emoji':
      return String(node.attrs?.text ?? node.attrs?.shortName ?? '');
    case 'inlineCard':
    case 'blockCard':
      return String(node.attrs?.url ?? '');
    case 'paragraph':
      return kids() + '\n\n';
    case 'heading':
      return '#'.repeat(Number(node.attrs?.level ?? 2)) + ' ' + kids() + '\n\n';
    case 'codeBlock':
      return '```' + String(node.attrs?.language ?? '') + '\n' + kids() + '\n```\n\n';
    case 'blockquote':
      return kids().split('\n').map((l) => (l ? `> ${l}` : l)).join('\n');
    case 'bulletList':
    case 'orderedList':
      return (node.content ?? [])
        .map((item, i) => {
          const bullet = node.type === 'orderedList' ? `${i + 1}.` : '-';
          const body = adfToText(item, depth + 1).trim().replace(/\n/g, '\n' + '  '.repeat(depth + 1));
          return '  '.repeat(depth) + `${bullet} ${body}`;
        })
        .join('\n') + '\n\n';
    case 'listItem':
      return (node.content ?? []).map((c) => adfToText(c, depth)).join('').trim();
    case 'table':
      return (node.content ?? []).map((row) => adfToText(row, depth)).join('\n') + '\n\n';
    case 'tableRow':
      return '| ' + (node.content ?? []).map((cell) => adfToText(cell, depth).trim().replace(/\n+/g, ' ')).join(' | ') + ' |';
    case 'media':
      return `[attachment: ${String(node.attrs?.alt ?? node.attrs?.id ?? 'file')}]`;
    case 'mediaSingle':
    case 'mediaGroup':
      return kids(' ') + '\n\n';
    case 'status':
      return `[${String(node.attrs?.text ?? '')}]`;
    case 'date':
      return node.attrs?.timestamp ? new Date(Number(node.attrs.timestamp)).toISOString().slice(0, 10) : '';
    case 'panel':
      return kids().split('\n').map((l) => (l ? `| ${l}` : l)).join('\n') + '\n';
    case 'expand':
    case 'nestedExpand':
      return (node.attrs?.title ? `▸ ${String(node.attrs.title)}\n` : '') + kids();
    case 'taskList':
      return (node.content ?? []).map((item) => adfToText(item, depth)).join('\n') + '\n\n';
    case 'taskItem':
      return `${'  '.repeat(depth)}- [${node.attrs?.state === 'DONE' ? 'x' : ' '}] ${kids().trim()}`;
    case 'rule':
      return '---\n\n';
    default:
      return kids();
  }
}
