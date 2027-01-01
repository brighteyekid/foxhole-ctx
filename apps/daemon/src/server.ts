import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import {
  AgentEventInputSchema,
  BriefInputSchema,
  ContextPackInputSchema,
  FoxholeError,
  HandoffInputSchema,
  MemoryFeedbackSchema,
  MemoryKindSchema,
  MemoryStatusSchema,
  MemoryWriteSchema,
  NamespaceSchema,
  ProjectCreateSchema,
  SearchInputSchema,
  SessionAppendMessagesSchema,
  SessionImportSchema,
  SourceAppSchema,
  redactSecrets,
  sha256Hex,
  VERSION,
  type FoxholeConfig,
} from '@foxhole-ctx/core';
import { buildBrief, buildContextPack } from '@foxhole-ctx/retrieval';
import type { FoxholeStore } from '@foxhole-ctx/storage';
import { z } from 'zod';
import {
  authenticateRequest,
  consumePairingCode,
  createPairingCode,
  ensureLocalToken,
  extensionIdFromOrigin,
  isAllowedHost,
  isAllowedOrigin,
  listPairedClients,
  RateLimiter,
  redeemPairingCode,
  revokePairedClient,
  type AuthContext,
} from './auth.js';

const PairRequestSchema = z.object({
  code: z.string().trim().min(4).max(32),
  client_name: z.string().trim().min(1).max(100).default('brave-extension'),
  extension_id: z.string().trim().regex(/^[a-p]{32}$/).optional(),
});

const PairCodeRequestSchema = z.object({
  purpose: z.enum(['extension', 'dashboard']).default('extension'),
});

const DashboardSessionSchema = z.object({ code: z.string().trim().min(4).max(32) });

const DASHBOARD_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

const DASHBOARD_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

/** z.coerce.boolean() reads the string "false" as true. */
const QueryBooleanSchema = z
  .enum(['true', 'false', '1', '0'])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

const PinBodySchema = z.object({
  pinned: z.boolean(),
  actor: z.string().trim().min(1).max(64).default('user'),
});

const ResolveConflictSchema = z.object({
  winner_id: z.string().trim().min(1).max(128),
  actor: z.string().trim().min(1).max(64).default('user'),
});

const RetentionUpdateSchema = z.object({
  namespace: NamespaceSchema.default('global'),
  raw_session_retention_days: z.number().int().min(1).max(3650).nullable().optional(),
  curated_memory_retention_days: z.number().int().min(1).max(3650).nullable().optional(),
  auto_redact_secrets: z.boolean().optional(),
});

export interface DaemonAppOptions {
  store: FoxholeStore;
  config: FoxholeConfig;
  dashboardDistDir?: string;
}

