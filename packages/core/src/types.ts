import { z } from 'zod';

export const SOURCE_APPS = [
  'chatgpt',
  'claude',
  'gemini',
  'opencode',
  'agy',
  'cli',
  'import',
] as const;

export type SourceApp = (typeof SOURCE_APPS)[number];
export const SourceAppSchema = z.enum(SOURCE_APPS);

export const CAPTURE_METHODS = [
  'extension',
  'agent_hook',
  'mcp',
  'cli',
  'import',
] as const;

export type CaptureMethod = (typeof CAPTURE_METHODS)[number];
export const CaptureMethodSchema = z.enum(CAPTURE_METHODS);

export const MESSAGE_ROLES = [
  'user',
  'assistant',
  'system',
  'tool',
  'unknown',
] as const;

export type MessageRole = (typeof MESSAGE_ROLES)[number];
export const MessageRoleSchema = z.enum(MESSAGE_ROLES);

export const MEMORY_KINDS = [
  'fact',
  'decision',
  'constraint',
  'task',
  'status',
  'preference',
  'handoff',
  'open_question',
] as const;

export type MemoryKind = (typeof MEMORY_KINDS)[number];
export const MemoryKindSchema = z.enum(MEMORY_KINDS);

export const MEMORY_STATUSES = [
  'active',
  'superseded',
  'archived',
  'disputed',
] as const;

export type MemoryStatus = (typeof MEMORY_STATUSES)[number];
export const MemoryStatusSchema = z.enum(MEMORY_STATUSES);

export const AGENT_EVENT_TYPES = [
  'session_started',
  'task_started',
  'task_updated',
  'file_changed',
  'command_result',
  'error',
  'decision',
  'session_ended',
  'handoff',
] as const;

export type AgentEventType = (typeof AGENT_EVENT_TYPES)[number];
export const AgentEventTypeSchema = z.enum(AGENT_EVENT_TYPES);

export const FEEDBACK_ACTIONS = [
  'confirm',
  'reject',
  'supersede',
  'archive',
] as const;

export type FeedbackAction = (typeof FEEDBACK_ACTIONS)[number];
export const FeedbackActionSchema = z.enum(FEEDBACK_ACTIONS);

export const NamespaceSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((val) => !val.includes('..') && !val.includes('\\') && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(val), {
    message: 'Invalid namespace format; must start with alphanumeric and contain no path traversal.',
  });

export const ProjectCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  namespace: NamespaceSchema.optional(),
  root_path: z.string().trim().min(1).max(512).optional(),
});

