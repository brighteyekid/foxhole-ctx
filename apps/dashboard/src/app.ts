interface ProjectItem {
  id: string;
  name: string;
  namespace: string;
  root_path: string | null;
}

interface MemoryItem {
  id: string;
  namespace: string;
  kind: string;
  content: string;
  status: string;
  confidence: number;
  pinned: boolean;
  created_by: string;
  machine_generated: boolean;
  normalized_key: string | null;
  updated_at: number;
  sources?: Array<{ source_app: string; session_id: string | null; source_ref: string | null }>;
}

interface SessionItem {
  id: string;
  namespace: string;
  source_app: string;
  title: string | null;
  capture_method: string;
  captured_at: number;
  message_count: number;
}

interface HandoffItem {
  id: string;
  source_agent: string;
  summary: string;
  next_steps: string[];
  created_at: number;
}

interface StatusResponse {
  ok: boolean;
  version: string;
  integrity: { schema_version: number; fts_errors: string[]; counts: Record<string, number> };
  paired_clients: Array<{ client_id: string; client_name: string; last_used_at: number }>;
}

const TOKEN_KEY = 'foxhole-dashboard-token';
let apiToken = sessionStorage.getItem(TOKEN_KEY) ?? '';
let selectedNamespace = '';
let latestSearch = 0;
let bannerTimer: ReturnType<typeof setTimeout> | undefined;

