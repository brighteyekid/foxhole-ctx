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

let apiToken = '';
let selectedNamespace = '';

function qs<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element ${id}`);
  return node as T;
}

function showBanner(msg: string): void {
  const banner = qs<HTMLDivElement>('banner');
  banner.textContent = msg;
  banner.classList.remove('hidden');
}

async function api<T>(route: string, init: RequestInit = {}): Promise<T> {
  if (!apiToken) {
    const tokRes = await fetch('/v1/dashboard/token');
    const tokData = (await tokRes.json()) as { token: string };
    apiToken = tokData.token;
  }
  const headers = new Headers(init.headers ?? {});
  headers.set('Authorization', `Bearer ${apiToken}`);
  if (init.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(route, { ...init, headers });
  const data = (await res.json()) as T & { error?: { message?: string } };
  if (!res.ok) {
    throw new Error(data.error?.message ?? `HTTP ${res.status}`);
  }
  return data;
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

async function refreshAll(): Promise<void> {
  const nsParam = selectedNamespace ? `namespace=${encodeURIComponent(selectedNamespace)}` : '';

  const [statusRes, projRes, memRes, sesRes, hofRes, retRes] = await Promise.all([
    api<{ ok: boolean }>('/v1/status'),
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

  qs<HTMLSpanElement>('health-dot').className = statusRes.ok ? 'dot ok' : 'dot';
  qs<HTMLPreElement>('health-json').textContent = JSON.stringify(statusRes, null, 2);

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

function renderNamespaceFilter(projects: ProjectItem[]): void {
  const select = qs<HTMLSelectElement>('ns-filter');
  select.innerHTML = '';
  const allOpt = createEl('option', undefined, 'All namespaces');
  allOpt.value = '';
  select.appendChild(allOpt);
  for (const p of projects) {
    const opt = createEl('option', undefined, `${p.namespace} (${p.name})`);
    opt.value = p.namespace;
    if (p.namespace === selectedNamespace) opt.selected = true;
    select.appendChild(opt);
  }
}

function renderProjects(projects: ProjectItem[]): void {
  const root = qs<HTMLDivElement>('projects-list');
  root.innerHTML = '';
  for (const p of projects) {
    const item = createEl('div', 'item');
    item.appendChild(createEl('strong', undefined, p.namespace));
    item.appendChild(createEl('p', 'muted', `${p.name} — ${p.root_path ?? 'no root path'}`));
    root.appendChild(item);
  }
}

function renderTasksAndHandoffs(memories: MemoryItem[], handoffs: HandoffItem[]): void {
  const root = qs<HTMLDivElement>('tasks-handoffs-list');
  root.innerHTML = '';
  const tasks = memories.filter((m) => m.kind === 'task' && m.status === 'active').slice(0, 6);
  for (const t of tasks) {
    const card = createEl('div', 'item');
    card.appendChild(createEl('div', 'item-meta', `TASK · ${t.namespace} · ${t.id}`));
    card.appendChild(createEl('div', undefined, t.content));
    root.appendChild(card);
  }
  for (const h of handoffs.slice(0, 5)) {
    const card = createEl('div', 'item');
    card.appendChild(createEl('div', 'item-meta', `HANDOFF · ${h.source_agent} · ${new Date(h.created_at).toLocaleString()}`));
    card.appendChild(createEl('div', undefined, h.summary));
    if (h.next_steps.length > 0) {
      card.appendChild(createEl('p', 'muted', `Next: ${h.next_steps.join(' | ')}`));
    }
    root.appendChild(card);
  }
  if (root.children.length === 0) {
    root.appendChild(createEl('p', 'muted', 'No active tasks or handoffs yet.'));
  }
}

function renderMemories(memories: MemoryItem[]): void {
  const root = qs<HTMLDivElement>('memories-list');
  root.innerHTML = '';
  for (const m of memories) {
    const card = createEl('div', 'item');
    const meta = createEl('div', 'item-meta');
    meta.appendChild(createEl('span', 'pill', m.namespace));
    meta.appendChild(createEl('span', 'pill', m.kind));
    if (m.pinned) meta.appendChild(createEl('span', 'pill pin', 'pinned'));
    if (m.status === 'disputed') meta.appendChild(createEl('span', 'pill disputed', 'DISPUTED'));
    if (m.machine_generated) meta.appendChild(createEl('span', 'pill', 'auto-extracted'));
    meta.appendChild(createEl('span', undefined, `${m.id} · ${m.created_by}`));
    card.appendChild(meta);
    card.appendChild(createEl('div', undefined, m.content));

    if (m.sources && m.sources.length > 0) {
      const provText = m.sources
        .map((s) => `${s.source_app}${s.session_id ? `:${s.session_id}` : ''}`)
        .join(', ');
      card.appendChild(createEl('p', 'muted', `Provenance: ${provText}`));
    }

    const actions = createEl('div', 'actions');
    const pinBtn = createEl('button', undefined, m.pinned ? 'Unpin' : 'Pin');
    pinBtn.addEventListener('click', async () => {
      await api(`/v1/memories/${encodeURIComponent(m.id)}/pin`, {
        method: 'POST',
        body: JSON.stringify({ pinned: !m.pinned, actor: 'dashboard' }),
      });
      await refreshAll();
    });
    actions.appendChild(pinBtn);

    if (m.machine_generated || m.status === 'disputed') {
      const confirmBtn = createEl('button', undefined, 'Confirm');
      confirmBtn.addEventListener('click', async () => {
        await api(`/v1/memories/${encodeURIComponent(m.id)}/feedback`, {
          method: 'POST',
          body: JSON.stringify({ action: 'confirm', actor: 'dashboard' }),
        });
        await refreshAll();
      });
      actions.appendChild(confirmBtn);
    }

    const archiveBtn = createEl('button', undefined, 'Archive');
    archiveBtn.addEventListener('click', async () => {
      await api(`/v1/memories/${encodeURIComponent(m.id)}/feedback`, {
        method: 'POST',
        body: JSON.stringify({ action: 'archive', actor: 'dashboard' }),
      });
      await refreshAll();
    });
    actions.appendChild(archiveBtn);

    card.appendChild(actions);
    root.appendChild(card);
  }
  if (memories.length === 0) {
    root.appendChild(createEl('p', 'muted', 'No matching memories.'));
  }
}

function renderConflicts(disputed: MemoryItem[]): void {
  const root = qs<HTMLDivElement>('conflicts-list');
  root.innerHTML = '';
  if (disputed.length === 0) {
    root.appendChild(createEl('p', 'muted', 'No disputed memories right now.'));
    return;
  }

  for (const m of disputed) {
    const card = createEl('div', 'item');
    card.appendChild(createEl('div', 'item-meta', `${m.namespace} · key=${m.normalized_key ?? 'none'} · ${m.id}`));
    card.appendChild(createEl('div', undefined, m.content));

    const peer = disputed.find(
      (other) => other.id !== m.id && other.namespace === m.namespace && other.normalized_key === m.normalized_key,
    );
    const actions = createEl('div', 'actions');
    if (peer) {
      const keepThis = createEl('button', 'primary', `Accept This (Supersede ${peer.id})`);
      keepThis.addEventListener('click', async () => {
        await api(`/v1/memories/${encodeURIComponent(peer.id)}/resolve`, {
          method: 'POST',
          body: JSON.stringify({ winner_id: m.id, actor: 'dashboard' }),
        });
        await refreshAll();
      });
      actions.appendChild(keepThis);
    }
    card.appendChild(actions);
    root.appendChild(card);
  }
}

function renderSessions(sessions: SessionItem[]): void {
  const root = qs<HTMLDivElement>('sessions-list');
  root.innerHTML = '';
  for (const s of sessions) {
    const card = createEl('div', 'item');
    card.appendChild(
      createEl(
        'div',
        'item-meta',
        `${s.source_app} · ${s.namespace} · ${s.message_count} msgs · ${new Date(s.captured_at).toLocaleString()}`,
      ),
    );
    card.appendChild(createEl('div', undefined, s.title ?? s.id));
    const viewBtn = createEl('button', 'mt-sm', 'Inspect Transcript');
    viewBtn.addEventListener('click', () => void loadTranscript(s.id));
    card.appendChild(viewBtn);
    root.appendChild(card);
  }
}

async function loadTranscript(sessionId: string): Promise<void> {
  const data = await api<{
    session: { id: string; title: string | null; source_app: string };
    messages: Array<{ sequence: number; role: string; content: string }>;
  }>(`/v1/sessions/${encodeURIComponent(sessionId)}`);
  const view = qs<HTMLDivElement>('transcript-view');
  view.innerHTML = '';
  for (const m of data.messages) {
    const box = createEl('div', 'item');
    box.appendChild(createEl('div', 'item-meta', `#${m.sequence} · ${m.role}`));
    box.appendChild(createEl('div', undefined, m.content));
    view.appendChild(box);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  for (const btn of Array.from(document.querySelectorAll<HTMLButtonElement>('.tab'))) {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
      document.querySelectorAll('.panel').forEach((p) => p.classList.add('hidden'));
      btn.classList.add('active');
      const tabName = btn.dataset.tab;
      if (tabName) {
        qs<HTMLElement>(`tab-${tabName}`).classList.remove('hidden');
      }
    });
  }

  qs<HTMLSelectElement>('ns-filter').addEventListener('change', (ev) => {
    selectedNamespace = (ev.target as HTMLSelectElement).value;
    void refreshAll();
  });

  qs<HTMLButtonElement>('refresh-btn').addEventListener('click', () => void refreshAll());

  qs<HTMLButtonElement>('gen-pair-btn').addEventListener('click', async () => {
    const res = await api<{ code: string; expires_at: number }>('/v1/pair/code', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    showBanner(`Brave Pairing Code: ${res.code} (expires ${new Date(res.expires_at).toLocaleTimeString()})`);
  });

  qs<HTMLInputElement>('mem-search-input').addEventListener('input', async (ev) => {
    const q = (ev.target as HTMLInputElement).value.trim();
    if (!q) {
      await refreshAll();
      return;
    }
    const res = await api<{ memories: Array<{ id: string; namespace: string; kind: string; content: string; status?: string; pinned?: boolean; updated_at: number }> }>(
      '/v1/context/search',
      {
        method: 'POST',
        body: JSON.stringify({
          query: q,
          namespace: selectedNamespace || undefined,
          limit: 8,
        }),
      },
    );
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
  });

  qs<HTMLFormElement>('retention-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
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
    showBanner('Retention settings saved.');
  });

  qs<HTMLButtonElement>('prune-btn').addEventListener('click', async () => {
    const res = await api<{ pruned_sessions: number; pruned_memories: number }>('/v1/retention/prune', {
      method: 'POST',
      body: JSON.stringify({ namespace: selectedNamespace || undefined }),
    });
    showBanner(`Pruned ${res.pruned_sessions} expired session(s) and archived ${res.pruned_memories} memory(ies).`);
    await refreshAll();
  });

  void refreshAll();
});
