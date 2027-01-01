import fs from 'node:fs';
import path from 'node:path';
import {
  normalizeNamespace,
  redactSecrets,
  resolveFoxholeConfig,
  truncateText,
  type FoxholeConfig,
} from '@foxhole-ctx/core';

export interface OpenCodeSessionHookPayload {
  sessionID: string;
  system: string[];
  model?: unknown;
  messages?: unknown[];
  options?: Record<string, unknown>;
  tools?: Record<string, unknown>;
}

export interface OpenCodeToolAfterPayload {
  tool: string;
  sessionID: string;
  agent?: string;
  messageID?: string;
  id: string;
  input?: Record<string, unknown>;
  status: 'completed' | 'error';
  result?: { output?: string; metadata?: Record<string, unknown> };
  error?: unknown;
}

export interface OpenCodeEventPayload {
  type: string;
  data?: Record<string, unknown>;
  properties?: Record<string, unknown>;
}

export interface OpenCodePluginApi {
  location?: {
    directory?: string;
    worktree?: string;
  };
  options?: Record<string, unknown>;
  session: {
    hook(
      name: 'context' | 'compaction' | 'generate',
      handler: (payload: OpenCodeSessionHookPayload) => Promise<void> | void,
    ): Promise<{ dispose(): Promise<void> }>;
  };
  tool: {
    hook(
      name: 'execute.after' | 'execute.before',
      handler: (payload: OpenCodeToolAfterPayload) => Promise<void> | void,
    ): Promise<{ dispose(): Promise<void> }>;
  };
  event: {
    subscribe(opts: { types?: string[] }): AsyncIterable<OpenCodeEventPayload>;
  };
}

export interface OpenCodeAdapterOptions {
  config?: FoxholeConfig;
  maxContextChars?: number;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface SessionTracker {
  namespace: string;
  changedFiles: Set<string>;
  errors: string[];
  lastSummary?: string;
  contextInjected: boolean;
}

/**
 * OpenCode v2.4.5 plugin runtime adapter connecting OpenCode lifecycle hooks to
 * the loopback Foxhole Context Daemon with fail-open behavior.
 */
export class FoxholeOpenCodeBridge {
  private readonly config: FoxholeConfig;
  private readonly maxContextChars: number;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly sessionState = new Map<string, SessionTracker>();
  private cachedNamespace: { dir: string; namespace: string; fetchedAt: number } | null = null;
  private cachedPack: { namespace: string; markdown: string; fetchedAt: number } | null = null;

  constructor(options: OpenCodeAdapterOptions = {}) {
    this.config = options.config ?? resolveFoxholeConfig();
    this.maxContextChars = options.maxContextChars ?? 6000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 900;
  }

  private readToken(): string | null {
    try {
      if (!fs.existsSync(this.config.localTokenPath)) {
        return null;
      }
      const token = fs.readFileSync(this.config.localTokenPath, 'utf8').trim();
      return token.length >= 32 ? token : null;
    } catch {
      return null;
    }
  }