function qs<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element ${id}`);
  return node as T;
}

function showBanner(msg: string): void {
  const banner = qs<HTMLParagraphElement>('banner');
  banner.textContent = msg;
  banner.hidden = false;
  clearTimeout(bannerTimer);
  bannerTimer = setTimeout(() => (banner.hidden = true), 8000);
}

function setSignedIn(signedIn: boolean): void {
  qs('signin-panel').hidden = signedIn;
  qs('app-content').hidden = !signedIn;
}

/** Runs a UI action and shows any failure in the banner instead of losing it as an unhandled rejection. */
function run(action: () => Promise<void>): void {
  action().catch((err: unknown) => {
    showBanner(
      err instanceof TypeError
        ? 'The daemon is not running. Start it with "ctx daemon start".'
        : err instanceof Error
          ? err.message
          : 'Request failed.',
    );
  });
}

async function api<T>(route: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers ?? {});
  if (apiToken) {
    headers.set('Authorization', `Bearer ${apiToken}`);
  }
  if (init.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(route, { ...init, headers });
  const data = (await res.json()) as T & { error?: { message?: string } };
  if (res.status === 401 && apiToken) {
    apiToken = '';
    sessionStorage.removeItem(TOKEN_KEY);
    setSignedIn(false);
    throw new Error('Your dashboard session has ended. Run "ctx dashboard" to sign in again.');
  }
  if (!res.ok) {
    throw new Error(data.error?.message ?? `HTTP ${res.status}`);
  }
  return data;
}

async function signIn(code: string): Promise<void> {
  const session = await api<{ token: string }>('/v1/dashboard/session', {
    method: 'POST',
    body: JSON.stringify({ code }),
  });
  apiToken = session.token;
  sessionStorage.setItem(TOKEN_KEY, apiToken);
  setSignedIn(true);
  qs('banner').hidden = true;
  await refreshAll();
}

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  textContent?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (textContent !== undefined) el.textContent = textContent;
  return el;
}

const formatTime = (ms: number): string =>
  new Date(ms).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function metaRow(...parts: Array<string | HTMLElement | false | null | undefined>): HTMLDivElement {
  const row = createEl('div', 'meta');
  for (const part of parts) {
    if (part) row.append(typeof part === 'string' ? createEl('span', undefined, part) : part);
  }
  return row;
}

function actionButton(label: string, action: () => Promise<unknown>, className?: string): HTMLButtonElement {
  const button = createEl('button', className, label);
  button.type = 'button';
  button.addEventListener('click', () =>
    run(async () => {
      await action();
      await refreshAll();
    }),
  );
  return button;
}

/** Shows the rows, or one line that says why there are none. */
function renderList(id: string, rows: HTMLElement[], emptyText: string): void {
  qs(id).replaceChildren(...(rows.length > 0 ? rows : [createEl('p', 'muted', emptyText)]));
}

function item(...children: HTMLElement[]): HTMLDivElement {
  const row = createEl('div', 'item');
  row.append(...children);
  return row;
}

async function refreshAll(): Promise<void> {
  const nsParam = selectedNamespace ? `namespace=${encodeURIComponent(selectedNamespace)}` : '';

  const [statusRes, projRes, memRes, sesRes, hofRes, retRes] = await Promise.all([
    api<StatusResponse>('/v1/status'),
    api<{ projects: ProjectItem[] }>('/v1/projects'),
    api<{ memories: MemoryItem[] }>(`/v1/memories?limit=150${nsParam ? `&${nsParam}` : ''}`),
    api<{ sessions: SessionItem[] }>(`/v1/sessions?limit=40${nsParam ? `&${nsParam}` : ''}`),
    api<{ handoffs: HandoffItem[] }>(`/v1/handoffs?limit=10${nsParam ? `&${nsParam}` : ''}`),
    api<{
      settings: {
        raw_session_retention_days: number | null;
        curated_memory_retention_days: number | null;
        auto_redact_secrets: boolean;
      };
    }>(`/v1/retention${selectedNamespace ? `?${nsParam}` : ''}`),
  ]);

  renderStatus(statusRes);
  renderNamespaceFilter(projRes.projects);
  renderProjects(projRes.projects);
  renderTasksAndHandoffs(memRes.memories, hofRes.handoffs);
  renderMemories(memRes.memories);
  renderConflicts(memRes.memories.filter((m) => m.status === 'disputed'));
  renderSessions(sesRes.sessions);

  qs<HTMLInputElement>('ret-raw-days').value = retRes.settings.raw_session_retention_days
    ? String(retRes.settings.raw_session_retention_days)
    : '';
  qs<HTMLInputElement>('ret-mem-days').value = retRes.settings.curated_memory_retention_days
    ? String(retRes.settings.curated_memory_retention_days)
    : '';
  qs<HTMLInputElement>('ret-redact').checked = retRes.settings.auto_redact_secrets;
}

function renderStatus(status: StatusResponse): void {
  const state = qs('health-dot');
  state.textContent = status.ok ? 'Running' : 'Database needs attention';
  state.className = status.ok ? 'state ok' : 'state';

  const { counts, fts_errors, schema_version } = status.integrity;
  const facts: Array<[string, string]> = [
    ['Check', status.ok ? 'Passed' : fts_errors.join('; ') || 'Failed. Run "ctx doctor" for details.'],
    ['Conversations', String(counts.sessions ?? 0)],
    ['Messages', String(counts.messages ?? 0)],
    ['Memories', String(counts.memories ?? 0)],
    ['Agent events', String(counts.agent_events ?? 0)],
    ['Version', `${status.version} (schema ${schema_version})`],
  ];
  qs('health-list').replaceChildren(
    ...facts.flatMap(([name, value]) => [createEl('dt', undefined, name), createEl('dd', undefined, value)]),
  );
  renderList(
    'clients-list',
    status.paired_clients.map((c) =>
      item(createEl('div', undefined, c.client_name), metaRow(c.client_id, `Last used ${formatTime(c.last_used_at)}`)),
    ),
    'No browser is paired yet.',
  );
}

function renderNamespaceFilter(projects: ProjectItem[]): void {
  qs<HTMLSelectElement>('ns-filter').replaceChildren(
    new Option('All projects', ''),
    ...projects.map((p) => {
      const selected = p.namespace === selectedNamespace;
      return new Option(p.name, p.namespace, selected, selected);
    }),
  );
}

function renderProjects(projects: ProjectItem[]): void {
  renderList(
    'projects-list',
    projects.map((p) => item(createEl('div', undefined, p.name), metaRow(p.namespace, p.root_path))),
    'No projects yet.',
  );
}

function renderTasksAndHandoffs(memories: MemoryItem[], handoffs: HandoffItem[]): void {
  const tasks = memories.filter((m) => m.kind === 'task' && m.status === 'active').slice(0, 6);
  renderList(
    'tasks-handoffs-list',
    [
      ...handoffs.slice(0, 5).map((h) => {
        const row = item(
          metaRow(`Handoff from ${h.source_agent}`, formatTime(h.created_at)),
          createEl('div', 'text', h.summary),
        );
        if (h.next_steps.length > 0) row.append(createEl('p', 'muted', `Next: ${h.next_steps.join('; ')}`));
        return row;
      }),
      ...tasks.map((t) => item(metaRow('Task', t.namespace), createEl('div', 'text', t.content))),
    ],
    'Nothing here yet. Handoffs appear when an agent ends a session.',
  );
}

const memoryAction = (id: string, route: string, body: object): Promise<unknown> =>
  api(`/v1/memories/${encodeURIComponent(id)}/${route}`, {
    method: 'POST',
    body: JSON.stringify({ ...body, actor: 'dashboard' }),
  });

function renderMemories(memories: MemoryItem[]): void {
  renderList(
    'memories-list',
    memories.map((m) => {
      const sources = [...new Set((m.sources ?? []).map((s) => s.source_app))].join(', ');
      const actions = createEl('div', 'actions');
      actions.append(actionButton(m.pinned ? 'Unpin' : 'Pin', () => memoryAction(m.id, 'pin', { pinned: !m.pinned })));
      if (m.machine_generated || m.status === 'disputed') {
        actions.append(actionButton('Confirm', () => memoryAction(m.id, 'feedback', { action: 'confirm' })));
      }
      actions.append(actionButton('Archive', () => memoryAction(m.id, 'feedback', { action: 'archive' })));

      return item(
        createEl('div', 'text', m.content),
        metaRow(
          m.pinned && createEl('span', 'pinned', 'Pinned'),
          m.status === 'disputed' && createEl('span', 'disputed', 'Disputed'),
          m.kind.replace('_', ' '),
          m.namespace,
          m.machine_generated && 'found automatically',
          sources && `from ${sources}`,
          formatTime(m.updated_at),
        ),
        actions,
      );
    }),
    'No memories match.',
  );
}

function renderConflicts(disputed: MemoryItem[]): void {
  const count = qs('conflict-count');
  count.textContent = String(disputed.length);
  count.hidden = disputed.length === 0;

  renderList(
    'conflicts-list',
    disputed.map((m) => {
      const peer = disputed.find(
        (other) => other.id !== m.id && other.namespace === m.namespace && other.normalized_key === m.normalized_key,
      );
      const row = item(
        createEl('div', 'text', m.content),
        metaRow(m.namespace, m.created_by, formatTime(m.updated_at)),
      );
      if (peer) {
        const actions = createEl('div', 'actions');
        actions.append(
          actionButton('Keep this one', () => memoryAction(peer.id, 'resolve', { winner_id: m.id }), 'primary'),
        );
        row.append(actions);
      }
      return row;
    }),
    'No conflicts right now.',
  );
}

function renderSessions(sessions: SessionItem[]): void {
  renderList(
    'sessions-list',
    sessions.map((s) => {
      const title = s.title ?? s.id;
      const actions = createEl('div', 'actions');
      const button = createEl('button', undefined, 'Read');
      button.type = 'button';
      button.setAttribute('aria-label', `Read ${title}`);
      button.addEventListener('click', () => run(() => loadTranscript(s.id)));
      actions.append(button);
      return item(
        createEl('div', undefined, title),
        metaRow(
          s.source_app,
          s.namespace,
          `${s.message_count} ${s.message_count === 1 ? 'message' : 'messages'}`,
          formatTime(s.captured_at),
        ),
        actions,
      );
    }),
    'No conversations yet. Save one with the browser extension.',
  );
}

async function loadTranscript(sessionId: string): Promise<void> {
  const data = await api<{
    session: { id: string; title: string | null; source_app: string };
    messages: Array<{ sequence: number; role: string; content: string }>;
  }>(`/v1/sessions/${encodeURIComponent(sessionId)}`);
  qs('transcript-title').textContent = data.session.title ?? 'Transcript';
  renderList(
    'transcript-view',
    data.messages.map((m) => item(metaRow(m.role), createEl('div', 'text', m.content))),
    'This conversation has no messages.',
  );
  qs('transcript-view').scrollTop = 0;
}

document.addEventListener('DOMContentLoaded', () => {
  const tabs = document.querySelectorAll<HTMLButtonElement>('[data-tab]');
  for (const tab of tabs) {
    tab.addEventListener('click', () => {
      for (const other of tabs) {
        const active = other === tab;
        if (active) other.setAttribute('aria-current', 'page');
        else other.removeAttribute('aria-current');
        qs(`tab-${other.dataset.tab}`).hidden = !active;
      }
      qs('page-title').textContent = tab.firstChild!.textContent!.trim();
    });
  }

  qs<HTMLSelectElement>('ns-filter').addEventListener('change', (ev) => {
    selectedNamespace = (ev.target as HTMLSelectElement).value;
    run(refreshAll);
  });

  qs<HTMLButtonElement>('refresh-btn').addEventListener('click', () => run(refreshAll));

  qs<HTMLButtonElement>('gen-pair-btn').addEventListener('click', () =>
    run(async () => {
      const res = await api<{ code: string; expires_at: number }>('/v1/pair/code', {
        method: 'POST',
        body: JSON.stringify({}),
      });
      qs('pair-output').textContent = res.code;
      showBanner('Enter the code in the extension within two minutes.');
    }),
  );

  qs<HTMLInputElement>('mem-search-input').addEventListener('input', (ev) =>
    run(async () => {
      const request = ++latestSearch;
      const q = (ev.target as HTMLInputElement).value.trim();
      if (!q) {
        await refreshAll();
        return;
      }
      const res = await api<{
        memories: Array<{
          id: string;
          namespace: string;
          kind: string;
          content: string;
          status?: string;
          pinned?: boolean;
          updated_at: number;
        }>;
      }>('/v1/context/search', {
        method: 'POST',
        body: JSON.stringify({
          query: q,
          namespace: selectedNamespace || undefined,
          limit: 8,
        }),
      });
      // A slower response to an older query must not replace newer results.
      if (request !== latestSearch) return;
      renderMemories(
        res.memories.map((h) => ({
          id: h.id,
          namespace: h.namespace,
          kind: h.kind,
          content: h.content,
          status: h.status ?? 'active',
          confidence: 1,
          pinned: Boolean(h.pinned),
          created_by: 'search',
          machine_generated: false,
          normalized_key: null,
          updated_at: h.updated_at,
        })),
      );
    }),
  );

  qs<HTMLFormElement>('retention-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    run(async () => {
      const rawVal = qs<HTMLInputElement>('ret-raw-days').value.trim();
      const memVal = qs<HTMLInputElement>('ret-mem-days').value.trim();
      const redact = qs<HTMLInputElement>('ret-redact').checked;
      await api('/v1/retention', {
        method: 'PUT',
        body: JSON.stringify({
          namespace: selectedNamespace || 'global',
          raw_session_retention_days: rawVal ? Number.parseInt(rawVal, 10) : null,
          curated_memory_retention_days: memVal ? Number.parseInt(memVal, 10) : null,
          auto_redact_secrets: redact,
        }),
      });
      showBanner('Settings saved.');
    });
  });

  qs<HTMLButtonElement>('prune-btn').addEventListener('click', () =>
    run(async () => {
      if (
        !confirm(
          'Delete conversations and archive memories that are past their limit? Deleted conversations cannot be recovered.',
        )
      )
        return;
      const res = await api<{ pruned_sessions: number; pruned_memories: number }>('/v1/retention/prune', {
        method: 'POST',
        body: JSON.stringify({ namespace: selectedNamespace || undefined }),
      });
      showBanner(`Conversations deleted: ${res.pruned_sessions}. Memories archived: ${res.pruned_memories}.`);
      await refreshAll();
    }),
  );

  qs<HTMLFormElement>('signin-form').addEventListener('submit', (ev) => {
    ev.preventDefault();
    run(() => signIn(qs<HTMLInputElement>('signin-code').value.trim()));
  });

  const linkCode = new URLSearchParams(location.hash.slice(1)).get('code');
  if (linkCode) {
    history.replaceState(null, '', location.pathname);
    run(() => signIn(linkCode));
  } else if (apiToken) {
    setSignedIn(true);
    run(refreshAll);
  }
});