export const CapturedMessageInputSchema = z.object({
  id: z.string().trim().min(1).max(128).optional(),
  sequence: z.number().int().min(0),
  role: MessageRoleSchema,
  content: z.string().min(1).max(32000),
  created_at: z.number().int().nonnegative().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const SessionImportSchema = z.object({
  namespace: NamespaceSchema.default('global'),
  source_app: SourceAppSchema,
  source_session_id: z.string().trim().min(1).max(256).optional(),
  title: z.string().trim().max(300).optional(),
  url: z.string().trim().max(2048).optional(),
  capture_method: CaptureMethodSchema.default('extension'),
  started_at: z.number().int().nonnegative().optional(),
  ended_at: z.number().int().nonnegative().optional(),
  messages: z.array(CapturedMessageInputSchema).min(1).max(500),
  metadata: z.record(z.string(), z.unknown()).optional(),
  extract_memories: z.boolean().default(true),
  idempotency_key: z.string().trim().min(1).max(256).optional(),
});

export const SessionAppendMessagesSchema = z.object({
  messages: z.array(CapturedMessageInputSchema).min(1).max(500),
  ended_at: z.number().int().nonnegative().optional(),
  extract_memories: z.boolean().default(true),
  idempotency_key: z.string().trim().min(1).max(256).optional(),
});

export const ProvenanceInputSchema = z.object({
  session_id: z.string().trim().min(1).max(128).optional(),
  message_id: z.string().trim().min(1).max(128).optional(),
  event_id: z.string().trim().min(1).max(128).optional(),
  source_app: SourceAppSchema.optional(),
  source_ref: z.string().trim().min(1).max(512).optional(),
});

export const MemoryWriteSchema = z.object({
  namespace: NamespaceSchema,
  kind: MemoryKindSchema,
  content: z.string().trim().min(1).max(2000),
  tags: z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  source: z.string().trim().min(1).max(128),
  source_app: SourceAppSchema.optional(),
  normalized_key: z.string().trim().min(1).max(160).optional(),
  confidence: z.number().min(0).max(1).default(0.85),
  provenance: ProvenanceInputSchema.optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
});

export const MemoryFeedbackSchema = z.object({
  memory_id: z.string().trim().min(1).max(128),
  action: FeedbackActionSchema,
  reason: z.string().trim().max(500).optional(),
  superseded_by: z.string().trim().min(1).max(128).optional(),
  actor: z.string().trim().min(1).max(128).default('agent'),
});

export const AgentEventInputSchema = z.object({
  namespace: NamespaceSchema.default('global'),
  session_id: z.string().trim().min(1).max(128).optional(),
  agent: z.string().trim().min(1).max(128),
  event_type: AgentEventTypeSchema,
  summary: z.string().trim().min(1).max(2000),
  payload: z.record(z.string(), z.unknown()).default({}),
  idempotency_key: z.string().trim().min(1).max(256).optional(),
});

export const HandoffInputSchema = z.object({
  namespace: NamespaceSchema,
  summary: z.string().trim().min(1).max(1500),
  next_steps: z.array(z.string().trim().min(1).max(500)).min(1).max(10),
  open_files: z.array(z.string().trim().min(1).max(512)).max(50).default([]),
  blockers: z.array(z.string().trim().min(1).max(500)).max(20).default([]),
  source: z.string().trim().min(1).max(128),
  session_id: z.string().trim().min(1).max(128).optional(),
  idempotency_key: z.string().trim().min(1).max(256).optional(),
});

export const BriefInputSchema = z.object({
  namespace: NamespaceSchema,
  max_chars: z.number().int().min(500).max(32000).default(6000),
});

export const ContextPackInputSchema = z.object({
  namespace: NamespaceSchema,
  query: z.string().trim().min(1).max(500).optional(),
  max_chars: z.number().int().min(500).max(32000).default(8000),
});

export const SearchInputSchema = z.object({
  query: z.string().trim().min(1).max(500),
  namespace: NamespaceSchema.optional(),
  kind: MemoryKindSchema.optional(),
  source_app: SourceAppSchema.optional(),
  limit: z.number().int().min(1).max(8).default(5),
});

export type FoxholeErrorCode =
  | 'VALIDATION_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_ORIGIN'
  | 'PINNED_PROTECTED'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'RATE_LIMITED'
  | 'PAYLOAD_TOO_LARGE'
  | 'PATH_TRAVERSAL'
  | 'INTERNAL_ERROR';

/** Structured application error carrying stable HTTP/MCP error codes. */
export class FoxholeError extends Error {
  public readonly code: FoxholeErrorCode;
  public readonly statusCode: number;

  constructor(code: FoxholeErrorCode, message: string, statusCode = 400) {
    super(message);
    this.name = 'FoxholeError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface ProjectRecord {
  id: string;
  name: string;
  namespace: string;
  root_path: string | null;
  created_at: number;
  updated_at: number;
}

export interface SessionRecord {
  id: string;
  project_id: string | null;
  source_app: SourceApp;
  source_session_id: string | null;
  title: string | null;
  url: string | null;
  capture_method: CaptureMethod;
  started_at: number | null;
  ended_at: number | null;
  captured_at: number;
  content_hash: string;
  metadata_json: string;
}

export interface MessageRecord {
  id: string;
  session_id: string;
  sequence: number;
  role: MessageRole;
  content: string;
  created_at: number | null;
  content_hash: string;
  metadata_json: string;
}

export interface MemorySourceRecord {
  id: string;
  memory_id: string;
  session_id: string | null;
  message_id: string | null;
  event_id: string | null;
  source_app: SourceApp;
  source_ref: string | null;
  captured_at: number;
}

export interface MemoryRecord {
  id: string;
  project_id: string | null;
  namespace: string;
  kind: MemoryKind;
  content: string;
  tags: string[];
  normalized_key: string | null;
  content_hash: string;
  status: MemoryStatus;
  confidence: number;
  pinned: boolean;
  created_by: string;
  machine_generated: boolean;
  created_at: number;
  updated_at: number;
  supersedes_id: string | null;
  metadata_json: string;
  sources?: MemorySourceRecord[];
}

export interface AgentEventRecord {
  id: string;
  project_id: string | null;
  session_id: string | null;
  agent: string;
  event_type: AgentEventType;
  summary: string;
  payload_json: string;
  idempotency_key: string | null;
  created_at: number;
}

export interface HandoffRecord {
  id: string;
  project_id: string | null;
  session_id: string | null;
  source_agent: string;
  summary: string;
  next_steps: string[];
  open_files: string[];
  blockers: string[];
  idempotency_key: string | null;
  created_at: number;
}

export interface AuditLogRecord {
  id: string;
  action: string;
  target_type: string;
  target_id: string;
  actor: string;
  details_json: string;
  created_at: number;
}

export interface RetentionSettingsRecord {
  namespace: string;
  raw_session_retention_days: number | null;
  curated_memory_retention_days: number | null;
  auto_redact_secrets: boolean;
  updated_at: number;
}

export interface SearchHit {
  id: string;
  entity_type: 'memory' | 'message' | 'handoff' | 'event';
  namespace: string;
  kind: string;
  status?: MemoryStatus;
  pinned?: boolean;
  content: string;
  rank: number;
  updated_at: number;
  provenance: MemorySourceRecord[];
}

export interface ContextPackResult {
  namespace: string;
  generated_at: number;
  markdown: string;
  total_chars: number;
  max_chars: number;
  truncated: boolean;
  included_counts: {
    pinned: number;
    tasks: number;
    decisions: number;
    handoffs: number;
    relevant: number;
    disputed: number;
    events: number;
  };
  omitted_counts: {
    pinned: number;
    tasks: number;
    decisions: number;
    handoffs: number;
    relevant: number;
    disputed: number;
    events: number;
  };
}