  private async requestDaemon<T>(method: string, route: string, body?: unknown): Promise<T | null> {
    const token = this.readToken();
    if (!token) {
      return null;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(`http://${this.config.host}:${this.config.port}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });
      if (!res.ok) {
        return null;
      }
      return (await res.json()) as T;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Resolves and caches the project namespace for the active workspace directory. */
  public async resolveNamespace(directory: string): Promise<string> {
    const resolvedDir = path.resolve(directory || process.cwd());
    const now = Date.now();
    if (
      this.cachedNamespace &&
      this.cachedNamespace.dir === resolvedDir &&
      now - this.cachedNamespace.fetchedAt < 30_000
    ) {
      return this.cachedNamespace.namespace;
    }

    const remote = await this.requestDaemon<{ project?: { namespace: string } }>(
      'POST',
      '/v1/projects/resolve',
      { root_path: resolvedDir },
    );
    const namespace =
      remote?.project?.namespace ?? normalizeNamespace(path.basename(resolvedDir));
    this.cachedNamespace = { dir: resolvedDir, namespace, fetchedAt: now };
    return namespace;
  }

  /** Fetches a bounded Foxhole context pack (cached briefly to avoid per-step latency). */
  public async fetchContextMarkdown(namespace: string): Promise<string | null> {
    const now = Date.now();
    if (
      this.cachedPack &&
      this.cachedPack.namespace === namespace &&
      now - this.cachedPack.fetchedAt < 10_000
    ) {
      return this.cachedPack.markdown;
    }

    const pack = await this.requestDaemon<{ markdown?: string }>(
      'GET',
      `/v1/context/${encodeURIComponent(namespace)}?mode=pack&max_chars=${this.maxContextChars}`,
    );
    if (!pack?.markdown) {
      return null;
    }
    this.cachedPack = { namespace, markdown: pack.markdown, fetchedAt: now };
    return pack.markdown;
  }

  private getOrCreateTracker(sessionID: string, namespace: string): SessionTracker {
    const existing = this.sessionState.get(sessionID);
    if (existing) {
      return existing;
    }
    const created: SessionTracker = {
      namespace,
      changedFiles: new Set<string>(),
      errors: [],
      contextInjected: false,
    };
    this.sessionState.set(sessionID, created);
    return created;
  }

  /** Injects bounded project context into OpenCode system prompt during context & compaction hooks. */
  public async handleContextHook(
    payload: OpenCodeSessionHookPayload,
    directory: string,
  ): Promise<void> {
    if (!Array.isArray(payload.system)) {
      return;
    }
    if (payload.system.some((entry) => typeof entry === 'string' && entry.includes('# FOXHOLE CONTEXT'))) {
      return;
    }
    const namespace = await this.resolveNamespace(directory);
    this.getOrCreateTracker(payload.sessionID, namespace);
    const markdown = await this.fetchContextMarkdown(namespace);
    if (!markdown) {
      return;
    }
    payload.system.push(markdown);
    const tracker = this.sessionState.get(payload.sessionID);
    if (tracker) {
      tracker.contextInjected = true;
    }
  }

  /** Records verified file changes, command results, and errors from OpenCode tool completions. */
  public async handleToolAfterHook(
    payload: OpenCodeToolAfterPayload,
    directory: string,
  ): Promise<void> {
    const namespace = await this.resolveNamespace(directory);
    const tracker = this.getOrCreateTracker(payload.sessionID, namespace);

    const filePath = extractFilePathFromArgs(payload.input);
    const isFileTool = /edit|write|patch|create|delete|move/i.test(payload.tool);

    if (payload.status === 'error') {
      const errText = redactSecrets(formatUnknownError(payload.error)).redacted;
      const summary = truncateText(`OpenCode tool ${payload.tool} failed: ${errText}`, 400);
      tracker.errors.push(summary);
      await this.requestDaemon('POST', '/v1/events', {
        namespace,
        session_id: payload.sessionID,
        agent: `opencode:${payload.agent ?? 'agent'}`,
        event_type: 'error',
        summary,
        payload: { tool: payload.tool, file: filePath ?? null },
        idempotency_key: `oc:tool:${payload.sessionID}:${payload.id}:err`,
      });
      return;
    }

    if (isFileTool && filePath) {
      tracker.changedFiles.add(filePath);
      await this.requestDaemon('POST', '/v1/events', {
        namespace,
        session_id: payload.sessionID,
        agent: `opencode:${payload.agent ?? 'agent'}`,
        event_type: 'file_changed',
        summary: `Modified ${filePath} via ${payload.tool}`,
        payload: { tool: payload.tool, file: filePath },
        idempotency_key: `oc:tool:${payload.sessionID}:${payload.id}:file`,
      });
      this.cachedPack = null;
      return;
    }

    if (/bash|shell|exec|command|terminal/i.test(payload.tool)) {
      const cmd = typeof payload.input?.command === 'string' ? redactSecrets(payload.input.command).redacted : payload.tool;
      await this.requestDaemon('POST', '/v1/events', {
        namespace,
        session_id: payload.sessionID,
        agent: `opencode:${payload.agent ?? 'agent'}`,
        event_type: 'command_result',
        summary: truncateText(`Executed command: ${cmd}`, 320),
        payload: { tool: payload.tool, status: payload.status },
        idempotency_key: `oc:tool:${payload.sessionID}:${payload.id}:cmd`,
      });
    }
  }

  /** Processes subscribed OpenCode lifecycle events and persists session-end handoffs. */
  public async handleLifecycleEvent(
    event: OpenCodeEventPayload,
    directory: string,
  ): Promise<void> {
    const namespace = await this.resolveNamespace(directory);
    const props = (event.data ?? event.properties ?? {}) as Record<string, unknown>;
    const sessionID =
      typeof props.sessionID === 'string'
        ? props.sessionID
        : typeof props.id === 'string'
          ? props.id
          : 'opencode-default';

    if (event.type === 'session.created') {
      this.getOrCreateTracker(sessionID, namespace);
      await this.requestDaemon('POST', '/v1/events', {
        namespace,
        session_id: sessionID,
        agent: 'opencode',
        event_type: 'session_started',
        summary: `OpenCode session started in ${namespace}`,
        payload: { directory },
        idempotency_key: `oc:ses:${sessionID}:started`,
      });
      return;
    }

    if (event.type === 'file.edited' && typeof props.file === 'string') {
      const tracker = this.getOrCreateTracker(sessionID, namespace);
      tracker.changedFiles.add(props.file);
      await this.requestDaemon('POST', '/v1/events', {
        namespace,
        session_id: sessionID,
        agent: 'opencode',
        event_type: 'file_changed',
        summary: `Edited ${props.file}`,
        payload: { file: props.file },
        idempotency_key: `oc:file:${sessionID}:${props.file}:${Math.floor(Date.now() / 5000)}`,
      });
      this.cachedPack = null;
      return;
    }

    if (
      event.type === 'session.execution.succeeded' ||
      event.type === 'session.execution.failed' ||
      event.type === 'session.execution.interrupted' ||
      event.type === 'session.deleted'
    ) {
      const tracker = this.getOrCreateTracker(sessionID, namespace);
      const changed = Array.from(tracker.changedFiles).slice(0, 20);
      const errors = tracker.errors.slice(-5);
      const statusLabel = event.type.replace('session.', '');
      const summary =
        changed.length > 0
          ? `OpenCode ${statusLabel} (${changed.length} file(s) changed)`
          : `OpenCode ${statusLabel} in ${namespace}`;

      await this.requestDaemon('POST', '/v1/handoffs', {
        namespace,
        summary,
        next_steps:
          errors.length > 0
            ? ['Investigate recorded tool errors', 'Verify updated files and tests']
            : ['Review latest OpenCode changes and continue next task'],
        open_files: changed,
        blockers: errors,
        source: 'opencode',
        session_id: sessionID,
        idempotency_key: `oc:handoff:${sessionID}:${event.type}:${changed.length}:${errors.length}`,
      });
      this.cachedPack = null;
      if (event.type === 'session.deleted') {
        this.sessionState.delete(sessionID);
      }
    }
  }

  /** Wires hooks and event subscriptions into OpenCode v2.4.5's setup(api) plugin interface. */
  public async attachToOpenCode(api: OpenCodePluginApi): Promise<() => Promise<void>> {
    const directory = api.location?.worktree || api.location?.directory || process.cwd();
    const disposers: Array<{ dispose(): Promise<void> }> = [];
    let closed = false;

    disposers.push(
      await api.session.hook('context', async (payload) => {
        await this.handleContextHook(payload, directory);
      }),
    );

    disposers.push(
      await api.session.hook('compaction', async (payload) => {
        await this.handleContextHook(payload, directory);
      }),
    );

    disposers.push(
      await api.tool.hook('execute.after', async (payload) => {
        await this.handleToolAfterHook(payload, directory);
      }),
    );

    const stream = api.event.subscribe({
      types: [
        'session.created',
        'session.execution.succeeded',
        'session.execution.failed',
        'session.execution.interrupted',
        'session.deleted',
      ],
    });

    void (async () => {
      try {
        for await (const ev of stream) {
          if (closed) break;
          await this.handleLifecycleEvent(ev, directory);
        }
      } catch {
        // Fail open: background event stream failure must never destabilize OpenCode.
      }
    })();

    return async () => {
      closed = true;
      for (const d of disposers) {
        try {
          await d.dispose();
        } catch {
          // ignore disposal error on shutdown
        }
      }
    };
  }
}

/** Creates the OpenCode v2.4.5 plugin definition exporting { id, setup }. */
export function createOpenCodePlugin(options: OpenCodeAdapterOptions = {}) {
  return {
    id: 'foxhole-ctx',
    async setup(api: OpenCodePluginApi) {
      const bridge = new FoxholeOpenCodeBridge(options);
      return bridge.attachToOpenCode(api);
    },
  };
}

function extractFilePathFromArgs(input?: Record<string, unknown>): string | undefined {
  if (!input) return undefined;
  for (const key of ['filePath', 'file_path', 'path', 'Path', 'target_file', 'TargetFile']) {
    const val = input[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

function formatUnknownError(err: unknown): string {
  if (!err) return 'unknown error';
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  if (typeof err === 'object' && 'message' in err) {
    return String((err as { message: unknown }).message);
  }
  return JSON.stringify(err);
}
