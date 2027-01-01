import { Console } from 'node:console';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import {
  AgentEventInputSchema,
  BriefInputSchema,
  CapturedMessageInputSchema,
  ContextPackInputSchema,
  FoxholeError,
  HandoffInputSchema,
  MemoryFeedbackSchema,
  MemoryKindSchema,
  MemoryWriteSchema,
  NamespaceSchema,
  ProvenanceInputSchema,
  SearchInputSchema,
  SessionImportSchema,
  SourceAppSchema,
  redactSecrets,
  resolveFoxholeConfig,
  VERSION,
  type FoxholeConfig,
  type SearchHit,
} from '@foxhole-ctx/core';
import { z } from 'zod';
import { FoxholeBackendClient } from './client.js';

const MAX_INPUT_CHARS = 2_000_000;
const MAX_OUTPUT_CHARS = 40_000;
const MAX_SEARCH_CHARS = 24_000;

/** Caps any tool response, so that one call cannot fill an agent's context window. */
function respond(value: unknown): CallToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return {
    content: [
      {
        type: 'text',
        text:
          text.length <= MAX_OUTPUT_CHARS
            ? text
            : JSON.stringify({ truncated: true, preview: text.slice(0, MAX_OUTPUT_CHARS / 4) }),
      },
    ],
  };
}

