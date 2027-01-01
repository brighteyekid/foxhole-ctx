import fs from 'node:fs';
import path from 'node:path';
import {
  ensurePrivateDir,
  normalizeNamespace,
  redactSecrets,
  redactUnknown,
  resolveFoxholeConfig,
  truncateText,
  writePrivateFile,
  type AgentEventType,
  type FoxholeConfig,
} from '@foxhole-ctx/core';

export interface AgentSessionContext {
  conversationId: string;
  agentId: string;
  workspacePath: string;
  query?: string;
}

export interface AgentLifecycleEvent {
  conversationId: string;
  agentId: string;
  workspacePath: string;
  eventType: AgentEventType;
  summary: string;
  payload?: Record<string, unknown>;
  idempotencyKey?: string;
}

export interface AgentContextAdapter {
  onSessionStart(context: AgentSessionContext): Promise<string | null>;
  onEvent(event: AgentLifecycleEvent): Promise<void>;
  onCheckpoint?(context: AgentSessionContext): Promise<void>;
  onSessionEnd(context: AgentSessionContext): Promise<void>;
}

interface QueuedRequest {
  method: string;
  route: string;
  body: unknown;
  queuedAt: number;
}

interface AgySessionMemory {
  files: string[];
  errors: string[];
}

export interface AgyAdapterOptions {
  config?: FoxholeConfig;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxContextChars?: number;
}

/**
 * AGY harness adapter implementing AgentContextAdapter with local retry queuing,
 * parallel-agent session scoping, and strict fail-open reliability.
 */
export class FoxholeAgyAdapter implements AgentContextAdapter {
  private readonly config: FoxholeConfig;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly maxContextChars: number;
  private readonly queueFilePath: string;
  private readonly sessionStatePath: string;

  constructor(options: AgyAdapterOptions = {}) {
    this.config = options.config ?? resolveFoxholeConfig();
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 900;
    this.maxContextChars = options.maxContextChars ?? 6000;
    this.queueFilePath = path.join(this.config.homeDir, 'agy-retry-queue.json');
    this.sessionStatePath = path.join(this.config.homeDir, 'agy-session-state.json');
  }

  private readLocalToken(): string | null {
    try {
      if (!fs.existsSync(this.config.localTokenPath)) return null;
      const token = fs.readFileSync(this.config.localTokenPath, 'utf8').trim();
      return token.length >= 32 ? token : null;
    } catch {
      return null;
    }
  }

  private async requestDaemon<T>(method: string, route: string, body?: unknown): Promise<T | null> {
    return (await this.sendToDaemon<T>(method, route, body)).data;
  }

