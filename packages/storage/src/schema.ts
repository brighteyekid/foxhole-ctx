import path from 'node:path';
import { ensurePrivateDir, writePrivateFile } from '@foxhole-ctx/core';
import type Database from 'better-sqlite3';

export interface Migration {
  version: number;
  name: string;
  destructive?: boolean;
  up: (db: Database.Database) => void;
}

const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version    INTEGER PRIMARY KEY,
  name       TEXT NOT NULL,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  namespace  TEXT NOT NULL UNIQUE,
  root_path  TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id                TEXT PRIMARY KEY,
  project_id        TEXT REFERENCES projects(id) ON DELETE SET NULL,
  source_app        TEXT NOT NULL CHECK (source_app IN ('chatgpt', 'claude', 'gemini', 'opencode', 'agy', 'cli', 'import')),
  source_session_id TEXT,
  title             TEXT,
  url               TEXT,
  capture_method    TEXT NOT NULL CHECK (capture_method IN ('extension', 'agent_hook', 'mcp', 'cli', 'import')),
  started_at        INTEGER,
  ended_at          INTEGER,
  captured_at       INTEGER NOT NULL,
  content_hash      TEXT NOT NULL,
  metadata_json     TEXT NOT NULL DEFAULT '{}'
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_provider_id
  ON sessions(source_app, source_session_id)
  WHERE source_session_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_sessions_content_hash
  ON sessions(source_app, project_id, content_hash);

