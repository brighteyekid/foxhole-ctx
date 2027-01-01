export interface ExtensionState {
  daemonUrl: string;
  token: string | null;
  clientId: string | null;
  lastNamespace: string;
  capturedKeysBySession: Record<string, string[]>;
}

const DEFAULT_DAEMON_URL = 'http://127.0.0.1:4777';
const LOOPBACK_URL = /^http:\/\/127\.0\.0\.1:\d{1,5}$/;
const SOURCE_APPS = ['chatgpt', 'claude', 'gemini'];
const ROLES = ['user', 'assistant', 'system', 'tool', 'unknown'];
const MAX_MESSAGE_CHARS = 32_000;
const MAX_BATCH_MESSAGES = 200;
const MAX_BATCH_CHARS = 400_000;
const MAX_TRACKED_SESSIONS = 200;

interface CaptureMessage {
  key: string;
  role: string;
  text: string;
  sequence: number;
}

interface CaptureMetadata {
  sourceApp: string;
  sourceSessionId?: string;
  title?: string;
  url: string;
  adapterVersion: string;
}

// Content scripts can read storage.local by default, and a compromised chat page must not reach the token.
void chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => undefined);

const isOptionalString = (value: unknown): value is string | undefined =>
  value === undefined || typeof value === 'string';

function parseCaptureMetadata(raw: unknown): CaptureMetadata {
  const m = raw as CaptureMetadata | null;
  if (
    !m ||
    typeof m !== 'object' ||
    !SOURCE_APPS.includes(m.sourceApp) ||
    typeof m.url !== 'string' ||
    !m.url.startsWith('https://') ||
    typeof m.adapterVersion !== 'string' ||
    !isOptionalString(m.sourceSessionId) ||
    !isOptionalString(m.title)
  ) {
    throw new Error('Captured page metadata is invalid.');
  }
  return m;
}

function parseCaptureMessages(raw: unknown): CaptureMessage[] {
  const valid =
    Array.isArray(raw) &&
    raw.every(
      (m) =>
        m &&
        typeof m.key === 'string' &&
        typeof m.text === 'string' &&
        m.text.length > 0 &&
        ROLES.includes(m.role) &&
        Number.isInteger(m.sequence) &&
        m.sequence >= 0,
    );
  if (!valid) {
    throw new Error('Captured messages are invalid.');
  }
  return raw;
}

/** Splits a long conversation to fit the daemon's per-request message and size limits. */
function toBatches(messages: CaptureMessage[]): CaptureMessage[][] {
  const batches: CaptureMessage[][] = [];
  let size = 0;
  for (const message of messages) {
    const length = Math.min(message.text.length, MAX_MESSAGE_CHARS);
    const current = batches[batches.length - 1];
    if (!current || current.length >= MAX_BATCH_MESSAGES || size + length > MAX_BATCH_CHARS) {
      batches.push([message]);
      size = length;
    } else {
      current.push(message);
      size += length;
    }
  }
  return batches;
}

async function loadState(): Promise<ExtensionState> {
  const stored = await chrome.storage.local.get([
    'daemonUrl',
    'token',
    'clientId',
    'lastNamespace',
    'capturedKeysBySession',
  ]);
  return {
    daemonUrl: typeof stored.daemonUrl === 'string' && LOOPBACK_URL.test(stored.daemonUrl) ? stored.daemonUrl : DEFAULT_DAEMON_URL,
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
  let res: Response;
  let text: string;
  try {
    res = await fetch(`${state.daemonUrl}${route}`, { ...init, headers, signal: AbortSignal.timeout(10_000) });
    text = await res.text();
  } catch {
    throw new Error('Foxhole daemon is offline. Start it with "ctx daemon start".');
  }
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

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // Only this extension's own pages may drive the daemon. Content scripts share its id but not its URL.
  const isOwnPage = sender.id === chrome.runtime.id && sender.url?.startsWith(chrome.runtime.getURL(''));
  if (!isOwnPage || !msg || typeof msg !== 'object') {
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
      // Best effort: the local token is removed even when the daemon is offline.
      await daemonFetch(state, '/v1/unpair', { method: 'POST', body: '{}' }).catch(() => undefined);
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
      const metadata = parseCaptureMetadata(msg.metadata);
      const allMessages = parseCaptureMessages(msg.messages);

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

      let sessionId = '';
      let messagesAdded = 0;
      let extractedCount = 0;
      for (const batch of toBatches(newMessages)) {
        const result = await daemonFetch<{
          session_id: string;
          messages_added: number;
          extracted_memory_ids: string[];
        }>(state, '/v1/sessions/import', {
          method: 'POST',
          body: JSON.stringify({
            namespace,
            source_app: metadata.sourceApp,
            source_session_id: (metadata.sourceSessionId ?? `url:${metadata.url}`).slice(0, 256),
            title: metadata.title?.slice(0, 300),
            url: metadata.url.slice(0, 2048),
            capture_method: 'extension',
            messages: batch.map((m) => ({
              sequence: m.sequence,
              role: m.role,
              content: m.text.slice(0, MAX_MESSAGE_CHARS),
              metadata: { key: m.key },
            })),
            metadata: { adapter_version: metadata.adapterVersion },
            extract_memories: true,
          }),
        });
        sessionId = result.session_id;
        messagesAdded += result.messages_added;
        extractedCount += result.extracted_memory_ids.length;
        for (const m of batch) previouslyCaptured.add(m.key);

        // Saved after every batch, so a failure part-way through does not resend what already arrived.
        const { [sessionKey]: _previous, ...others } = state.capturedKeysBySession;
        const nextMap = Object.fromEntries([
          ...Object.entries(others).slice(-(MAX_TRACKED_SESSIONS - 1)),
          [sessionKey, Array.from(previouslyCaptured)],
        ]);
        await chrome.storage.local.set({ capturedKeysBySession: nextMap, lastNamespace: namespace });
      }

      return {
        ok: true,
        session_id: sessionId,
        status: 'captured',
        messages_added: messagesAdded,
        extracted_count: extractedCount,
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
