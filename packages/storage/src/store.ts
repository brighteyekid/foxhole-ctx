import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import {
  computeMemoryContentHash,
  computeMessageContentHash,
  computeNormalizedKey,
  computeSessionContentHash,
  extractCandidateFromAgentEvent,
  extractCandidatesFromMessages,
  normalizeNamespace,
  redactSecrets,
  redactUnknown,
  truncateText,
  validateSafeFilePath,
  FoxholeError,
  type AgentEventInputSchema,
  type AgentEventRecord,
  type AuditLogRecord,
  type CaptureMethod,
  type HandoffInputSchema,
  type HandoffRecord,
  type MemoryFeedbackSchema,
  type MemoryKind,
  type MemoryRecord,
  type MemorySourceRecord,
  type MemoryStatus,
  type MemoryWriteSchema,
  type MessageRecord,
  type ProjectCreateSchema,
  type ProjectRecord,
  type RetentionSettingsRecord,
  type SearchHit,
  type SearchInputSchema,
  type SessionAppendMessagesSchema,
  type SessionImportSchema,
  type SessionRecord,
  type SourceApp,
} from '@foxhole-ctx/core';
import type { z } from 'zod';
import { sanitizeFtsQuery } from './fts.js';
import { runMigrations } from './schema.js';

type ProjectCreateInput = z.infer<typeof ProjectCreateSchema>;
type SessionImportInput = z.infer<typeof SessionImportSchema>;
type SessionAppendInput = z.infer<typeof SessionAppendMessagesSchema>;
type MemoryWriteInput = z.infer<typeof MemoryWriteSchema>;
type MemoryFeedbackInput = z.infer<typeof MemoryFeedbackSchema>;
type AgentEventInput = z.infer<typeof AgentEventInputSchema>;
type HandoffInput = z.infer<typeof HandoffInputSchema>;
type SearchInput = z.infer<typeof SearchInputSchema>;

interface RawMemoryRow {
  id: string;
  project_id: string | null;
  namespace: string;
  kind: MemoryKind;
  content: string;
  tags_json: string;
  normalized_key: string | null;
  content_hash: string;
  status: MemoryStatus;
  confidence: number;
  pinned: number;
  created_by: string;
  machine_generated: number;
  created_at: number;
  updated_at: number;
  supersedes_id: string | null;
  metadata_json: string;
}

interface RawHandoffRow {
  id: string;
  project_id: string | null;
  session_id: string | null;
  source_agent: string;
  summary: string;
  next_steps_json: string;
  open_files_json: string;
  blockers_json: string;
  idempotency_key: string | null;
  created_at: number;
}

export interface MemoryWriteOptions {
  trustedUserAction?: boolean;
  pin?: boolean;
  machineGenerated?: boolean;
}

export interface MemoryWriteResult {
  id: string;
  status: 'created' | 'deduplicated' | 'disputed';
  pinned: boolean;
  conflict_ids: string[];
}

export interface SessionImportResult {
  session_id: string;
  project_id: string;
  namespace: string;
  status: 'created' | 'updated' | 'deduplicated';
  messages_added: number;
  extracted_memory_ids: string[];
}

export interface IntegrityReport {
  ok: boolean;
  journal_mode: string;
  foreign_keys: number;
  schema_version: number;
  integrity_check: string;
  fts_synced: boolean;
  counts: {
    projects: number;
    sessions: number;
    messages: number;
    memories: number;
    memory_sources: number;
    agent_events: number;
    handoffs: number;
  };
}

/** Single-database storage engine owning SQLite WAL, FTS5, provenance, conflicts, and backups. */
export class FoxholeStore {
  public readonly dbPath: string;
  private db: Database.Database;

  constructor(dbPath: string) {
    this.dbPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new Database(this.dbPath);
    runMigrations(this.db, this.dbPath);
  }

  /** Closes the SQLite database connection cleanly. */
  public close(): void {
    if (this.db.open) {
      this.db.close();
    }
  }

  /** Runs a SQLite integrity, pragma, and FTS5 consistency check. */
  public getIntegrityReport(): IntegrityReport {
    const journalRow = this.db.pragma('journal_mode', { simple: true }) as string;
    const fkRow = this.db.pragma('foreign_keys', { simple: true }) as number;
    const integrityRow = this.db.pragma('integrity_check', { simple: true }) as string;
    const versionRow = this.db
      .prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations')
      .get() as { v: number };

    const counts = {
      projects: this.countTable('projects'),
      sessions: this.countTable('sessions'),
      messages: this.countTable('messages'),
      memories: this.countTable('memories'),
      memory_sources: this.countTable('memory_sources'),
      agent_events: this.countTable('agent_events'),
      handoffs: this.countTable('handoffs'),
    };

    const ftsSynced =
      counts.messages === this.countTable('messages_fts') &&
      counts.memories === this.countTable('memories_fts') &&
      counts.agent_events === this.countTable('agent_events_fts') &&
      counts.handoffs === this.countTable('handoffs_fts');

    return {
      ok: integrityRow === 'ok' && journalRow.toLowerCase() === 'wal' && fkRow === 1 && ftsSynced,
      journal_mode: journalRow,
      foreign_keys: fkRow,
      schema_version: versionRow.v,
      integrity_check: integrityRow,
      fts_synced: ftsSynced,
      counts,
    };
  }