CREATE INDEX IF NOT EXISTS idx_sessions_captured_at
  ON sessions(captured_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id            TEXT PRIMARY KEY,
  session_id    TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  sequence      INTEGER NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool', 'unknown')),
  content       TEXT NOT NULL,
  created_at    INTEGER,
  content_hash  TEXT NOT NULL,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  UNIQUE(session_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_messages_session_seq
  ON messages(session_id, sequence ASC);

CREATE TABLE IF NOT EXISTS memories (
  id                TEXT PRIMARY KEY,
  project_id        TEXT REFERENCES projects(id) ON DELETE SET NULL,
  namespace         TEXT NOT NULL,
  kind              TEXT NOT NULL CHECK (kind IN ('fact', 'decision', 'constraint', 'task', 'status', 'preference', 'handoff', 'open_question')),
  content           TEXT NOT NULL,
  tags_json         TEXT NOT NULL DEFAULT '[]',
  normalized_key    TEXT,
  content_hash      TEXT NOT NULL UNIQUE,
  status            TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded', 'archived', 'disputed')),
  confidence        REAL NOT NULL DEFAULT 0.85,
  pinned            INTEGER NOT NULL DEFAULT 0,
  created_by        TEXT NOT NULL,
  machine_generated INTEGER NOT NULL DEFAULT 0,
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  supersedes_id     TEXT REFERENCES memories(id) ON DELETE SET NULL,
  metadata_json     TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_memories_ns_kind_status
  ON memories(namespace, kind, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_memories_norm_key
  ON memories(namespace, normalized_key)
  WHERE normalized_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_memories_pinned
  ON memories(pinned, namespace, updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_sources (
  id            TEXT PRIMARY KEY,
  memory_id     TEXT NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  session_id    TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  message_id    TEXT REFERENCES messages(id) ON DELETE SET NULL,
  event_id      TEXT,
  source_app    TEXT NOT NULL CHECK (source_app IN ('chatgpt', 'claude', 'gemini', 'opencode', 'agy', 'cli', 'import')),
  source_ref    TEXT,
  captured_at   INTEGER NOT NULL,
  session_key   TEXT GENERATED ALWAYS AS (COALESCE(session_id, '')) STORED,
  message_key   TEXT GENERATED ALWAYS AS (COALESCE(message_id, '')) STORED,
  event_key     TEXT GENERATED ALWAYS AS (COALESCE(event_id, '')) STORED,
  ref_key       TEXT GENERATED ALWAYS AS (COALESCE(source_ref, '')) STORED,
  UNIQUE(memory_id, session_key, message_key, event_key, source_app, ref_key)
);

CREATE INDEX IF NOT EXISTS idx_memory_sources_memory
  ON memory_sources(memory_id);

CREATE TABLE IF NOT EXISTS agent_events (
  id              TEXT PRIMARY KEY,
  project_id      TEXT REFERENCES projects(id) ON DELETE SET NULL,
  session_id      TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  agent           TEXT NOT NULL,
  event_type      TEXT NOT NULL CHECK (event_type IN ('session_started', 'task_started', 'task_updated', 'file_changed', 'command_result', 'error', 'decision', 'session_ended', 'handoff')),
  summary         TEXT NOT NULL,
  payload_json    TEXT NOT NULL DEFAULT '{}',
  idempotency_key TEXT,
  created_at      INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_events_idem
  ON agent_events(idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_agent_events_proj_time
  ON agent_events(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS handoffs (
  id              TEXT PRIMARY KEY,
  project_id      TEXT REFERENCES projects(id) ON DELETE SET NULL,
  session_id      TEXT REFERENCES sessions(id) ON DELETE SET NULL,
  source_agent    TEXT NOT NULL,
  summary         TEXT NOT NULL,
  next_steps_json TEXT NOT NULL,
  open_files_json TEXT NOT NULL DEFAULT '[]',
  blockers_json   TEXT NOT NULL DEFAULT '[]',
  idempotency_key TEXT,
  created_at      INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_handoffs_idem
  ON handoffs(idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_handoffs_proj_time
  ON handoffs(project_id, created_at DESC);

CREATE TABLE IF NOT EXISTS audit_logs (
  id           TEXT PRIMARY KEY,
  action       TEXT NOT NULL,
  target_type  TEXT NOT NULL,
  target_id    TEXT NOT NULL,
  actor        TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  created_at   INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_time
  ON audit_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS retention_settings (
  namespace                      TEXT PRIMARY KEY,
  raw_session_retention_days     INTEGER,
  curated_memory_retention_days  INTEGER,
  auto_redact_secrets            INTEGER NOT NULL DEFAULT 1,
  updated_at                     INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
  content,
  content='messages',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
END;

CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, content) VALUES ('delete', old.rowid, old.content);
  INSERT INTO messages_fts(rowid, content) VALUES (new.rowid, new.content);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
  content,
  tags_json,
  namespace,
  content='memories',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, content, tags_json, namespace)
  VALUES (new.rowid, new.content, new.tags_json, new.namespace);
END;

CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, tags_json, namespace)
  VALUES ('delete', old.rowid, old.content, old.tags_json, old.namespace);
END;

CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, content, tags_json, namespace)
  VALUES ('delete', old.rowid, old.content, old.tags_json, old.namespace);
  INSERT INTO memories_fts(rowid, content, tags_json, namespace)
  VALUES (new.rowid, new.content, new.tags_json, new.namespace);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS agent_events_fts USING fts5(
  summary,
  payload_json,
  content='agent_events',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS agent_events_ai AFTER INSERT ON agent_events BEGIN
  INSERT INTO agent_events_fts(rowid, summary, payload_json)
  VALUES (new.rowid, new.summary, new.payload_json);
END;

CREATE TRIGGER IF NOT EXISTS agent_events_ad AFTER DELETE ON agent_events BEGIN
  INSERT INTO agent_events_fts(agent_events_fts, rowid, summary, payload_json)
  VALUES ('delete', old.rowid, old.summary, old.payload_json);
END;

CREATE TRIGGER IF NOT EXISTS agent_events_au AFTER UPDATE ON agent_events BEGIN
  INSERT INTO agent_events_fts(agent_events_fts, rowid, summary, payload_json)
  VALUES ('delete', old.rowid, old.summary, old.payload_json);
  INSERT INTO agent_events_fts(rowid, summary, payload_json)
  VALUES (new.rowid, new.summary, new.payload_json);
END;

CREATE VIRTUAL TABLE IF NOT EXISTS handoffs_fts USING fts5(
  summary,
  next_steps_json,
  content='handoffs',
  content_rowid='rowid',
  tokenize='porter unicode61'
);

CREATE TRIGGER IF NOT EXISTS handoffs_ai AFTER INSERT ON handoffs BEGIN
  INSERT INTO handoffs_fts(rowid, summary, next_steps_json)
  VALUES (new.rowid, new.summary, new.next_steps_json);
END;

CREATE TRIGGER IF NOT EXISTS handoffs_ad AFTER DELETE ON handoffs BEGIN
  INSERT INTO handoffs_fts(handoffs_fts, rowid, summary, next_steps_json)
  VALUES ('delete', old.rowid, old.summary, old.next_steps_json);
END;

CREATE TRIGGER IF NOT EXISTS handoffs_au AFTER UPDATE ON handoffs BEGIN
  INSERT INTO handoffs_fts(handoffs_fts, rowid, summary, next_steps_json)
  VALUES ('delete', old.rowid, old.summary, old.next_steps_json);
  INSERT INTO handoffs_fts(rowid, summary, next_steps_json)
  VALUES (new.rowid, new.summary, new.next_steps_json);
END;
`;

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial_v2_schema',
    destructive: false,
    up: (db) => {
      db.exec(SCHEMA_V1_SQL);
      const now = Date.now();
      db.prepare(
        `INSERT OR IGNORE INTO projects (id, name, namespace, root_path, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?)`,
      ).run('proj_global', 'Global', 'global', now, now);

      db.prepare(
        `INSERT OR IGNORE INTO retention_settings (namespace, raw_session_retention_days, curated_memory_retention_days, auto_redact_secrets, updated_at)
         VALUES ('global', NULL, NULL, 1, ?)`,
      ).run(now);
    },
  },
];

export const LATEST_SCHEMA_VERSION = Math.max(...MIGRATIONS.map((m) => m.version));

/** Returns the applied schema version, or 0 for a database without Foxhole tables. */
export function readSchemaVersion(db: Database.Database): number {
  const hasMigrationsTable = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
    .get();
  if (!hasMigrationsTable) {
    return 0;
  }
  return (db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_migrations').get() as { v: number }).v;
}

/** Switches to WAL, retrying because SQLite ignores busy_timeout for this step when several processes open a new file. */
function enableWal(db: Database.Database): void {
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      db.pragma('journal_mode = WAL');
      return;
    } catch (err) {
      if (!(err as { code?: string }).code?.startsWith('SQLITE_BUSY') || Date.now() > deadline) {
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

/** Applies pragmas and sequential SQLite migrations, backing up before any destructive migration. */
export function runMigrations(db: Database.Database, dbPath: string): number {
  db.pragma('busy_timeout = 5000');
  enableWal(db);
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');

  for (const migration of MIGRATIONS) {
    const currentVersion = readSchemaVersion(db);
    if (migration.version <= currentVersion) {
      continue;
    }

    if (migration.destructive && currentVersion > 0) {
      const backupDir = path.join(path.dirname(dbPath), 'backups');
      ensurePrivateDir(backupDir);
      // serialize() includes uncheckpointed WAL pages and, unlike VACUUM INTO, keeps the rowids FTS5 refers to.
      writePrivateFile(path.join(backupDir, `pre-migration-v${migration.version}-${Date.now()}.db`), db.serialize());
    }

    db.transaction(() => {
      // Another process may have migrated while this one waited for the write lock.
      if (readSchemaVersion(db) >= migration.version) {
        return;
      }
      migration.up(db);
      db.prepare('INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)').run(
        migration.version,
        migration.name,
        Date.now(),
      );
    }).immediate();
  }

  return readSchemaVersion(db);
}