/** Builds the Fastify loopback HTTP application without starting a network listener. */
export function buildDaemonApp(options: DaemonAppOptions): FastifyInstance {
  const { store, config } = options;
  ensureLocalToken(config);
  const startedAt = Date.now();
  const limiter = new RateLimiter();

  const app = Fastify({
    logger: false,
    bodyLimit: 2 * 1024 * 1024,
  });

  /** Hashes of dashboard session tokens with their expiry. Kept in memory, so a restart signs everyone out. */
  const dashboardSessions = new Map<string, number>();

  const requireAuth = (req: FastifyRequest): AuthContext => {
    const header = req.headers.authorization;
    if (header?.startsWith('Bearer ')) {
      const expiresAt = dashboardSessions.get(sha256Hex(header.slice('Bearer '.length).trim()));
      if (expiresAt !== undefined && expiresAt > Date.now()) {
        return { kind: 'local', clientId: 'dashboard' };
      }
    }

    let ctx: AuthContext;
    try {
      ctx = authenticateRequest(config, header);
    } catch (err) {
      // Counts failures only, so a guessing process cannot lock out clients with a valid token.
      limiter.check(`auth-fail:${req.ip}`, 30, 60_000);
      throw err;
    }
    const originExtensionId = extensionIdFromOrigin(req.headers.origin);
    if (originExtensionId && originExtensionId !== ctx.extensionId) {
      throw new FoxholeError('UNAUTHORIZED', 'Token was not issued to this extension.', 401);
    }
    return ctx;
  };

  /** An extension cannot choose the name that the audit log records for it. */
  const auditActor = (auth: AuthContext, requested: string): string =>
    auth.kind === 'local' ? requested : auth.clientId;

  const requireTrustedLocal = (req: FastifyRequest): AuthContext => {
    const ctx = requireAuth(req);
    if (ctx.kind !== 'local') {
      throw new FoxholeError(
        'PINNED_PROTECTED',
        'This operation requires local CLI or local dashboard authorization.',
        403,
      );
    }
    return ctx;
  };

  const getActivePort = (): number => {
    const addr = app.server.address() as AddressInfo | string | null;
    if (addr && typeof addr === 'object' && typeof addr.port === 'number' && addr.port > 0) {
      return addr.port;
    }
    return config.port;
  };

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    reply.headers({
      Vary: 'Origin',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    });

    const activePort = getActivePort();
    const hostHeader = req.headers.host;
    if (!isAllowedHost(hostHeader, activePort)) {
      throw new FoxholeError('FORBIDDEN_ORIGIN', 'Invalid Host header for loopback daemon.', 403);
    }

    const origin = req.headers.origin;
    if (origin !== undefined) {
      const pathname = req.url.split('?', 1)[0]!;
      const isPairingRoute = pathname === '/v1/pair' || pathname === '/v1/health';
      if (!isAllowedOrigin(origin, { ...config, port: activePort }, isPairingRoute)) {
        throw new FoxholeError('FORBIDDEN_ORIGIN', 'Origin not in Foxhole allowlist.', 403);
      }
      reply.header('Access-Control-Allow-Origin', origin);
      reply.header('Access-Control-Allow-Methods', 'GET, POST, PUT, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
      reply.header('Access-Control-Max-Age', '600');
    }

    if (req.method === 'OPTIONS') {
      reply.code(204).send();
      return reply;
    }
  });

  app.setErrorHandler((err: unknown, _req: FastifyRequest, reply: FastifyReply) => {
    if (err instanceof FoxholeError) {
      reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
      return;
    }
    if (err instanceof z.ZodError) {
      reply.code(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; '),
        },
      });
      return;
    }
    const fastifyErr = err as { statusCode?: number; code?: string };
    if (fastifyErr?.statusCode === 413 || fastifyErr?.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      reply.code(413).send({
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds 2 MB limit.' },
      });
      return;
    }
    if (fastifyErr?.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      reply.code(fastifyErr.statusCode).send({
        error: { code: 'VALIDATION_ERROR', message: 'Malformed request.' },
      });
      return;
    }
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    process.stderr.write(`foxhole-ctx request failed: ${redactSecrets(detail).redacted}\n`);
    reply.code(500).send({
      error: { code: 'INTERNAL_ERROR', message: 'Unexpected internal server error.' },
    });
  });

  app.get('/v1/health', async () => ({
    ok: true,
    service: 'foxhole-ctx',
    version: VERSION,
    status: 'ready',
    uptime_ms: Date.now() - startedAt,
  }));

  app.post('/v1/dashboard/session', async (req) => {
    limiter.check(`pair:${req.ip}`, 10, 60_000);
    if (extensionIdFromOrigin(req.headers.origin)) {
      throw new FoxholeError('FORBIDDEN_ORIGIN', 'Extensions cannot open a dashboard session.', 403);
    }
    consumePairingCode(config, DashboardSessionSchema.parse(req.body ?? {}).code, 'dashboard');

    const now = Date.now();
    for (const [hash, expiry] of dashboardSessions) {
      if (expiry <= now) dashboardSessions.delete(hash);
    }
    const token = randomBytes(32).toString('hex');
    dashboardSessions.set(sha256Hex(token), now + DASHBOARD_SESSION_TTL_MS);
    return { token, expires_at: now + DASHBOARD_SESSION_TTL_MS };
  });

  app.post('/v1/pair/code', async (req) => {
    requireTrustedLocal(req);
    limiter.check('pair-code', 10, 60_000);
    return createPairingCode(config, PairCodeRequestSchema.parse(req.body ?? {}).purpose);
  });

  app.post('/v1/pair', async (req) => {
    limiter.check(`pair:${req.ip}`, 10, 60_000);
    const origin = req.headers.origin;
    const parsed = PairRequestSchema.parse(req.body ?? {});
    const originExtensionId = extensionIdFromOrigin(origin);
    if (originExtensionId && parsed.extension_id && parsed.extension_id !== originExtensionId) {
      throw new FoxholeError('FORBIDDEN_ORIGIN', 'extension_id does not match the request origin.', 403);
    }
    return redeemPairingCode(
      config,
      parsed.code,
      parsed.client_name,
      originExtensionId ?? parsed.extension_id,
      origin,
    );
  });

  app.post('/v1/unpair', async (req) => {
    const auth = requireAuth(req);
    if (auth.kind !== 'extension') {
      throw new FoxholeError('VALIDATION_ERROR', 'Only a paired extension can unpair itself.', 400);
    }
    revokePairedClient(config, auth.clientId);
    return { ok: true };
  });

  app.get('/v1/status', async (req) => {
    requireTrustedLocal(req);
    const integrity = store.getIntegrityReport();
    const clients = listPairedClients(config);
    return {
      ok: integrity.ok,
      version: VERSION,
      uptime_ms: Date.now() - startedAt,
      integrity: {
        journal_mode: integrity.journal_mode,
        foreign_keys: integrity.foreign_keys === 1,
        schema_version: integrity.schema_version,
        fts_synced: integrity.fts_synced,
        fts_errors: integrity.fts_errors,
        counts: integrity.counts,
      },
      paired_clients: clients.map((c) => ({
        client_id: c.clientId,
        client_name: c.clientName,
        extension_id: c.extensionId ?? null,
        last_used_at: c.lastUsedAt,
      })),
    };
  });

  app.get('/v1/projects', async (req) => {
    requireAuth(req);
    return { projects: store.listProjects() };
  });

  app.post('/v1/projects', async (req) => {
    const auth = requireAuth(req);
    const parsed = ProjectCreateSchema.parse(req.body ?? {});
    // Repointing a project's root changes which context agents load, so an extension cannot do it.
    return { project: store.ensureProject(auth.kind === 'local' ? parsed : { ...parsed, root_path: undefined }) };
  });

  app.post('/v1/projects/resolve', async (req) => {
    requireAuth(req);
    const body = z.object({ root_path: z.string().trim().min(1).max(512) }).parse(req.body ?? {});
    return { project: store.resolveProjectForPath(body.root_path) };
  });

  app.post('/v1/sessions/import', async (req) => {
    const auth = requireAuth(req);
    limiter.check(`import:${auth.clientId}`, 30, 60_000);
    const parsed = SessionImportSchema.parse(req.body ?? {});
    return store.importSession(parsed, auth.clientId);
  });

  app.post('/v1/sessions/:id/messages', async (req) => {
    const auth = requireAuth(req);
    limiter.check(`append:${auth.clientId}`, 60, 60_000);
    const params = z.object({ id: z.string().trim().min(1).max(128) }).parse(req.params);
    const parsed = SessionAppendMessagesSchema.parse(req.body ?? {});
    return store.appendSessionMessages(params.id, parsed, auth.clientId);
  });

  app.get('/v1/sessions', async (req) => {
    requireTrustedLocal(req);
    const query = z
      .object({
        namespace: NamespaceSchema.optional(),
        source_app: SourceAppSchema.optional(),
        limit: z.coerce.number().int().min(1).max(200).default(30),
      })
      .parse(req.query ?? {});
    return { sessions: store.listSessions(query) };
  });

  app.get('/v1/sessions/:id', async (req) => {
    requireTrustedLocal(req);
    const params = z.object({ id: z.string().trim().min(1).max(128) }).parse(req.params);
    return store.getSessionWithMessages(params.id);
  });

  app.get('/v1/context/:namespace', async (req) => {
    requireAuth(req);
    const params = z.object({ namespace: NamespaceSchema }).parse(req.params);
    const query = z
      .object({
        query: z.string().trim().min(1).max(500).optional(),
        max_chars: z.coerce.number().int().min(500).max(32000).optional(),
        mode: z.enum(['brief', 'pack']).default('pack'),
      })
      .parse(req.query ?? {});

    if (query.mode === 'brief') {
      const validated = BriefInputSchema.parse({
        namespace: params.namespace,
        max_chars: query.max_chars ?? 6000,
      });
      return buildBrief(store, validated.namespace, validated.max_chars);
    }

    const validated = ContextPackInputSchema.parse({
      namespace: params.namespace,
      query: query.query,
      max_chars: query.max_chars ?? 8000,
    });
    return buildContextPack(store, {
      namespace: validated.namespace,
      query: validated.query,
      maxChars: validated.max_chars,
    });
  });

  app.post('/v1/context/search', async (req) => {
    requireAuth(req);
    const parsed = SearchInputSchema.parse(req.body ?? {});
    const memories = store.searchMemories(parsed);
    const messages = store.searchMessages(parsed.query, parsed.namespace, parsed.limit);
    return {
      query: parsed.query,
      memories,
      messages,
    };
  });

  app.get('/v1/memories', async (req) => {
    requireTrustedLocal(req);
    const query = z
      .object({
        namespace: NamespaceSchema.optional(),
        kind: MemoryKindSchema.optional(),
        status: MemoryStatusSchema.optional(),
        include_archived: QueryBooleanSchema,
        pinned_only: QueryBooleanSchema,
        limit: z.coerce.number().int().min(1).max(500).default(100),
      })
      .parse(req.query ?? {});
    return {
      memories: store.listMemories({
        namespace: query.namespace,
        kind: query.kind,
        status: query.status,
        includeArchived: query.include_archived,
        pinnedOnly: query.pinned_only,
        limit: query.limit,
      }),
    };
  });

  app.post('/v1/memories', async (req) => {
    const auth = requireAuth(req);
    limiter.check(`mem:${auth.clientId}`, 60, 60_000);
    const parsed = MemoryWriteSchema.parse(req.body ?? {});
    return store.writeMemory(parsed, {
      trustedUserAction: false,
      pin: false,
      machineGenerated: false,
    });
  });

  app.post('/v1/memories/:id/feedback', async (req) => {
    const auth = requireAuth(req);
    const params = z.object({ id: z.string().trim().min(1).max(128) }).parse(req.params);
    const body = z
      .object({
        action: MemoryFeedbackSchema.shape.action,
        reason: MemoryFeedbackSchema.shape.reason,
        superseded_by: MemoryFeedbackSchema.shape.superseded_by,
        actor: MemoryFeedbackSchema.shape.actor,
      })
      .parse(req.body ?? {});

    const memory = store.applyFeedback(
      {
        memory_id: params.id,
        action: body.action,
        reason: body.reason,
        superseded_by: body.superseded_by,
        actor: auditActor(auth, body.actor),
      },
      { trustedUserAction: auth.kind === 'local' },
    );
    return { memory };
  });

  app.post('/v1/memories/:id/pin', async (req) => {
    const auth = requireTrustedLocal(req);
    const params = z.object({ id: z.string().trim().min(1).max(128) }).parse(req.params);
    const body = PinBodySchema.parse(req.body ?? {});
    return { memory: store.setMemoryPinned(params.id, body.pinned, body.actor || auth.clientId) };
  });

  app.post('/v1/memories/:id/resolve', async (req) => {
    const auth = requireTrustedLocal(req);
    const params = z.object({ id: z.string().trim().min(1).max(128) }).parse(req.params);
    const body = ResolveConflictSchema.parse(req.body ?? {});
    return store.resolveConflict(params.id, body.winner_id, body.actor || auth.clientId);
  });

  app.post('/v1/events', async (req) => {
    const auth = requireAuth(req);
    limiter.check(`events:${auth.clientId}`, 120, 60_000);
    const parsed = AgentEventInputSchema.parse(req.body ?? {});
    return store.recordEvent(parsed);
  });

  app.get('/v1/events', async (req) => {
    requireTrustedLocal(req);
    const query = z
      .object({
        namespace: NamespaceSchema.optional(),
        limit: z.coerce.number().int().min(1).max(200).default(30),
      })
      .parse(req.query ?? {});
    return { events: store.listEvents(query.namespace, query.limit) };
  });

  app.post('/v1/handoffs', async (req) => {
    const auth = requireAuth(req);
    limiter.check(`handoffs:${auth.clientId}`, 60, 60_000);
    const parsed = HandoffInputSchema.parse(req.body ?? {});
    return store.createHandoff(parsed);
  });

  app.get('/v1/handoffs', async (req) => {
    requireTrustedLocal(req);
    const query = z
      .object({
        namespace: NamespaceSchema.optional(),
        limit: z.coerce.number().int().min(1).max(100).default(20),
      })
      .parse(req.query ?? {});
    return { handoffs: store.listHandoffs(query.namespace, query.limit) };
  });

  app.get('/v1/retention', async (req) => {
    requireTrustedLocal(req);
    const query = z.object({ namespace: NamespaceSchema.default('global') }).parse(req.query ?? {});
    return { settings: store.getRetentionSettings(query.namespace) };
  });

  app.put('/v1/retention', async (req) => {
    const auth = requireTrustedLocal(req);
    const body = RetentionUpdateSchema.parse(req.body ?? {});
    return {
      settings: store.updateRetentionSettings(body.namespace, body, auth.clientId),
    };
  });

  app.post('/v1/retention/prune', async (req) => {
    requireTrustedLocal(req);
    const body = z.object({ namespace: NamespaceSchema.optional() }).parse(req.body ?? {});
    return store.applyRetentionPolicy(body.namespace);
  });

  app.get('/v1/audit', async (req) => {
    requireTrustedLocal(req);
    const query = z.object({ limit: z.coerce.number().int().min(1).max(200).default(50) }).parse(req.query ?? {});
    return { audit_logs: store.listAuditLogs(query.limit) };
  });

  if (options.dashboardDistDir && fs.existsSync(options.dashboardDistDir)) {
    const dashDir = options.dashboardDistDir;
    const serveAsset = (filename: string, contentType: string, reply: FastifyReply) => {
      const target = path.join(dashDir, filename);
      if (!fs.existsSync(target)) {
        reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Dashboard asset missing.' } });
        return;
      }
      reply
        .header('Content-Type', contentType)
        .header('Content-Security-Policy', DASHBOARD_CSP)
        .send(fs.readFileSync(target, 'utf8'));
    };

    app.get('/', async (_req, reply) => serveAsset('index.html', 'text/html; charset=utf-8', reply));
    app.get('/logo.svg', async (_req, reply) => serveAsset('logo.svg', 'image/svg+xml', reply));
    app.get('/app.js', async (_req, reply) => serveAsset('app.js', 'application/javascript; charset=utf-8', reply));
    app.get('/styles.css', async (_req, reply) => serveAsset('styles.css', 'text/css; charset=utf-8', reply));
  }

  return app;
}
