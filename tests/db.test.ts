import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { FoxholeError } from '../packages/core/dist/index.js';
import { buildBrief, buildContextPack } from '../packages/retrieval/dist/index.js';
import { FoxholeStore } from '../packages/storage/dist/index.js';

const tempDirs: string[] = [];

function createTempStore(): { store: FoxholeStore; dir: string; dbPath: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxhole-db-test-'));
  tempDirs.push(dir);
  const dbPath = path.join(dir, 'context.db');
  return { store: new FoxholeStore(dbPath), dir, dbPath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('FoxholeStore core storage & retrieval', () => {
  it('enables WAL mode, foreign keys, and handles concurrent readers/writers', () => {
    const { store, dbPath } = createTempStore();
    const report = store.getIntegrityReport();
    expect(report.ok).toBe(true);
    expect(report.journal_mode.toLowerCase()).toBe('wal');
    expect(report.foreign_keys).toBe(1);

    const store2 = new FoxholeStore(dbPath);
    try {
      const w1 = store.writeMemory(
        {
          namespace: 'proj-alpha',
          kind: 'fact',
          content: 'Writer 1 writes WAL fact',
          tags: ['wal'],
          source: 'agent-1',
          confidence: 0.9,
        },
        { trustedUserAction: false },
      );
      const w2 = store2.writeMemory(
        {
          namespace: 'proj-alpha',
          kind: 'decision',
          content: 'Writer 2 writes concurrent decision',
          tags: ['wal'],
          source: 'agent-2',
          confidence: 0.9,
        },
        { trustedUserAction: false },
      );
      expect(w1.status).toBe('created');
      expect(w2.status).toBe('created');
      expect(store.listMemories({ namespace: 'proj-alpha' }).length).toBe(2);
    } finally {
      store2.close();
      store.close();
    }
  });

  it('deduplicates identical memory writes and merges provenance without duplicate rows', () => {
    const { store } = createTempStore();
    try {
      const first = store.writeMemory(
        {
          namespace: 'app',
          kind: 'fact',
          content: 'Primary DB is SQLite WAL',
          tags: ['db'],
          source: 'opencode',
          provenance: { source_app: 'opencode', source_ref: 'ses-1' },
          confidence: 0.9,
        },
        { trustedUserAction: false },
      );
      const second = store.writeMemory(
        {
          namespace: 'app',
          kind: 'fact',
          content: '  Primary DB is SQLite WAL  ',
          tags: ['sqlite'],
          source: 'agy',
          provenance: { source_app: 'agy', source_ref: 'ses-2' },
          confidence: 0.9,
        },
        { trustedUserAction: false },
      );

      expect(first.status).toBe('created');
      expect(second.status).toBe('deduplicated');
      expect(second.id).toBe(first.id);

      const mem = store.getMemoryById(first.id)!;
      expect(mem.tags).toContain('db');
      expect(mem.tags).toContain('sqlite');
      expect(mem.sources?.length).toBe(2);
    } finally {
      store.close();
    }
  });

  it('deduplicates repeated session imports and preserves message order', () => {
    const { store } = createTempStore();
    try {
      const res1 = store.importSession({
        namespace: 'web-proj',
        source_app: 'chatgpt',
        source_session_id: 'chatgpt:thread-42',
        title: 'Architecture chat',
        capture_method: 'extension',
        messages: [
          { sequence: 0, role: 'user', content: 'Which cache should we use?' },
          { sequence: 1, role: 'assistant', content: 'Decision: Use SQLite WAL locally without Redis.' },
        ],
        extract_memories: true,
      });

      const res2 = store.importSession({
        namespace: 'web-proj',
        source_app: 'chatgpt',
        source_session_id: 'chatgpt:thread-42',
        title: 'Architecture chat',
        capture_method: 'extension',
        messages: [
          { sequence: 0, role: 'user', content: 'Which cache should we use?' },
          { sequence: 1, role: 'assistant', content: 'Decision: Use SQLite WAL locally without Redis.' },
        ],
        extract_memories: true,
      });

      expect(res1.status).toBe('created');
      expect(res1.messages_added).toBe(2);
      expect(res1.extracted_memory_ids.length).toBe(1);

      expect(res2.status).toBe('deduplicated');
      expect(res2.session_id).toBe(res1.session_id);
      expect(res2.messages_added).toBe(0);

      const loaded = store.getSessionWithMessages(res1.session_id);
      expect(loaded.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    } finally {
      store.close();
    }
  });

  it('handles FTS5 punctuation queries safely and stays synchronized after updates/archives', () => {
    const { store } = createTempStore();
    try {
      const m1 = store.writeMemory(
        {
          namespace: 'sec',
          kind: 'fact',
          content: 'Patched CVE-2023-38646 in foo:bar service built with C++',
          tags: ['cve', 'c++'],
          source: 'cli',
          confidence: 0.9,
        },
        { trustedUserAction: true },
      );

      for (const q of ['CVE-2023-38646', 'foo:bar', 'C++', '"unbalanced', 'AND OR NOT ---']) {
        const hits = store.searchMemories({ query: q, namespace: 'sec', limit: 5 });
        if (q !== '"unbalanced' && q !== 'AND OR NOT ---') {
          expect(hits.length).toBeGreaterThanOrEqual(1);
        }
      }

      // Namespace isolation check
      expect(store.searchMemories({ query: 'CVE-2023-38646', namespace: 'other', limit: 5 }).length).toBe(0);

      // Archive removes from active search while FTS stays synced
      store.applyFeedback({ memory_id: m1.id, action: 'archive', actor: 'cli' }, { trustedUserAction: true });
      expect(store.searchMemories({ query: 'CVE-2023-38646', namespace: 'sec', limit: 5 }).length).toBe(0);
      expect(store.getIntegrityReport().fts_synced).toBe(true);
    } finally {
      store.close();
    }
  });

  it('enforces pin protection against untrusted MCP/agent writes and feedback', () => {
    const { store } = createTempStore();
    try {
      // Untrusted caller cannot pin
      expect(() =>
        store.writeMemory(
          {
            namespace: 'global',
            kind: 'constraint',
            content: 'Never run rm -rf /',
            tags: [],
            source: 'mcp',
            confidence: 0.9,
          },
          { trustedUserAction: false, pin: true },
        ),
      ).toThrowError(FoxholeError);

      // Trusted CLI pins fact
      const pinned = store.writeMemory(
        {
          namespace: 'global',
          kind: 'constraint',
          content: 'Primary stack: TS, SQLite, Fastify',
          tags: ['stack'],
          source: 'cli',
          confidence: 1.0,
        },
        { trustedUserAction: true, pin: true },
      );
      expect(pinned.pinned).toBe(true);

      // Untrusted overwrite of identical pinned content is blocked
      expect(() =>
        store.writeMemory(
          {
            namespace: 'global',
            kind: 'constraint',
            content: 'Primary stack: TS, SQLite, Fastify',
            tags: ['tamper'],
            source: 'mcp',
            confidence: 0.5,
          },
          { trustedUserAction: false },
        ),
      ).toThrowError(FoxholeError);

      // Untrusted reject/archive on pinned row is blocked
      expect(() =>
        store.applyFeedback(
          { memory_id: pinned.id, action: 'archive', actor: 'agent' },
          { trustedUserAction: false },
        ),
      ).toThrowError(FoxholeError);
    } finally {
      store.close();
    }
  });

  it('retains disputed conflicting claims and resolves them with audit history', () => {
    const { store } = createTempStore();
    try {
      const c1 = store.writeMemory(
        {
          namespace: 'infra',
          kind: 'decision',
          content: 'Daemon Port: 4777',
          tags: [],
          source: 'chatgpt',
          normalized_key: 'daemon_port',
          confidence: 0.9,
        },
        { trustedUserAction: false },
      );
      const c2 = store.writeMemory(
        {
          namespace: 'infra',
          kind: 'decision',
          content: 'Daemon Port: 9999',
          tags: [],
          source: 'claude',
          normalized_key: 'daemon_port',
          confidence: 0.9,
        },
        { trustedUserAction: false },
      );

      expect(c2.status).toBe('disputed');
      expect(c2.conflict_ids).toContain(c1.id);
      expect(store.getMemoryById(c1.id)!.status).toBe('disputed');
      expect(store.getMemoryById(c2.id)!.status).toBe('disputed');

      const pack = buildContextPack(store, { namespace: 'infra' });
      expect(pack.markdown).toContain('Disputed Claims');

      store.resolveConflict(c2.id, c1.id, 'cli');
      expect(store.getMemoryById(c1.id)!.status).toBe('active');
      expect(store.getMemoryById(c2.id)!.status).toBe('superseded');
      expect(store.getMemoryById(c2.id)!.supersedes_id).toBe(c1.id);
    } finally {
      store.close();
    }
  });

  it('respects 6000/8000 character caps, places pinned facts first, and redacts secrets', () => {
    const { store } = createTempStore();
    try {
      store.writeMemory(
        {
          namespace: 'global',
          kind: 'constraint',
          content: 'ALWAYS_PINNED_FIRST_RULE',
          tags: [],
          source: 'cli',
          confidence: 1,
        },
        { trustedUserAction: true, pin: true },
      );

      const secretRes = store.writeMemory(
        {
          namespace: 'budget',
          kind: 'fact',
          content: `Token ${'sk-proj-'}supersecretkey123456789012345 should be redacted`,
          tags: [],
          source: 'cli',
          confidence: 0.9,
        },
        { trustedUserAction: true },
      );
      expect(store.getMemoryById(secretRes.id)!.content).not.toContain('supersecretkey');
      expect(store.getMemoryById(secretRes.id)!.content).toContain('[REDACTED:API_KEY]');

      for (let i = 0; i < 40; i++) {
        store.writeMemory(
          {
            namespace: 'budget',
            kind: i % 2 === 0 ? 'task' : 'fact',
            content: `Item ${i}: ${'x'.repeat(500)}`,
            tags: [],
            source: 'opencode',
            confidence: 0.8,
          },
          { trustedUserAction: false },
        );
      }
      for (let i = 0; i < 10; i++) {
        store.writeMemory(
          {
            namespace: 'budget',
            kind: 'decision',
            content: `Decision ${i}: ${'y'.repeat(500)}`,
            tags: [],
            source: 'opencode',
            confidence: 0.9,
          },
          { trustedUserAction: false },
        );
      }

      const brief = buildBrief(store, 'budget', 6000);
      expect(brief.total_chars).toBeLessThanOrEqual(6000);
      expect(brief.markdown).toContain('ALWAYS_PINNED_FIRST_RULE');
      expect(brief.markdown.indexOf('Pinned Constraints')).toBeLessThan(
        brief.markdown.indexOf('Active Tasks and Blockers'),
      );
      expect(brief.truncated).toBe(true);
    } finally {
      store.close();
    }
  });

  it('supports backup and restore round-trip cleanly', async () => {
    const { store, dir } = createTempStore();
    const backupFile = path.join(dir, 'snap.db');
    try {
      const m = store.writeMemory(
        {
          namespace: 'bk',
          kind: 'fact',
          content: 'Survives backup and restore',
          tags: [],
          source: 'cli',
          confidence: 1,
        },
        { trustedUserAction: true, pin: true },
      );
      await store.backup(backupFile);

      // Mutate live DB by adding extra item then restore back to snapshot
      store.writeMemory(
        {
          namespace: 'bk',
          kind: 'fact',
          content: 'Temporary post-backup item',
          tags: [],
          source: 'cli',
          confidence: 1,
        },
        { trustedUserAction: true },
      );
      expect(store.listMemories({ namespace: 'bk' }).length).toBe(2);

      await store.restore(backupFile);
      const restored = store.listMemories({ namespace: 'bk' });
      expect(restored.length).toBe(1);
      expect(restored[0]!.id).toBe(m.id);
      expect(store.getIntegrityReport().ok).toBe(true);
    } finally {
      store.close();
    }
  });
});
