import fs from 'node:fs';
import {
  resolveFoxholeConfig,
  type AgentEventInputSchema,
  type ContextPackResult,
  type FoxholeConfig,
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

  private async requestDaemon<T>(method: string, route: string, body?: unknown): Promise<T | null> {
    if (this.config.isExplicitDbOverride) {
      return null;
    }
    const token = this.readLocalAuthToken();
    if (!token) {
      return null;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      const res = await fetch(`${this.getDaemonBaseUrl()}${route}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      if (!res.ok) {
        const text = await res.text();
        let parsedMsg = `Daemon HTTP ${res.status}`;
        try {
          const json = JSON.parse(text) as { error?: { message?: string } };
          if (json.error?.message) parsedMsg = json.error.message;
        } catch {
          // ignore parse error
        }
        throw new Error(parsedMsg);
      }
      return (await res.json()) as T;
    } catch (err) {
      if (err instanceof Error && (err.name === 'AbortError' || /fetch failed|ECONNREFUSED/i.test(err.message))) {
        return null;
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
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