  /** `rejected` means the daemon refused the request itself, so sending it again can never succeed. */
  private async sendToDaemon<T>(
    method: string,
    route: string,
    body?: unknown,
  ): Promise<{ data: T | null; rejected: boolean }> {
    const token = this.readLocalToken();
    if (!token) {
      return { data: null, rejected: false };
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
        return { data: null, rejected: res.status === 400 || res.status === 403 || res.status === 413 };
      }
      return { data: (await res.json()) as T, rejected: false };
    } catch {
      return { data: null, rejected: false };
    } finally {
      clearTimeout(timer);
    }
  }

  private async postOrQueue(route: string, body: unknown): Promise<boolean> {
    const { data, rejected } = await this.sendToDaemon('POST', route, body);
    if (data !== null || rejected) {
      return data !== null;
    }
    this.enqueueRetry({ method: 'POST', route, body, queuedAt: Date.now() });
    return false;
  }

  /** Flushes any queued AGY events/handoffs that previously failed while daemon was offline. */
  public async flushRetryQueue(): Promise<number> {
    const queue = this.loadQueue();
    if (queue.length === 0) return 0;

    const remaining: QueuedRequest[] = [];
    let flushed = 0;

    for (let i = 0; i < queue.length; i++) {
      const item = queue[i]!;
      const { data, rejected } = await this.sendToDaemon(item.method, item.route, item.body);
      if (data !== null) {
        flushed++;
      } else if (!rejected) {
        remaining.push(...queue.slice(i));
        break;
      }
    }

    this.saveQueue(remaining);
    return flushed;
  }

  public async resolveNamespace(workspacePath: string): Promise<string> {
    const resolved = path.resolve(workspacePath || process.cwd());
    const res = await this.requestDaemon<{ project?: { namespace: string } }>(
      'POST',
      '/v1/projects/resolve',
      { root_path: resolved },
    );
    if (res?.project?.namespace) {
      return res.project.namespace;
    }
    return normalizeNamespace(path.basename(resolved));
  }

  public async onSessionStart(context: AgentSessionContext): Promise<string | null> {
    await this.flushRetryQueue();
    const namespace = await this.resolveNamespace(context.workspacePath);

    await this.postOrQueue('/v1/events', {
      namespace,
      session_id: context.conversationId,
      agent: context.agentId,
      event_type: 'session_started',
      summary: `AGY session started (${context.agentId}) in ${namespace}`,
      payload: { workspace: context.workspacePath },
      idempotency_key: `agy:${context.conversationId}:start`,
    });

    const params = new URLSearchParams({ mode: 'pack', max_chars: String(this.maxContextChars) });
    if (context.query) {
      params.set('query', context.query);
    }
    const pack = await this.requestDaemon<{ markdown?: string }>(
      'GET',
      `/v1/context/${encodeURIComponent(namespace)}?${params.toString()}`,
    );
    return pack?.markdown ?? null;
  }

  public async onEvent(event: AgentLifecycleEvent): Promise<void> {
    const namespace = await this.resolveNamespace(event.workspacePath);
    if (event.eventType === 'file_changed' && typeof event.payload?.file === 'string') {
      this.trackSessionFile(event.conversationId, event.payload.file);
    }
    if (event.eventType === 'error') {
      this.trackSessionError(event.conversationId, event.summary);
    }

    await this.postOrQueue('/v1/events', {
      namespace,
      session_id: event.conversationId,
      agent: event.agentId,
      event_type: event.eventType,
      summary: truncateText(redactSecrets(event.summary).redacted, 1500),
      payload: event.payload ?? {},
      idempotency_key: event.idempotencyKey,
    });
  }

  public async onCheckpoint(context: AgentSessionContext): Promise<void> {
    await this.persistHandoff(context, 'checkpoint');
  }

  public async onSessionEnd(context: AgentSessionContext): Promise<void> {
    await this.persistHandoff(context, 'stop');
    await this.flushRetryQueue();
  }

  private async persistHandoff(context: AgentSessionContext, phase: 'checkpoint' | 'stop'): Promise<void> {
    const namespace = await this.resolveNamespace(context.workspacePath);
    const state = this.getSessionMemory(context.conversationId);
    const files = state.files.slice(0, 20);
    const errors = state.errors.slice(-5);

    const summary =
      files.length > 0
        ? `AGY (${context.agentId}) ${phase} in ${namespace}: updated ${files.length} file(s).`
        : `AGY (${context.agentId}) ${phase} in ${namespace}.`;

    await this.postOrQueue('/v1/handoffs', {
      namespace,
      summary,
      next_steps:
        errors.length > 0
          ? ['Review recorded AGY errors', 'Continue remaining tasks']
          : ['Review AGY modifications and run verification checks'],
      open_files: files,
      blockers: errors,
      source: context.agentId,
      session_id: context.conversationId,
      idempotency_key: `agy:${context.conversationId}:${context.agentId}:${phase}:${files.length}:${errors.length}`,
    });
  }

  private enqueueRetry(item: QueuedRequest): void {
    const current = this.loadQueue();
    current.push({ ...item, body: redactUnknown(item.body) });
    this.saveQueue(current.slice(-100));
  }

  private loadQueue(): QueuedRequest[] {
    try {
      if (!fs.existsSync(this.queueFilePath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.queueFilePath, 'utf8'));
      return Array.isArray(parsed) ? (parsed as QueuedRequest[]) : [];
    } catch {
      return [];
    }
  }

  private saveQueue(queue: QueuedRequest[]): void {
    try {
      ensurePrivateDir(path.dirname(this.queueFilePath));
      writePrivateFile(this.queueFilePath, JSON.stringify(queue, null, 2));
    } catch {
      // fail open
    }
  }

  private loadSessionMap(): Record<string, AgySessionMemory> {
    try {
      if (!fs.existsSync(this.sessionStatePath)) return {};
      const parsed = JSON.parse(fs.readFileSync(this.sessionStatePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, AgySessionMemory>) : {};
    } catch {
      return {};
    }
  }

  private saveSessionMap(map: Record<string, AgySessionMemory>): void {
    try {
      ensurePrivateDir(path.dirname(this.sessionStatePath));
      const keys = Object.keys(map).slice(-30);
      const trimmed: Record<string, AgySessionMemory> = {};
      for (const k of keys) trimmed[k] = map[k]!;
      writePrivateFile(this.sessionStatePath, JSON.stringify(redactUnknown(trimmed), null, 2));
    } catch {
      // fail open
    }
  }

  private getSessionMemory(conversationId: string): AgySessionMemory {
    const map = this.loadSessionMap();
    return map[conversationId] ?? { files: [], errors: [] };
  }

  private trackSessionFile(conversationId: string, filePath: string): void {
    const map = this.loadSessionMap();
    const cur = map[conversationId] ?? { files: [], errors: [] };
    if (!cur.files.includes(filePath)) {
      cur.files.push(filePath);
    }
    map[conversationId] = cur;
    this.saveSessionMap(map);
  }

  private trackSessionError(conversationId: string, errSummary: string): void {
    const map = this.loadSessionMap();
    const cur = map[conversationId] ?? { files: [], errors: [] };
    cur.errors.push(errSummary);
    map[conversationId] = cur;
    this.saveSessionMap(map);
  }
}
