export interface ExtensionState {
  daemonUrl: string;
  token: string | null;
  clientId: string | null;
  lastNamespace: string;
  capturedKeysBySession: Record<string, string[]>;
}

const DEFAULT_DAEMON_URL = 'http://127.0.0.1:4777';

async function loadState(): Promise<ExtensionState> {
  const stored = await chrome.storage.local.get([
    'daemonUrl',
    'token',
    'clientId',
    'lastNamespace',
    'capturedKeysBySession',
  ]);
  return {
    daemonUrl: typeof stored.daemonUrl === 'string' ? stored.daemonUrl : DEFAULT_DAEMON_URL,
    token: typeof stored.token === 'string' ? stored.token : null,
    clientId: typeof stored.clientId === 'string' ? stored.clientId : null,
    lastNamespace: typeof stored.lastNamespace === 'string' ? stored.lastNamespace : 'global',
    capturedKeysBySession:
      stored.capturedKeysBySession && typeof stored.capturedKeysBySession === 'object'
        ? (stored.capturedKeysBySession as Record<string, string[]>)
        : {},
  };
}

async function daemonFetch<T>(
  state: ExtensionState,
  route: string,
  init: RequestInit = {},
): Promise<T> {
  const headers = new Headers(init.headers ?? {});
  if (state.token) {
    headers.set('Authorization', `Bearer ${state.token}`);
  }
  if (init.body !== undefined) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(`${state.daemonUrl}${route}`, { ...init, headers });
  const text = await res.text();
  let json: unknown = {};
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    json = {};
  }
  if (!res.ok) {
    const errObj = json as { error?: { message?: string } };
    throw new Error(errObj.error?.message ?? `Daemon returned HTTP ${res.status}`);
  }
  return json as T;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg !== 'object') {
    return false;
  }

  (async () => {
    const state = await loadState();

    if (msg.type === 'BG_GET_STATUS') {
      let daemonReachable = false;
      try {
        const health = await daemonFetch<{ ok: boolean }>(state, '/v1/health');
        daemonReachable = Boolean(health.ok);
      } catch {
        daemonReachable = false;
      }

      let projects: Array<{ namespace: string; name: string }> = [
        { namespace: 'global', name: 'Global' },
      ];
      let authValid = false;
      if (daemonReachable && state.token) {
        try {
          const data = await daemonFetch<{ projects: Array<{ namespace: string; name: string }> }>(
            state,
            '/v1/projects',
          );
          projects = data.projects;
          authValid = true;
        } catch {
          authValid = false;
        }
      }

      return {
        ok: true,
        daemonUrl: state.daemonUrl,
        daemonReachable,
        paired: Boolean(state.token) && (!daemonReachable || authValid),
        hasStoredToken: Boolean(state.token),
        lastNamespace: state.lastNamespace,
        projects,
      };
    }

    if (msg.type === 'BG_PAIR') {
      const code = String(msg.code ?? '').trim();
      if (!code) {
        throw new Error('Pairing code is required.');
      }
      const res = await daemonFetch<{ token: string; client_id: string }>(state, '/v1/pair', {
        method: 'POST',
        body: JSON.stringify({
          code,
          client_name: 'brave-extension',
          extension_id: chrome.runtime.id,
        }),
      });
      await chrome.storage.local.set({ token: res.token, clientId: res.client_id });
      return { ok: true, clientId: res.client_id };
    }

    if (msg.type === 'BG_UNPAIR') {
      await chrome.storage.local.remove(['token', 'clientId']);
      return { ok: true };
    }

    if (msg.type === 'BG_SET_NAMESPACE') {
      const ns = String(msg.namespace ?? 'global').trim() || 'global';
      await chrome.storage.local.set({ lastNamespace: ns });
      return { ok: true, namespace: ns };
    }

    if (msg.type === 'BG_CREATE_PROJECT') {
      const name = String(msg.name ?? '').trim();
      if (!name) {
        throw new Error('Project name is required.');
      }
      const data = await daemonFetch<{ project: { namespace: string; name: string } }>(
        state,
        '/v1/projects',
        {
          method: 'POST',
          body: JSON.stringify({ name }),
        },
      );
      await chrome.storage.local.set({ lastNamespace: data.project.namespace });
      return { ok: true, project: data.project };
    }

    if (msg.type === 'BG_CAPTURE_SESSION') {
      const namespace = String(msg.namespace ?? state.lastNamespace ?? 'global').trim() || 'global';
      const metadata = msg.metadata as {
        sourceApp: 'chatgpt' | 'claude' | 'gemini';
        sourceSessionId?: string;
        title?: string;
        url: string;
        adapterVersion: string;
      };
      const allMessages = msg.messages as Array<{
        key: string;
        role: 'user' | 'assistant' | 'system' | 'tool' | 'unknown';
        text: string;
        sequence: number;
      }>;

      const sessionKey = metadata.sourceSessionId ?? metadata.url;
      const previouslyCaptured = new Set(state.capturedKeysBySession[sessionKey] ?? []);
      const newMessages = allMessages.filter((m) => !previouslyCaptured.has(m.key));

      if (newMessages.length === 0) {
        return {
          ok: true,
          status: 'up_to_date',
          messages_added: 0,
          extracted_count: 0,
        };
      }

      const result = await daemonFetch<{
        session_id: string;
        status: string;
        messages_added: number;
        extracted_memory_ids: string[];
      }>(state, '/v1/sessions/import', {
        method: 'POST',
        body: JSON.stringify({
          namespace,
          source_app: metadata.sourceApp,
          source_session_id: metadata.sourceSessionId ?? `url:${metadata.url}`,
          title: metadata.title,
          url: metadata.url,
          capture_method: 'extension',
          messages: newMessages.map((m) => ({
            sequence: m.sequence,
            role: m.role,
            content: m.text,
            metadata: { key: m.key },
          })),
          metadata: { adapter_version: metadata.adapterVersion },
          extract_memories: true,
        }),
      });

      const updatedKeys = Array.from(new Set([...previouslyCaptured, ...newMessages.map((m) => m.key)]));
      const nextMap = { ...state.capturedKeysBySession, [sessionKey]: updatedKeys };
      await chrome.storage.local.set({ capturedKeysBySession: nextMap, lastNamespace: namespace });

      return {
        ok: true,
        session_id: result.session_id,
        status: result.status,
        messages_added: result.messages_added,
        extracted_count: result.extracted_memory_ids.length,
      };
    }

    if (msg.type === 'BG_FETCH_PACK') {
      const namespace = String(msg.namespace ?? state.lastNamespace ?? 'global').trim() || 'global';
      const query = typeof msg.query === 'string' && msg.query.trim() ? msg.query.trim() : undefined;
      const qs = new URLSearchParams({ mode: 'pack', max_chars: '8000' });
      if (query) qs.set('query', query);
      const pack = await daemonFetch<{ markdown: string; total_chars: number; truncated: boolean }>(
        state,
        `/v1/context/${encodeURIComponent(namespace)}?${qs.toString()}`,
      );
      return { ok: true, pack };
    }

    return { ok: false, error: 'Unknown background action.' };
  })()
    .then((res) => sendResponse(res))
    .catch((err: unknown) => {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : 'Background operation failed.',
      });
    });

  return true;
});