/** Errors reach the agent as a code and a message. Paths, secrets, and stack traces stay out. */
function respondWithError(err: unknown): CallToolResult {
  let code = 'INTERNAL_ERROR';
  let message = 'Unexpected internal error.';
  if (err instanceof FoxholeError) {
    code = err.code;
    message = err.message;
  } else if (err instanceof z.ZodError) {
    code = 'VALIDATION_ERROR';
    message = err.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ');
  } else {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    process.stderr.write(`foxhole-ctx MCP tool failed: ${redactSecrets(detail).redacted}\n`);
  }
  const safeMessage = redactSecrets(message.slice(0, 2000))
    .redacted.replace(/(?:[A-Za-z]:\\|(?<![\w:/])\/)[^\s"'`;,)]+/g, '[path]')
    .slice(0, 500);
  return { ...respond({ error: { code, message: safeMessage } }), isError: true };
}

function trimProvenance(hits: SearchHit[]): SearchHit[] {
  return hits.map((hit) => ({ ...hit, provenance: hit.provenance.slice(0, 3) }));
}

/** Creates an MCP Server instance registering the 7 bounded Foxhole Context tools. */
export function createFoxholeMcpServer(config: FoxholeConfig = resolveFoxholeConfig()): {
  server: McpServer;
  backend: FoxholeBackendClient;
} {
  const backend = new FoxholeBackendClient(config);

  const server = new McpServer({
    name: 'foxhole-ctx',
    version: VERSION,
  });

  /** Registers a tool that rejects unknown arguments and oversized input, and never leaks raw errors. */
  const tool = <Shape extends z.ZodRawShape>(
    name: string,
    description: string,
    shape: Shape,
    handler: (args: z.infer<z.ZodObject<Shape>>) => Promise<unknown>,
  ): void => {
    const inputSchema: z.ZodTypeAny = z.object(shape).strict();
    server.registerTool(name, { description, inputSchema }, async (args: unknown) => {
      try {
        if (JSON.stringify(args).length > MAX_INPUT_CHARS) {
          throw new FoxholeError('PAYLOAD_TOO_LARGE', 'Tool input exceeds 2 MB.', 413);
        }
        return respond(await handler(args as z.infer<z.ZodObject<Shape>>));
      } catch (err) {
        return respondWithError(err);
      }
    });
  };

  tool(
    'ctx_brief',
    'Retrieve a deterministic, bounded Markdown brief for a project namespace with global and project pinned constraints first.',
    {
      namespace: NamespaceSchema,
      max_chars: BriefInputSchema.shape.max_chars.optional(),
    },
    async (args) => {
      const input = BriefInputSchema.parse(args);
      const pack = await backend.getBrief(input.namespace, input.max_chars);
      return pack.markdown;
    },
  );

  tool(
    'ctx_search',
    'Search curated memories and transcripts using safe FTS5 BM25 ranking with provenance and strict result caps.',
    {
      query: SearchInputSchema.shape.query,
      namespace: NamespaceSchema.optional(),
      kind: MemoryKindSchema.optional(),
      source_app: SourceAppSchema.optional(),
      limit: SearchInputSchema.shape.limit.optional(),
    },
    async (args) => {
      const input = SearchInputSchema.parse(args);
      const found = await backend.search(input);
      const result = {
        memories: trimProvenance(found.memories),
        messages: trimProvenance(found.messages),
        truncated: false,
      };
      // Transcript matches go first, because curated memories are the more useful half.
      while (JSON.stringify(result).length > MAX_SEARCH_CHARS && result.memories.length + result.messages.length > 1) {
        (result.messages.length > 0 ? result.messages : result.memories).pop();
        result.truncated = true;
      }
      return result;
    },
  );

  tool(
    'ctx_write',
    'Write a candidate fact, decision, constraint, task, status, preference, handoff, or open_question. Agent writes cannot pin or overwrite pinned facts.',
    {
      namespace: NamespaceSchema,
      kind: MemoryKindSchema,
      content: MemoryWriteSchema.shape.content,
      tags: MemoryWriteSchema.shape.tags.optional(),
      source: MemoryWriteSchema.shape.source,
      source_app: SourceAppSchema.optional(),
      normalized_key: MemoryWriteSchema.shape.normalized_key.optional(),
      provenance: ProvenanceInputSchema.strict().optional(),
    },
    async (args) => {
      const input = MemoryWriteSchema.parse(args);
      const result = await backend.writeMemory(input);
      return { ...result, conflict_ids: result.conflict_ids.slice(0, 20) };
    },
  );

  tool(
    'ctx_handoff',
    'Persist a structured session handoff with summary, next_steps, open_files, and blockers.',
    {
      namespace: NamespaceSchema,
      summary: HandoffInputSchema.shape.summary,
      next_steps: HandoffInputSchema.shape.next_steps,
      open_files: HandoffInputSchema.shape.open_files.optional(),
      blockers: HandoffInputSchema.shape.blockers.optional(),
      source: HandoffInputSchema.shape.source,
      session_id: HandoffInputSchema.shape.session_id.optional(),
      idempotency_key: HandoffInputSchema.shape.idempotency_key.optional(),
    },
    async (args) => {
      const input = HandoffInputSchema.parse(args);
      return backend.createHandoff(input);
    },
  );

  tool(
    'ctx_session',
    'Create or incrementally update a session record with messages or agent events using idempotency keys.',
    {
      namespace: NamespaceSchema.default('global'),
      source_app: SourceAppSchema,
      source_session_id: SessionImportSchema.shape.source_session_id.optional(),
      title: SessionImportSchema.shape.title.optional(),
      url: SessionImportSchema.shape.url.optional(),
      messages: z.array(CapturedMessageInputSchema.strict()).max(500).optional(),
      events: z
        .array(AgentEventInputSchema.omit({ namespace: true }).strict())
        .max(100)
        .optional(),
      idempotency_key: SessionImportSchema.shape.idempotency_key.optional(),
    },
    async (args) => {
      const ns = NamespaceSchema.parse(args.namespace ?? 'global');
      let sessionResult = null;
      if (args.messages && args.messages.length > 0) {
        const parsedSession = SessionImportSchema.parse({
          namespace: ns,
          source_app: args.source_app,
          source_session_id: args.source_session_id,
          title: args.title,
          url: args.url,
          capture_method: 'mcp',
          messages: args.messages,
          idempotency_key: args.idempotency_key,
        });
        sessionResult = await backend.importSession(parsedSession);
      }

      const eventResults = [];
      if (args.events && args.events.length > 0) {
        for (const ev of args.events) {
          const parsedEvent = AgentEventInputSchema.parse({
            ...ev,
            namespace: ns,
            session_id: ev.session_id ?? sessionResult?.session_id,
          });
          eventResults.push(await backend.recordEvent(parsedEvent));
        }
      }

      return { session: sessionResult, events: eventResults };
    },
  );

  tool(
    'ctx_context',
    'Return a task-tailored bounded context pack combining pinned constraints, tasks, handoffs, query-ranked memories, and sources.',
    {
      namespace: NamespaceSchema,
      query: ContextPackInputSchema.shape.query.optional(),
      max_chars: ContextPackInputSchema.shape.max_chars.optional(),
    },
    async (args) => {
      const input = ContextPackInputSchema.parse(args);
      return backend.getContextPack(input.namespace, input.query, input.max_chars);
    },
  );

  tool(
    'ctx_feedback',
    'Apply confirm, reject, supersede, or archive feedback to a memory. Cannot modify pinned facts from MCP.',
    {
      memory_id: MemoryFeedbackSchema.shape.memory_id,
      action: MemoryFeedbackSchema.shape.action,
      reason: MemoryFeedbackSchema.shape.reason.optional(),
      superseded_by: MemoryFeedbackSchema.shape.superseded_by.optional(),
      actor: MemoryFeedbackSchema.shape.actor.optional(),
    },
    async (args) => {
      const input = MemoryFeedbackSchema.parse(args);
      const { sources: _sources, metadata_json: _metadata, ...memory } = await backend.applyFeedback(input);
      return memory;
    },
  );

  return { server, backend };
}

/** Starts the Foxhole MCP server over stdio, keeping stdout clean for JSON-RPC messages. */
export async function runMcpStdioServer(): Promise<void> {
  // stdout carries JSON-RPC only, so a stray console.log in any dependency must not reach it.
  globalThis.console = new Console(process.stderr, process.stderr);
  const { server, backend } = createFoxholeMcpServer();
  const transport = new StdioServerTransport();

  const cleanup = async () => {
    await server.close();
    backend.close();
  };

  process.once('SIGINT', () => void cleanup().finally(() => process.exit(0)));
  process.once('SIGTERM', () => void cleanup().finally(() => process.exit(0)));

  await server.connect(transport);
  process.stderr.write('foxhole-ctx MCP stdio server connected\n');
}
