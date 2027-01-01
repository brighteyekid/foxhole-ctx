import fs from 'node:fs';
import {
  FoxholeError,
  resolveFoxholeConfig,
  type AgentEventInputSchema,
  type ContextPackResult,
  type FoxholeConfig,
  type FoxholeErrorCode,
  type HandoffInputSchema,
  type MemoryFeedbackSchema,
  type MemoryRecord,
  type MemoryWriteSchema,
  type SearchHit,
  type SearchInputSchema,
  type SessionImportSchema,
} from '@foxhole-ctx/core';
import { buildBrief, buildContextPack } from '@foxhole-ctx/retrieval';
import { FoxholeStore, type MemoryWriteResult, type SessionImportResult } from '@foxhole-ctx/storage';
import type { z } from 'zod';

type SessionImportInput = z.infer<typeof SessionImportSchema>;
type MemoryWriteInput = z.infer<typeof MemoryWriteSchema>;
type MemoryFeedbackInput = z.infer<typeof MemoryFeedbackSchema>;
type AgentEventInput = z.infer<typeof AgentEventInputSchema>;
type HandoffInput = z.infer<typeof HandoffInputSchema>;
type SearchInput = z.infer<typeof SearchInputSchema>;

/**
 * Unified backend client for MCP and CLI: routes via the live loopback daemon when
 * using the default database and falls back cleanly to direct SQLite WAL access when
 * FOXHOLE_CTX_DB is explicitly overridden (isolated tests) or the daemon is offline.
 */
export class FoxholeBackendClient {
  public readonly config: FoxholeConfig;
  private directStore: FoxholeStore | null = null;

  constructor(config: FoxholeConfig = resolveFoxholeConfig()) {
    this.config = config;
  }

  public close(): void {
    if (this.directStore) {
      this.directStore.close();
      this.directStore = null;
    }
  }

  public getStoreDirect(): FoxholeStore {
    if (!this.directStore) {
      this.directStore = new FoxholeStore(this.config.dbPath);
    }
    return this.directStore;
  }

  private getDaemonBaseUrl(): string {
    return `http://${this.config.host}:${this.config.port}`;
  }

  private readLocalAuthToken(): string | null {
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

  /**
   * Calls the daemon, or returns null when the caller should use SQLite directly. A write that reached the
   * daemon but got no answer is an error, because repeating it directly could store it twice.
   */
  public async requestDaemon<T>(
    method: string,
    route: string,
    body?: unknown,
    readOnly = method === 'GET',
  ): Promise<T | null> {
    if (this.config.isExplicitDbOverride) {
      return null;
    }
    const token = this.readLocalAuthToken();
    if (!token) {
      return null;
    }

    let status: number;
    let text: string;
    try {
      const res = await fetch(`${this.getDaemonBaseUrl()}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(readOnly ? 1500 : 10_000),
      });
      status = res.status;
      text = await res.text();
    } catch (err) {
      const refused = (err as { cause?: { code?: string } }).cause?.code === 'ECONNREFUSED';
      if (readOnly || refused) {
        return null;
      }
      throw new FoxholeError(
        'INTERNAL_ERROR',
        'The daemon did not confirm this write. Check whether it was saved before you retry.',
        504,
      );
    }

    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      throw new FoxholeError('INTERNAL_ERROR', `Daemon returned an unreadable response (HTTP ${status}).`, 502);
    }
    if (status < 200 || status >= 300) {
      const error = (json as { error?: { code?: FoxholeErrorCode; message?: string } }).error;
      throw new FoxholeError(error?.code ?? 'INTERNAL_ERROR', error?.message ?? `Daemon HTTP ${status}`, status);
    }
    return json as T;
  }

  public async getBrief(namespace: string, maxChars = 6000): Promise<ContextPackResult> {
    const viaDaemon = await this.requestDaemon<ContextPackResult>(
      'GET',
      `/v1/context/${encodeURIComponent(namespace)}?mode=brief&max_chars=${maxChars}`,
    );
    if (viaDaemon) {
      return viaDaemon;
    }
    return buildBrief(this.getStoreDirect(), namespace, maxChars);
  }

  public async getContextPack(namespace: string, query?: string, maxChars = 8000): Promise<ContextPackResult> {
    const params = new URLSearchParams({ mode: 'pack', max_chars: String(maxChars) });
    if (query) {
      params.set('query', query);
    }
    const viaDaemon = await this.requestDaemon<ContextPackResult>(
      'GET',
      `/v1/context/${encodeURIComponent(namespace)}?${params.toString()}`,
    );
    if (viaDaemon) {
      return viaDaemon;
    }
    return buildContextPack(this.getStoreDirect(), { namespace, query, maxChars });
  }

  public async search(input: SearchInput): Promise<{ memories: SearchHit[]; messages: SearchHit[] }> {
    const viaDaemon = await this.requestDaemon<{ memories: SearchHit[]; messages: SearchHit[] }>(
      'POST',
      '/v1/context/search',
      input,
      true,
    );
    if (viaDaemon) {
      return viaDaemon;
    }
    const store = this.getStoreDirect();
    return {
      memories: store.searchMemories(input),
      messages: store.searchMessages(input.query, input.namespace, input.limit),
    };
  }

  public async writeMemory(input: MemoryWriteInput): Promise<MemoryWriteResult> {
    const viaDaemon = await this.requestDaemon<MemoryWriteResult>('POST', '/v1/memories', input);
    if (viaDaemon) {
      return viaDaemon;
    }
    return this.getStoreDirect().writeMemory(input, {
      trustedUserAction: false,
      pin: false,
      machineGenerated: false,
    });
  }

  public async createHandoff(
    input: HandoffInput,
  ): Promise<{ id: string; memory_id: string; timestamp: number; deduplicated: boolean }> {
    const viaDaemon = await this.requestDaemon<{
      id: string;
      memory_id: string;
      timestamp: number;
      deduplicated: boolean;
    }>('POST', '/v1/handoffs', input);
    if (viaDaemon) {
      return viaDaemon;
    }
    return this.getStoreDirect().createHandoff(input);
  }

  public async importSession(input: SessionImportInput): Promise<SessionImportResult> {
    const viaDaemon = await this.requestDaemon<SessionImportResult>('POST', '/v1/sessions/import', input);
    if (viaDaemon) {
      return viaDaemon;
    }
    return this.getStoreDirect().importSession(input, 'mcp');
  }

  public async recordEvent(
    input: AgentEventInput,
  ): Promise<{ id: string; deduplicated: boolean; memory_id: string | null }> {
    const viaDaemon = await this.requestDaemon<{
      id: string;
      deduplicated: boolean;
      memory_id: string | null;
    }>('POST', '/v1/events', input);
    if (viaDaemon) {
      return viaDaemon;
    }
    return this.getStoreDirect().recordEvent(input);
  }

  public async applyFeedback(input: MemoryFeedbackInput): Promise<MemoryRecord> {
    const viaDaemon = await this.requestDaemon<{ memory: MemoryRecord }>(
      'POST',
      `/v1/memories/${encodeURIComponent(input.memory_id)}/feedback`,
      input,
    );
    if (viaDaemon) {
      return viaDaemon.memory;
    }
    return this.getStoreDirect().applyFeedback(input, { trustedUserAction: false });
  }
}
