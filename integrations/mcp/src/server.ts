import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  AgentEventInputSchema,
  BriefInputSchema,
  CapturedMessageInputSchema,
  ContextPackInputSchema,
  HandoffInputSchema,
  MemoryFeedbackSchema,
  MemoryKindSchema,
  MemoryWriteSchema,
  NamespaceSchema,
  ProvenanceInputSchema,
  SearchInputSchema,
  SessionImportSchema,
  SourceAppSchema,
  resolveFoxholeConfig,
  type FoxholeConfig,
} from '@foxhole-ctx/core';
import { z } from 'zod';
import { FoxholeBackendClient } from './client.js';

/** Creates an MCP Server instance registering the 7 bounded Foxhole Context tools. */
export function createFoxholeMcpServer(
  config: FoxholeConfig = resolveFoxholeConfig(),
): { server: McpServer; backend: FoxholeBackendClient } {
  const backend = new FoxholeBackendClient(config);

  const server = new McpServer({
    name: 'foxhole-ctx',
    version: '2.0.0',
  });

  server.tool(
    'ctx_brief',
    'Retrieve a deterministic, bounded Markdown brief for a project namespace with global and project pinned constraints first.',
    {
      namespace: NamespaceSchema,
      max_chars: BriefInputSchema.shape.max_chars.optional(),
    },
    async (args) => {
      const input = BriefInputSchema.parse(args);
      const pack = await backend.getBrief(input.namespace, input.max_chars);
      return {
        content: [{ type: 'text', text: pack.markdown }],
      };
    },
  );

  server.tool(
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
      const result = await backend.search(input);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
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
      provenance: ProvenanceInputSchema.optional(),
    },
    async (args) => {
      const input = MemoryWriteSchema.parse(args);
      const result = await backend.writeMemory(input);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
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
      const result = await backend.createHandoff(input);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    'ctx_session',
    'Create or incrementally update a session record with messages or agent events using idempotency keys.',
    {
      namespace: NamespaceSchema.default('global'),
      source_app: SourceAppSchema,
      source_session_id: SessionImportSchema.shape.source_session_id.optional(),
      title: SessionImportSchema.shape.title.optional(),
      url: SessionImportSchema.shape.url.optional(),
      messages: z.array(CapturedMessageInputSchema).max(500).optional(),
      events: z.array(AgentEventInputSchema.omit({ namespace: true })).max(100).optional(),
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

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ session: sessionResult, events: eventResults }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    'ctx_context',
    'Return a task-tailored bounded context pack combining pinned constraints, tasks, handoffs, query-ranked memories, and sources.',
    {
      namespace: NamespaceSchema,
      query: ContextPackInputSchema.shape.query.optional(),
      max_chars: ContextPackInputSchema.shape.max_chars.optional(),
    },
    async (args) => {
      const input = ContextPackInputSchema.parse(args);
      const pack = await backend.getContextPack(input.namespace, input.query, input.max_chars);
      return {
        content: [{ type: 'text', text: JSON.stringify(pack, null, 2) }],
      };
    },
  );

  server.tool(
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
      const updated = await backend.applyFeedback(input);
      return {
        content: [{ type: 'text', text: JSON.stringify(updated, null, 2) }],
      };
    },
  );

  return { server, backend };
}

/** Starts the Foxhole MCP server over stdio, keeping stdout clean for JSON-RPC messages. */
export async function runMcpStdioServer(): Promise<void> {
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