  private countTable(table: string): number {
    const allowed = new Set([
      'projects',
      'sessions',
      'messages',
      'memories',
      'memory_sources',
      'agent_events',
      'handoffs',
      'messages_fts',
      'memories_fts',
      'agent_events_fts',
      'handoffs_fts',
    ]);
    if (!allowed.has(table)) {
      throw new FoxholeError('VALIDATION_ERROR', `Disallowed table count lookup: ${table}`);
    }
    const row = this.db.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number };
    return row.c;
  }

  /** Creates a consistent online SQLite backup using better-sqlite3's backup API. */
  public async backup(destPath?: string): Promise<string> {
    const defaultDir = path.join(path.dirname(this.dbPath), 'backups');
    fs.mkdirSync(defaultDir, { recursive: true });
    const target = destPath
      ? validateSafeFilePath(destPath)
      : path.join(defaultDir, `context-backup-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);

    fs.mkdirSync(path.dirname(target), { recursive: true });
    await this.db.backup(target);
    this.recordAudit('backup', 'database', target, 'cli', { destination: target });
    return target;
  }

  /** Validates a backup SQLite archive and atomically replaces the active database. */
  public restore(backupPath: string): void {
    const safeBackup = validateSafeFilePath(backupPath);
    if (!fs.existsSync(safeBackup)) {
      throw new FoxholeError('NOT_FOUND', `Backup file not found: ${safeBackup}`, 404);
    }

    const probe = new Database(safeBackup, { readonly: true });
    try {
      const check = probe.pragma('integrity_check', { simple: true }) as string;
      if (check !== 'ok') {
        throw new FoxholeError('VALIDATION_ERROR', `Backup failed integrity check: ${check}`, 400);
      }
      const hasMemories = probe
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memories'")
        .get();
      if (!hasMemories) {
        throw new FoxholeError('VALIDATION_ERROR', 'Backup file is missing Foxhole schema tables.', 400);
      }
    } finally {
      probe.close();
    }

    const preRestoreBackup = path.join(
      path.dirname(this.dbPath),
      'backups',
      `pre-restore-${Date.now()}.db`,
    );
    fs.mkdirSync(path.dirname(preRestoreBackup), { recursive: true });
    if (fs.existsSync(this.dbPath)) {
      fs.copyFileSync(this.dbPath, preRestoreBackup);
    }

    this.db.close();
    for (const suffix of ['', '-wal', '-shm']) {
      const sidecar = `${this.dbPath}${suffix}`;
      if (suffix && fs.existsSync(sidecar)) {
        fs.unlinkSync(sidecar);
      }
    }
    fs.copyFileSync(safeBackup, this.dbPath);
    this.db = new Database(this.dbPath);
    runMigrations(this.db, this.dbPath);
    this.recordAudit('restore', 'database', this.dbPath, 'cli', { source: safeBackup });
  }

  /** Lists all projects ordered by recent updates. */
  public listProjects(): ProjectRecord[] {
    return this.db
      .prepare('SELECT id, name, namespace, root_path, created_at, updated_at FROM projects ORDER BY updated_at DESC, name ASC')
      .all() as ProjectRecord[];
  }

  /** Retrieves a project by its namespace or returns null. */
  public getProjectByNamespace(namespace: string): ProjectRecord | null {
    const row = this.db
      .prepare('SELECT id, name, namespace, root_path, created_at, updated_at FROM projects WHERE namespace = ?')
      .get(namespace) as ProjectRecord | undefined;
    return row ?? null;
  }

  /** Creates or returns an existing project by namespace or root_path. */
  public ensureProject(input: ProjectCreateInput): ProjectRecord {
    const namespace = input.namespace ?? normalizeNamespace(input.name);
    const existing = this.getProjectByNamespace(namespace);
    const now = Date.now();
    const safeRoot = input.root_path ? validateSafeFilePath(input.root_path) : null;

    if (existing) {
      if (safeRoot && existing.root_path !== safeRoot) {
        this.db
          .prepare('UPDATE projects SET root_path = ?, updated_at = ? WHERE id = ?')
          .run(safeRoot, now, existing.id);
        return { ...existing, root_path: safeRoot, updated_at: now };
      }
      return existing;
    }

    const record: ProjectRecord = {
      id: `proj_${randomUUID().slice(0, 12)}`,
      name: input.name,
      namespace,
      root_path: safeRoot,
      created_at: now,
      updated_at: now,
    };

    this.db
      .prepare(
        `INSERT INTO projects (id, name, namespace, root_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(record.id, record.name, record.namespace, record.root_path, record.created_at, record.updated_at);

    return record;
  }

  /** Resolves or creates a project namespace from a local filesystem directory path. */
  public resolveProjectForPath(dirPath: string): ProjectRecord {
    const resolved = validateSafeFilePath(dirPath);
    const all = this.listProjects();
    const matched = all
      .filter((p) => p.root_path && (resolved === p.root_path || resolved.startsWith(p.root_path + path.sep)))
      .sort((a, b) => (b.root_path?.length ?? 0) - (a.root_path?.length ?? 0))[0];

    if (matched) {
      return matched;
    }

    const base = path.basename(resolved) || 'workspace';
    const namespace = normalizeNamespace(base);
    return this.ensureProject({ name: base, namespace, root_path: resolved });
  }

  /** Transactionally imports or incrementally updates a session, messages, and candidate memories. */
  public importSession(input: SessionImportInput, actor = 'system'): SessionImportResult {
    const tx = this.db.transaction((): SessionImportResult => {
      const project = this.ensureProject({ name: input.namespace, namespace: input.namespace });
      const now = Date.now();
      const shouldRedact = this.shouldRedactNamespace(project.namespace);

      const sanitizedMessages = input.messages.map((m) => ({
        sequence: m.sequence,
        role: m.role,
        content: shouldRedact ? redactSecrets(m.content).redacted : m.content,
        created_at: m.created_at ?? now,
        metadata_json: JSON.stringify(redactUnknown(m.metadata ?? {})),
        content_hash: computeMessageContentHash(m.role, m.content),
      }));

      const sessionHash = computeSessionContentHash(input.source_app, sanitizedMessages);

      let existingSession: SessionRecord | undefined;
      if (input.source_session_id) {
        existingSession = this.db
          .prepare('SELECT * FROM sessions WHERE source_app = ? AND source_session_id = ?')
          .get(input.source_app, input.source_session_id) as SessionRecord | undefined;
      }
      if (!existingSession) {
        existingSession = this.db
          .prepare('SELECT * FROM sessions WHERE source_app = ? AND project_id = ? AND content_hash = ?')
          .get(input.source_app, project.id, sessionHash) as SessionRecord | undefined;
      }

      let sessionId: string;
      let status: 'created' | 'updated' | 'deduplicated';

      if (existingSession) {
        sessionId = existingSession.id;
        this.db
          .prepare(
            `UPDATE sessions
             SET title = COALESCE(?, title),
                 url = COALESCE(?, url),
                 ended_at = COALESCE(?, ended_at),
                 captured_at = ?,
                 content_hash = ?
             WHERE id = ?`,
          )
          .run(
            input.title ? redactSecrets(input.title).redacted : null,
            input.url ?? null,
            input.ended_at ?? null,
            now,
            sessionHash,
            sessionId,
          );
        status = 'deduplicated';
      } else {
        sessionId = `ses_${randomUUID().slice(0, 12)}`;
        const safeMeta = JSON.stringify(redactUnknown(input.metadata ?? {}));
        this.db
          .prepare(
            `INSERT INTO sessions (
              id, project_id, source_app, source_session_id, title, url, capture_method,
              started_at, ended_at, captured_at, content_hash, metadata_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            sessionId,
            project.id,
            input.source_app,
            input.source_session_id ?? null,
            input.title ? redactSecrets(input.title).redacted : null,
            input.url ?? null,
            input.capture_method,
            input.started_at ?? now,
            input.ended_at ?? null,
            now,
            sessionHash,
            safeMeta,
          );
        status = 'created';
      }

      const existingMsgHashes = new Set(
        (
          this.db
            .prepare('SELECT sequence, content_hash FROM messages WHERE session_id = ?')
            .all(sessionId) as Array<{ sequence: number; content_hash: string }>
        ).map((r) => `${r.sequence}:${r.content_hash}`),
      );

      const insertedMessages: Array<{ id: string; sequence: number; role: string; content: string }> = [];
      const insertMsgStmt = this.db.prepare(
        `INSERT OR IGNORE INTO messages (id, session_id, sequence, role, content, created_at, content_hash, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const msg of sanitizedMessages) {
        const key = `${msg.sequence}:${msg.content_hash}`;
        if (existingMsgHashes.has(key)) {
          continue;
        }
        const msgId = `msg_${randomUUID().slice(0, 12)}`;
        const info = insertMsgStmt.run(
          msgId,
          sessionId,
          msg.sequence,
          msg.role,
          msg.content,
          msg.created_at,
          msg.content_hash,
          msg.metadata_json,
        );
        if (info.changes > 0) {
          insertedMessages.push({
            id: msgId,
            sequence: msg.sequence,
            role: msg.role,
            content: msg.content,
          });
        }
      }

      if (existingSession && insertedMessages.length > 0) {
        status = 'updated';
      }

      const extractedIds: string[] = [];
      if (input.extract_memories && insertedMessages.length > 0) {
        const candidates = extractCandidatesFromMessages(insertedMessages);
        for (const candidate of candidates) {
          const writeRes = this.writeMemoryInternal(
            {
              namespace: project.namespace,
              kind: candidate.kind,
              content: candidate.content,
              tags: candidate.tags,
              source: `${input.source_app}:${actor}`,
              source_app: input.source_app,
              normalized_key: candidate.normalizedKey ?? undefined,
              confidence: candidate.confidence,
              provenance: {
                session_id: sessionId,
                message_id: candidate.messageId,
                source_app: input.source_app,
                source_ref: candidate.sourceRef,
              },
              metadata: { extracted_from: 'rule_extractor_v1' },
            },
            { trustedUserAction: false, pin: false, machineGenerated: true },
          );
          extractedIds.push(writeRes.id);
        }
      }

      return {
        session_id: sessionId,
        project_id: project.id,
        namespace: project.namespace,
        status,
        messages_added: insertedMessages.length,
        extracted_memory_ids: extractedIds,
      };
    });

    return tx();
  }

  /** Appends incremental messages to an existing session idempotently. */
  public appendSessionMessages(sessionId: string, input: SessionAppendInput, actor = 'system'): SessionImportResult {
    const existing = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(sessionId) as SessionRecord | undefined;
    if (!existing) {
      throw new FoxholeError('NOT_FOUND', `Session not found: ${sessionId}`, 404);
    }

    const project = existing.project_id
      ? (this.db.prepare('SELECT * FROM projects WHERE id = ?').get(existing.project_id) as ProjectRecord | undefined)
      : undefined;

    return this.importSession(
      {
        namespace: project?.namespace ?? 'global',
        source_app: existing.source_app,
        source_session_id: existing.source_session_id ?? undefined,
        title: existing.title ?? undefined,
        url: existing.url ?? undefined,
        capture_method: existing.capture_method,
        ended_at: input.ended_at,
        messages: input.messages,
        extract_memories: input.extract_memories,
        idempotency_key: input.idempotency_key,
      },
      actor,
    );
  }

  /** Lists captured sessions optionally filtered by namespace or source_app. */
  public listSessions(filters?: { namespace?: string; source_app?: SourceApp; limit?: number }): Array<
    SessionRecord & { namespace: string; message_count: number }
  > {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters?.namespace) {
      conditions.push('COALESCE(p.namespace, \'global\') = ?');
      params.push(filters.namespace);
    }
    if (filters?.source_app) {
      conditions.push('s.source_app = ?');
      params.push(filters.source_app);
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filters?.limit ?? 30, 1), 200);
    params.push(limit);

    return this.db
      .prepare(
        `SELECT s.*, COALESCE(p.namespace, 'global') AS namespace,
                (SELECT COUNT(*) FROM messages m WHERE m.session_id = s.id) AS message_count
         FROM sessions s
         LEFT JOIN projects p ON p.id = s.project_id
         ${whereClause}
         ORDER BY s.captured_at DESC
         LIMIT ?`,
      )
      .all(...params) as Array<SessionRecord & { namespace: string; message_count: number }>;
  }

  /** Fetches a single session and its ordered transcript messages. */
  public getSessionWithMessages(sessionId: string): {
    session: SessionRecord & { namespace: string };
    messages: MessageRecord[];
  } {
    const session = this.db
      .prepare(
        `SELECT s.*, COALESCE(p.namespace, 'global') AS namespace
         FROM sessions s
         LEFT JOIN projects p ON p.id = s.project_id
         WHERE s.id = ?`,
      )
      .get(sessionId) as (SessionRecord & { namespace: string }) | undefined;

    if (!session) {
      throw new FoxholeError('NOT_FOUND', `Session not found: ${sessionId}`, 404);
    }

    const messages = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY sequence ASC')
      .all(sessionId) as MessageRecord[];

    return { session, messages };
  }

  /** Writes a curated memory with deduplication, pin protection, conflict detection, and provenance. */
  public writeMemory(input: MemoryWriteInput, options: MemoryWriteOptions = {}): MemoryWriteResult {
    const tx = this.db.transaction(() => this.writeMemoryInternal(input, options));
    return tx();
  }

  private writeMemoryInternal(input: MemoryWriteInput, options: MemoryWriteOptions): MemoryWriteResult {
    const trusted = Boolean(options.trustedUserAction);
    const wantPin = trusted && Boolean(options.pin);

    if (options.pin && !trusted) {
      throw new FoxholeError('PINNED_PROTECTED', 'Only trusted local CLI or dashboard actions may pin memories.', 403);
    }

    const project = this.ensureProject({ name: input.namespace, namespace: input.namespace });
    const now = Date.now();
    const shouldRedact = this.shouldRedactNamespace(project.namespace);
    const cleanContent = shouldRedact ? redactSecrets(input.content).redacted.trim() : input.content.trim();
    const contentHash = computeMemoryContentHash(project.namespace, input.kind, cleanContent);
    const normalizedKey = computeNormalizedKey(cleanContent, input.normalized_key);
    const sourceApp = input.provenance?.source_app ?? input.source_app ?? inferSourceApp(input.source);

    const existing = this.db
      .prepare('SELECT * FROM memories WHERE content_hash = ?')
      .get(contentHash) as RawMemoryRow | undefined;

    if (existing) {
      if (existing.pinned === 1 && !trusted) {
        throw new FoxholeError(
          'PINNED_PROTECTED',
          `Pinned memory ${existing.id} cannot be modified or overwritten by untrusted writes.`,
          403,
        );
      }

      const existingTags = parseJsonArray(existing.tags_json);
      const mergedTags = Array.from(new Set([...existingTags, ...input.tags]));
      const nextPinned = wantPin ? 1 : existing.pinned;

      this.db
        .prepare('UPDATE memories SET tags_json = ?, updated_at = ?, pinned = ? WHERE id = ?')
        .run(JSON.stringify(mergedTags), now, nextPinned, existing.id);

      this.attachProvenance(existing.id, {
        sessionId: input.provenance?.session_id ?? null,
        messageId: input.provenance?.message_id ?? null,
        eventId: input.provenance?.event_id ?? null,
        sourceApp,
        sourceRef: input.provenance?.source_ref ?? input.source,
        capturedAt: now,
      });

      if (wantPin && existing.pinned === 0) {
        this.recordAudit('pin', 'memory', existing.id, input.source, { namespace: project.namespace });
      }

      return {
        id: existing.id,
        status: 'deduplicated',
        pinned: nextPinned === 1,
        conflict_ids: [],
      };
    }

    const conflictingRows = normalizedKey
      ? (this.db
          .prepare(
            `SELECT * FROM memories
             WHERE namespace = ? AND normalized_key = ? AND status IN ('active', 'disputed') AND content_hash != ?`,
          )
          .all(project.namespace, normalizedKey, contentHash) as RawMemoryRow[])
      : [];

    const hasConflicts = conflictingRows.length > 0;
    const status: MemoryStatus = hasConflicts ? 'disputed' : 'active';
    const memoryId = `mem_${randomUUID().slice(0, 12)}`;
    const metadataObj = {
      ...redactUnknown(input.metadata ?? {}),
      ...(hasConflicts ? { conflicting_memory_ids: conflictingRows.map((c) => c.id) } : {}),
    };

    this.db
      .prepare(
        `INSERT INTO memories (
          id, project_id, namespace, kind, content, tags_json, normalized_key, content_hash,
          status, confidence, pinned, created_by, machine_generated, created_at, updated_at,
          supersedes_id, metadata_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        memoryId,
        project.id,
        project.namespace,
        input.kind,
        cleanContent,
        JSON.stringify(Array.from(new Set(input.tags))),
        normalizedKey,
        contentHash,
        status,
        input.confidence,
        wantPin ? 1 : 0,
        input.source,
        options.machineGenerated ? 1 : 0,
        now,
        now,
        JSON.stringify(metadataObj),
      );

    if (hasConflicts) {
      for (const existingConflict of conflictingRows) {
        if (existingConflict.pinned === 0 && existingConflict.status === 'active') {
          this.db
            .prepare("UPDATE memories SET status = 'disputed', updated_at = ? WHERE id = ?")
            .run(now, existingConflict.id);
        }
      }
    }

    this.attachProvenance(memoryId, {
      sessionId: input.provenance?.session_id ?? null,
      messageId: input.provenance?.message_id ?? null,
      eventId: input.provenance?.event_id ?? null,
      sourceApp,
      sourceRef: input.provenance?.source_ref ?? input.source,
      capturedAt: now,
    });

    if (wantPin) {
      this.recordAudit('pin', 'memory', memoryId, input.source, { namespace: project.namespace });
    }

    return {
      id: memoryId,
      status: hasConflicts ? 'disputed' : 'created',
      pinned: wantPin,
      conflict_ids: conflictingRows.map((c) => c.id),
    };
  }

  private attachProvenance(
    memoryId: string,
    opts: {
      sessionId: string | null;
      messageId: string | null;
      eventId: string | null;
      sourceApp: SourceApp;
      sourceRef: string | null;
      capturedAt: number;
    },
  ): void {
    const validSessionId = opts.sessionId
      ? ((this.db.prepare('SELECT id FROM sessions WHERE id = ?').get(opts.sessionId) as { id: string } | undefined)
          ?.id ?? null)
      : null;
    const validMessageId = opts.messageId
      ? ((this.db.prepare('SELECT id FROM messages WHERE id = ?').get(opts.messageId) as { id: string } | undefined)
          ?.id ?? null)
      : null;
    const effectiveSourceRef =
      opts.sourceRef ?? (!validSessionId && opts.sessionId ? `ext-session:${opts.sessionId}` : null);

    this.db
      .prepare(
        `INSERT OR IGNORE INTO memory_sources (id, memory_id, session_id, message_id, event_id, source_app, source_ref, captured_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `src_${randomUUID().slice(0, 12)}`,
        memoryId,
        validSessionId,
        validMessageId,
        opts.eventId,
        opts.sourceApp,
        effectiveSourceRef,
        opts.capturedAt,
      );
  }

  /** Applies feedback (confirm, reject, supersede, archive) with strict pin protection and audit trail. */
  public applyFeedback(
    input: MemoryFeedbackInput,
    options: { trustedUserAction?: boolean } = {},
  ): MemoryRecord {
    const trusted = Boolean(options.trustedUserAction);
    const tx = this.db.transaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM memories WHERE id = ?')
        .get(input.memory_id) as RawMemoryRow | undefined;

      if (!existing) {
        throw new FoxholeError('NOT_FOUND', `Memory not found: ${input.memory_id}`, 404);
      }

      if (existing.pinned === 1 && !trusted && input.action !== 'confirm') {
        throw new FoxholeError(
          'PINNED_PROTECTED',
          `Pinned memory ${existing.id} cannot be rejected, superseded, or archived by an agent.`,
          403,
        );
      }

      const now = Date.now();
      let nextStatus: MemoryStatus = existing.status;
      let nextConfidence = existing.confidence;
      let supersedesId = existing.supersedes_id;

      if (input.action === 'confirm') {
        nextStatus = 'active';
        nextConfidence = Math.min(1, Math.max(existing.confidence, 0.92));
      } else if (input.action === 'reject' || input.action === 'archive') {
        nextStatus = 'archived';
      } else if (input.action === 'supersede') {
        if (!input.superseded_by) {
          throw new FoxholeError('VALIDATION_ERROR', 'superseded_by is required for supersede action.', 400);
        }
        const replacement = this.db
          .prepare('SELECT id FROM memories WHERE id = ?')
          .get(input.superseded_by) as { id: string } | undefined;
        if (!replacement) {
          throw new FoxholeError('NOT_FOUND', `Replacement memory not found: ${input.superseded_by}`, 404);
        }
        nextStatus = 'superseded';
        supersedesId = replacement.id;
      }

      this.db
        .prepare('UPDATE memories SET status = ?, confidence = ?, supersedes_id = ?, updated_at = ? WHERE id = ?')
        .run(nextStatus, nextConfidence, supersedesId, now, existing.id);

      this.recordAudit(`feedback:${input.action}`, 'memory', existing.id, input.actor, {
        reason: input.reason ?? null,
        superseded_by: input.superseded_by ?? null,
        previous_status: existing.status,
        next_status: nextStatus,
      });

      return this.getMemoryById(existing.id)!;
    });

    return tx();
  }

  /** Trusted user-only pin or unpin operation with audit logging. */
  public setMemoryPinned(memoryId: string, pinned: boolean, actor = 'cli'): MemoryRecord {
    const existing = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId) as RawMemoryRow | undefined;
    if (!existing) {
      throw new FoxholeError('NOT_FOUND', `Memory not found: ${memoryId}`, 404);
    }

    const now = Date.now();
    this.db
      .prepare('UPDATE memories SET pinned = ?, status = CASE WHEN ? = 1 AND status = \'archived\' THEN \'active\' ELSE status END, updated_at = ? WHERE id = ?')
      .run(pinned ? 1 : 0, pinned ? 1 : 0, now, memoryId);

    this.recordAudit(pinned ? 'pin' : 'unpin', 'memory', memoryId, actor, {
      namespace: existing.namespace,
    });

    return this.getMemoryById(memoryId)!;
  }

  /** Resolves a disputed memory in favor of a winning memory while preserving history. */
  public resolveConflict(disputedMemoryId: string, winningMemoryId: string, actor = 'cli'): {
    disputed: MemoryRecord;
    winner: MemoryRecord;
  } {
    const tx = this.db.transaction(() => {
      const disputed = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(disputedMemoryId) as RawMemoryRow | undefined;
      const winner = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(winningMemoryId) as RawMemoryRow | undefined;
      if (!disputed || !winner) {
        throw new FoxholeError('NOT_FOUND', 'Both disputed and winning memories must exist.', 404);
      }

      const now = Date.now();
      this.db
        .prepare("UPDATE memories SET status = 'superseded', supersedes_id = ?, updated_at = ? WHERE id = ?")
        .run(winner.id, now, disputed.id);
      this.db
        .prepare("UPDATE memories SET status = 'active', updated_at = ? WHERE id = ?")
        .run(now, winner.id);

      this.recordAudit('resolve_conflict', 'memory', disputed.id, actor, {
        winner_id: winner.id,
        namespace: winner.namespace,
      });

      return {
        disputed: this.getMemoryById(disputed.id)!,
        winner: this.getMemoryById(winner.id)!,
      };
    });

    return tx();
  }

  /** Fetches a single memory with its provenance records. */
  public getMemoryById(memoryId: string): MemoryRecord | null {
    const row = this.db.prepare('SELECT * FROM memories WHERE id = ?').get(memoryId) as RawMemoryRow | undefined;
    if (!row) {
      return null;
    }
    return this.hydrateMemory(row);
  }

  /** Lists memories filtered by namespace, kind, status, or pinned flag. */
  public listMemories(filters?: {
    namespace?: string;
    kind?: MemoryKind;
    status?: MemoryStatus;
    includeArchived?: boolean;
    pinnedOnly?: boolean;
    limit?: number;
  }): MemoryRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filters?.namespace) {
      clauses.push('namespace = ?');
      params.push(filters.namespace);
    }
    if (filters?.kind) {
      clauses.push('kind = ?');
      params.push(filters.kind);
    }
    if (filters?.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    } else if (!filters?.includeArchived) {
      clauses.push("status IN ('active', 'disputed')");
    }
    if (filters?.pinnedOnly) {
      clauses.push('pinned = 1');
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filters?.limit ?? 50, 1), 500);
    params.push(limit);

    const rows = this.db
      .prepare(`SELECT * FROM memories ${whereClause} ORDER BY pinned DESC, updated_at DESC LIMIT ?`)
      .all(...params) as RawMemoryRow[];

    return rows.map((r) => this.hydrateMemory(r));
  }

  /** Records a bounded, redacted, idempotent agent lifecycle event. */
  public recordEvent(input: AgentEventInput): { id: string; deduplicated: boolean; memory_id: string | null } {
    const tx = this.db.transaction(() => {
      if (input.idempotency_key) {
        const existing = this.db
          .prepare('SELECT id FROM agent_events WHERE idempotency_key = ?')
          .get(input.idempotency_key) as { id: string } | undefined;
        if (existing) {
          return { id: existing.id, deduplicated: true, memory_id: null };
        }
      }

      const project = this.ensureProject({ name: input.namespace, namespace: input.namespace });
      const now = Date.now();
      const resolvedSessionId = input.session_id
        ? this.ensureAgentSession(project.id, inferSourceApp(input.agent), input.session_id, now)
        : null;
      const shouldRedact = this.shouldRedactNamespace(project.namespace);
      const cleanSummary = truncateText(
        shouldRedact ? redactSecrets(input.summary).redacted : input.summary,
        2000,
      );
      const safePayload = JSON.stringify(redactUnknown(input.payload ?? {})).slice(0, 8000);
      const eventId = `evt_${randomUUID().slice(0, 12)}`;

      this.db
        .prepare(
          `INSERT INTO agent_events (id, project_id, session_id, agent, event_type, summary, payload_json, idempotency_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          eventId,
          project.id,
          resolvedSessionId,
          input.agent,
          input.event_type,
          cleanSummary,
          safePayload,
          input.idempotency_key ?? null,
          now,
        );

      let memoryId: string | null = null;
      const candidate = extractCandidateFromAgentEvent(input.event_type, cleanSummary, input.agent);
      if (candidate) {
        const res = this.writeMemoryInternal(
          {
            namespace: project.namespace,
            kind: candidate.kind,
            content: candidate.content,
            tags: candidate.tags,
            source: input.agent,
            source_app: inferSourceApp(input.agent),
            normalized_key: candidate.normalizedKey ?? undefined,
            confidence: candidate.confidence,
            provenance: {
              session_id: resolvedSessionId ?? undefined,
              event_id: eventId,
              source_app: inferSourceApp(input.agent),
              source_ref: candidate.sourceRef,
            },
          },
          { trustedUserAction: false, pin: false, machineGenerated: true },
        );
        memoryId = res.id;
      }

      return { id: eventId, deduplicated: false, memory_id: memoryId };
    });

    return tx();
  }

  /** Lists recent agent events for a namespace. */
  public listEvents(namespace?: string, limit = 25): AgentEventRecord[] {
    const safeLimit = Math.min(Math.max(limit, 1), 200);
    if (namespace) {
      return this.db
        .prepare(
          `SELECT e.*
           FROM agent_events e
           JOIN projects p ON p.id = e.project_id
           WHERE p.namespace = ?
           ORDER BY e.created_at DESC
           LIMIT ?`,
        )
        .all(namespace, safeLimit) as AgentEventRecord[];
    }
    return this.db
      .prepare('SELECT * FROM agent_events ORDER BY created_at DESC LIMIT ?')
      .all(safeLimit) as AgentEventRecord[];
  }

  /** Creates a structured historical handoff keyed by agent/session and indexes it as a handoff memory. */
  public createHandoff(input: HandoffInput): { id: string; memory_id: string; timestamp: number; deduplicated: boolean } {
    const tx = this.db.transaction(() => {
      if (input.idempotency_key) {
        const existing = this.db
          .prepare('SELECT id, created_at FROM handoffs WHERE idempotency_key = ?')
          .get(input.idempotency_key) as { id: string; created_at: number } | undefined;
        if (existing) {
          return { id: existing.id, memory_id: existing.id, timestamp: existing.created_at, deduplicated: true };
        }
      }

      const project = this.ensureProject({ name: input.namespace, namespace: input.namespace });
      const now = Date.now();
      const resolvedSessionId = input.session_id
        ? this.ensureAgentSession(project.id, inferSourceApp(input.source), input.session_id, now)
        : null;
      const shouldRedact = this.shouldRedactNamespace(project.namespace);
      const cleanSummary = shouldRedact ? redactSecrets(input.summary).redacted : input.summary;
      const cleanSteps = input.next_steps.map((s) => (shouldRedact ? redactSecrets(s).redacted : s));
      const cleanOpenFiles = input.open_files.map((f) => f.replace(/\0/g, ''));
      const cleanBlockers = input.blockers.map((b) => (shouldRedact ? redactSecrets(b).redacted : b));
      const handoffId = `hof_${randomUUID().slice(0, 12)}`;

      this.db
        .prepare(
          `INSERT INTO handoffs (
            id, project_id, session_id, source_agent, summary, next_steps_json,
            open_files_json, blockers_json, idempotency_key, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          handoffId,
          project.id,
          resolvedSessionId,
          input.source,
          cleanSummary,
          JSON.stringify(cleanSteps),
          JSON.stringify(cleanOpenFiles),
          JSON.stringify(cleanBlockers),
          input.idempotency_key ?? null,
          now,
        );

      const formattedParts = [
        `[${input.source}] ${cleanSummary}`,
        `Next: ${cleanSteps.join(' | ')}`,
      ];
      if (cleanOpenFiles.length > 0) {
        formattedParts.push(`Files: ${cleanOpenFiles.join(', ')}`);
      }
      if (cleanBlockers.length > 0) {
        formattedParts.push(`Blockers: ${cleanBlockers.join(' | ')}`);
      }

      const memRes = this.writeMemoryInternal(
        {
          namespace: project.namespace,
          kind: 'handoff',
          content: truncateText(formattedParts.join('\n'), 2000),
          tags: ['handoff', input.source],
          source: input.source,
          source_app: inferSourceApp(input.source),
          confidence: 0.9,
          provenance: {
            session_id: resolvedSessionId ?? undefined,
            event_id: handoffId,
            source_app: inferSourceApp(input.source),
            source_ref: `handoff:${handoffId}`,
          },
          metadata: { handoff_id: handoffId },
        },
        { trustedUserAction: false, pin: false, machineGenerated: false },
      );

      return { id: handoffId, memory_id: memRes.id, timestamp: now, deduplicated: false };
    });

    return tx();
  }

  /** Lists historical handoffs for a namespace. */
  public listHandoffs(namespace?: string, limit = 10): HandoffRecord[] {
    const safeLimit = Math.min(Math.max(limit, 1), 100);
    const rows = (
      namespace
        ? this.db
            .prepare(
              `SELECT h.*
               FROM handoffs h
               JOIN projects p ON p.id = h.project_id
               WHERE p.namespace = ?
               ORDER BY h.created_at DESC
               LIMIT ?`,
            )
            .all(namespace, safeLimit)
        : this.db.prepare('SELECT * FROM handoffs ORDER BY created_at DESC LIMIT ?').all(safeLimit)
    ) as RawHandoffRow[];

    return rows.map((r) => ({
      id: r.id,
      project_id: r.project_id,
      session_id: r.session_id,
      source_agent: r.source_agent,
      summary: r.summary,
      next_steps: parseJsonArray(r.next_steps_json),
      open_files: parseJsonArray(r.open_files_json),
      blockers: parseJsonArray(r.blockers_json),
      idempotency_key: r.idempotency_key,
      created_at: r.created_at,
    }));
  }

  /** Executes safe FTS5 BM25 search across curated memories with optional filters. */
  public searchMemories(input: SearchInput): SearchHit[] {
    const matchExpr = sanitizeFtsQuery(input.query);
    if (!matchExpr) {
      return [];
    }

    const clauses: string[] = ["m.status IN ('active', 'disputed')"];
    const params: unknown[] = [matchExpr];

    if (input.namespace) {
      clauses.push('m.namespace = ?');
      params.push(input.namespace);
    }
    if (input.kind) {
      clauses.push('m.kind = ?');
      params.push(input.kind);
    }
    if (input.source_app) {
      clauses.push(
        'EXISTS (SELECT 1 FROM memory_sources ms WHERE ms.memory_id = m.id AND ms.source_app = ?)',
      );
      params.push(input.source_app);
    }

    const limit = Math.min(Math.max(input.limit ?? 5, 1), 8);
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT m.*, bm25(memories_fts) AS rank_score
         FROM memories_fts
         JOIN memories m ON m.rowid = memories_fts.rowid
         WHERE memories_fts MATCH ?
           AND ${clauses.join(' AND ')}
         ORDER BY m.pinned DESC, rank_score ASC, m.updated_at DESC
         LIMIT ?`,
      )
      .all(...params) as Array<RawMemoryRow & { rank_score: number }>;

    return rows.map((row) => ({
      id: row.id,
      entity_type: 'memory',
      namespace: row.namespace,
      kind: row.kind,
      status: row.status,
      pinned: row.pinned === 1,
      content: truncateText(row.content, 400),
      rank: row.rank_score,
      updated_at: row.updated_at,
      provenance: this.getSourcesForMemory(row.id),
    }));
  }

  /** Searches raw messages via FTS5 BM25 with namespace isolation. */
  public searchMessages(query: string, namespace?: string, limit = 5): SearchHit[] {
    const matchExpr = sanitizeFtsQuery(query);
    if (!matchExpr) {
      return [];
    }

    const clauses: string[] = [];
    const params: unknown[] = [matchExpr];
    if (namespace) {
      clauses.push("COALESCE(p.namespace, 'global') = ?");
      params.push(namespace);
    }
    params.push(Math.min(Math.max(limit, 1), 8));

    const whereSql = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT msg.id, msg.role, msg.content, msg.created_at, s.source_app, s.id AS session_id,
                COALESCE(p.namespace, 'global') AS namespace,
                bm25(messages_fts) AS rank_score
         FROM messages_fts
         JOIN messages msg ON msg.rowid = messages_fts.rowid
         JOIN sessions s ON s.id = msg.session_id
         LEFT JOIN projects p ON p.id = s.project_id
         WHERE messages_fts MATCH ? ${whereSql}
         ORDER BY rank_score ASC
         LIMIT ?`,
      )
      .all(...params) as Array<{
      id: string;
      role: string;
      content: string;
      created_at: number | null;
      source_app: SourceApp;
      session_id: string;
      namespace: string;
      rank_score: number;
    }>;

    return rows.map((r) => ({
      id: r.id,
      entity_type: 'message',
      namespace: r.namespace,
      kind: r.role,
      content: truncateText(r.content, 400),
      rank: r.rank_score,
      updated_at: r.created_at ?? 0,
      provenance: [
        {
          id: `msgsrc_${r.id}`,
          memory_id: r.id,
          session_id: r.session_id,
          message_id: r.id,
          event_id: null,
          source_app: r.source_app,
          source_ref: `message:${r.role}`,
          captured_at: r.created_at ?? 0,
        },
      ],
    }));
  }

  /** Gets or falls back to global retention and redaction settings for a namespace. */
  public getRetentionSettings(namespace = 'global'): RetentionSettingsRecord {
    const row = this.db
      .prepare('SELECT * FROM retention_settings WHERE namespace = ?')
      .get(namespace) as
      | {
          namespace: string;
          raw_session_retention_days: number | null;
          curated_memory_retention_days: number | null;
          auto_redact_secrets: number;
          updated_at: number;
        }
      | undefined;

    if (row) {
      return {
        namespace: row.namespace,
        raw_session_retention_days: row.raw_session_retention_days,
        curated_memory_retention_days: row.curated_memory_retention_days,
        auto_redact_secrets: row.auto_redact_secrets === 1,
        updated_at: row.updated_at,
      };
    }

    if (namespace !== 'global') {
      return this.getRetentionSettings('global');
    }

    return {
      namespace: 'global',
      raw_session_retention_days: null,
      curated_memory_retention_days: null,
      auto_redact_secrets: true,
      updated_at: Date.now(),
    };
  }

  /** Updates retention/privacy rules for a namespace with audit tracking. */
  public updateRetentionSettings(
    namespace: string,
    patch: {
      raw_session_retention_days?: number | null;
      curated_memory_retention_days?: number | null;
      auto_redact_secrets?: boolean;
    },
    actor = 'cli',
  ): RetentionSettingsRecord {
    const current = this.getRetentionSettings(namespace);
    const now = Date.now();
    const next: RetentionSettingsRecord = {
      namespace,
      raw_session_retention_days:
        patch.raw_session_retention_days !== undefined
          ? patch.raw_session_retention_days
          : current.raw_session_retention_days,
      curated_memory_retention_days:
        patch.curated_memory_retention_days !== undefined
          ? patch.curated_memory_retention_days
          : current.curated_memory_retention_days,
      auto_redact_secrets:
        patch.auto_redact_secrets !== undefined ? patch.auto_redact_secrets : current.auto_redact_secrets,
      updated_at: now,
    };

    this.db
      .prepare(
        `INSERT INTO retention_settings (namespace, raw_session_retention_days, curated_memory_retention_days, auto_redact_secrets, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(namespace) DO UPDATE SET
           raw_session_retention_days = excluded.raw_session_retention_days,
           curated_memory_retention_days = excluded.curated_memory_retention_days,
           auto_redact_secrets = excluded.auto_redact_secrets,
           updated_at = excluded.updated_at`,
      )
      .run(
        next.namespace,
        next.raw_session_retention_days,
        next.curated_memory_retention_days,
        next.auto_redact_secrets ? 1 : 0,
        next.updated_at,
      );

    this.recordAudit('retention_update', 'retention_settings', namespace, actor, next);
    return next;
  }

  /** Prunes expired raw sessions and non-pinned unconfirmed memories according to independent retention limits. */
  public applyRetentionPolicy(namespace?: string): { pruned_sessions: number; pruned_memories: number } {
    const settings = this.getRetentionSettings(namespace ?? 'global');
    const now = Date.now();
    let prunedSessions = 0;
    let prunedMemories = 0;

    const tx = this.db.transaction(() => {
      if (settings.raw_session_retention_days && settings.raw_session_retention_days > 0) {
        const cutoff = now - settings.raw_session_retention_days * 86_400_000;
        const res = namespace
          ? this.db
              .prepare(
                `DELETE FROM sessions
                 WHERE captured_at < ?
                   AND project_id IN (SELECT id FROM projects WHERE namespace = ?)`,
              )
              .run(cutoff, namespace)
          : this.db.prepare('DELETE FROM sessions WHERE captured_at < ?').run(cutoff);
        prunedSessions = res.changes;
      }

      if (settings.curated_memory_retention_days && settings.curated_memory_retention_days > 0) {
        const cutoff = now - settings.curated_memory_retention_days * 86_400_000;
        const res = namespace
          ? this.db
              .prepare(
                "UPDATE memories SET status = 'archived', updated_at = ? WHERE pinned = 0 AND status != 'archived' AND updated_at < ? AND namespace = ?",
              )
              .run(now, cutoff, namespace)
          : this.db
              .prepare(
                "UPDATE memories SET status = 'archived', updated_at = ? WHERE pinned = 0 AND status != 'archived' AND updated_at < ?",
              )
              .run(now, cutoff);
        prunedMemories = res.changes;
      }
    });

    tx();
    return { pruned_sessions: prunedSessions, pruned_memories: prunedMemories };
  }

  /** Lists recent audit log records for governance inspection. */
  public listAuditLogs(limit = 50): AuditLogRecord[] {
    return this.db
      .prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?')
      .all(Math.min(Math.max(limit, 1), 200)) as AuditLogRecord[];
  }

  private recordAudit(
    action: string,
    targetType: string,
    targetId: string,
    actor: string,
    details: unknown,
  ): void {
    this.db
      .prepare(
        `INSERT INTO audit_logs (id, action, target_type, target_id, actor, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `aud_${randomUUID().slice(0, 12)}`,
        action,
        targetType,
        targetId,
        actor,
        JSON.stringify(redactUnknown(details)),
        Date.now(),
      );
  }

  private shouldRedactNamespace(namespace: string): boolean {
    return this.getRetentionSettings(namespace).auto_redact_secrets;
  }

  private ensureAgentSession(
    projectId: string,
    sourceApp: SourceApp,
    externalOrInternalId: string,
    now: number,
  ): string {
    const byId = this.db
      .prepare('SELECT id FROM sessions WHERE id = ?')
      .get(externalOrInternalId) as { id: string } | undefined;
    if (byId) {
      return byId.id;
    }

    const bySource = this.db
      .prepare('SELECT id FROM sessions WHERE source_app = ? AND source_session_id = ?')
      .get(sourceApp, externalOrInternalId) as { id: string } | undefined;
    if (bySource) {
      return bySource.id;
    }

    const sessionId = `ses_${randomUUID().slice(0, 12)}`;
    const contentHash = computeSessionContentHash(sourceApp, [
      { role: 'system', content: `agent-session:${externalOrInternalId}` },
    ]);
    this.db
      .prepare(
        `INSERT INTO sessions (
          id, project_id, source_app, source_session_id, title, url, capture_method,
          started_at, ended_at, captured_at, content_hash, metadata_json
        ) VALUES (?, ?, ?, ?, ?, NULL, 'agent_hook', ?, NULL, ?, ?, '{}')`,
      )
      .run(
        sessionId,
        projectId,
        sourceApp,
        externalOrInternalId,
        `${sourceApp} session ${externalOrInternalId}`,
        now,
        now,
        contentHash,
      );
    return sessionId;
  }

  private getSourcesForMemory(memoryId: string): MemorySourceRecord[] {
    return this.db
      .prepare(
        `SELECT id, memory_id, session_id, message_id, event_id, source_app, source_ref, captured_at
         FROM memory_sources WHERE memory_id = ? ORDER BY captured_at DESC`,
      )
      .all(memoryId) as MemorySourceRecord[];
  }

  private hydrateMemory(row: RawMemoryRow): MemoryRecord {
    return {
      id: row.id,
      project_id: row.project_id,
      namespace: row.namespace,
      kind: row.kind,
      content: row.content,
      tags: parseJsonArray(row.tags_json),
      normalized_key: row.normalized_key,
      content_hash: row.content_hash,
      status: row.status,
      confidence: row.confidence,
      pinned: row.pinned === 1,
      created_by: row.created_by,
      machine_generated: row.machine_generated === 1,
      created_at: row.created_at,
      updated_at: row.updated_at,
      supersedes_id: row.supersedes_id,
      metadata_json: row.metadata_json,
      sources: this.getSourcesForMemory(row.id),
    };
  }
}

function parseJsonArray(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function inferSourceApp(source: string): SourceApp {
  const s = source.toLowerCase();
  if (s.includes('chatgpt') || s.includes('openai')) return 'chatgpt';
  if (s.includes('claude')) return 'claude';
  if (s.includes('gemini')) return 'gemini';
  if (s.includes('opencode')) return 'opencode';
  if (s.includes('agy') || s.includes('antigravity')) return 'agy';
  if (s.includes('cli')) return 'cli';
  return 'import';
}
