import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '../../integrations/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js';
import { StdioClientTransport } from '../../integrations/mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDaemonApp, ensureLocalToken } from '../../apps/daemon/dist/index.js';
import { FoxholeAgyAdapter, processAgyHookPayload } from '../../packages/adapters/agy/dist/index.js';
import { createOpenCodePlugin, type OpenCodePluginApi } from '../../packages/adapters/opencode/dist/index.js';
import { resolveFoxholeConfig } from '../../packages/core/dist/index.js';
import { FoxholeStore } from '../../packages/storage/dist/index.js';

const tempDirs: string[] = [];

function makeTempEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxhole-int-'));
  tempDirs.push(dir);
  const workspace = path.join(dir, 'sample-workspace');
  fs.mkdirSync(workspace, { recursive: true });
  return { dir, workspace, dbPath: path.join(dir, 'context.db') };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('MCP stdio server, OpenCode v2.4.5 plugin, and AGY v1.5.31 adapter', () => {
  it('boots MCP server over stdio, lists all 7 tools, and executes bounded CRUD', async () => {
    const { dir, dbPath } = makeTempEnv();
    const cliPath = path.resolve(import.meta.dirname, '../../cli/dist/cli.js');

    // Seed one pinned fact directly via FoxholeStore to verify MCP pin protection
    const seedStore = new FoxholeStore(dbPath);
    const pinned = seedStore.writeMemory(
      {
        namespace: 'mcp-proj',
        kind: 'constraint',
        content: 'MCP pinned immutable rule',
        tags: ['rule'],
        source: 'cli',
        confidence: 1,
      },
      { trustedUserAction: true, pin: true },
    );
    seedStore.close();

    const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [cliPath, 'serve'],
      env: {
        ...process.env,
        FOXHOLE_CTX_HOME: dir,
        FOXHOLE_CTX_DB: dbPath,
      },
    });

    await client.connect(transport);
    try {
      const list = await client.listTools();
      const names = list.tools.map((t) => t.name).sort();
      expect(names).toEqual([
        'ctx_brief',
        'ctx_context',
        'ctx_feedback',
        'ctx_handoff',
        'ctx_search',
        'ctx_session',
        'ctx_write',
      ]);

      const writeRes = await client.callTool({
        name: 'ctx_write',
        arguments: {
          namespace: 'mcp-proj',
          kind: 'decision',
          content: 'Use MCP stdio transport cleanly',
          tags: ['mcp'],
          source: 'vitest',
        },
      });
      const writeJson = JSON.parse((writeRes.content[0] as { text: string }).text);
      expect(writeJson.status).toBe('created');
      expect(writeJson.pinned).toBe(false);

      // Pin protection over MCP: archiving pinned memory fails cleanly
      const feedbackRes = await client.callTool({
        name: 'ctx_feedback',
        arguments: {
          memory_id: pinned.id,
          action: 'archive',
          actor: 'untrusted-mcp',
        },
      });
      expect(feedbackRes.isError).toBe(true);

      const briefRes = await client.callTool({
        name: 'ctx_brief',
        arguments: { namespace: 'mcp-proj' },
      });
      const briefText = (briefRes.content[0] as { text: string }).text;
      expect(briefText).toContain('MCP pinned immutable rule');
      expect(briefText).toContain('Use MCP stdio transport cleanly');

      const handoffRes = await client.callTool({
        name: 'ctx_handoff',
        arguments: {
          namespace: 'mcp-proj',
          summary: 'Finished MCP verification',
          next_steps: ['Wire OpenCode'],
          open_files: ['integrations/mcp/src/server.ts'],
          source: 'vitest',
        },
      });
      expect(JSON.parse((handoffRes.content[0] as { text: string }).text).id).toMatch(/^hof_/);
    } finally {
      await client.close();
    }
  });

  it('wires OpenCode v2.4.5 plugin hooks against daemon and degrades gracefully when offline', async () => {
    const { dir, workspace, dbPath } = makeTempEnv();
    const config = resolveFoxholeConfig({
      ...process.env,
      FOXHOLE_CTX_HOME: dir,
      FOXHOLE_CTX_DB: dbPath,
      FOXHOLE_CTX_HOST: '127.0.0.1',
      FOXHOLE_CTX_PORT: '0',
    });
    ensureLocalToken(config);
    const store = new FoxholeStore(config.dbPath);
    const app = buildDaemonApp({ store, config });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const actualPort = Number(new URL(address).port);
    const liveConfig = { ...config, port: actualPort };

    // Pre-seed project + decision from Brave
    const proj = store.resolveProjectForPath(workspace);
    store.writeMemory(
      {
        namespace: proj.namespace,
        kind: 'decision',
        content: 'Brave decision: Use Zod validation at daemon boundaries',
        tags: ['brave'],
        source: 'chatgpt',
        provenance: { source_app: 'chatgpt', source_ref: 'brave-tab' },
        confidence: 0.9,
      },
      { trustedUserAction: false },
    );

    const contextHooks: Array<(p: any) => Promise<void> | void> = [];
    const toolAfterHooks: Array<(p: any) => Promise<void> | void> = [];
    const eventPushQueue: any[] = [];
    let endStream = false;

    const fakeOpenCodeApi: OpenCodePluginApi = {
      location: { directory: workspace, worktree: workspace },
      session: {
        async hook(name, fn) {
          if (name === 'context') contextHooks.push(fn);
          return { async dispose() {} };
        },
      },
      tool: {
        async hook(name, fn) {
          if (name === 'execute.after') toolAfterHooks.push(fn);
          return { async dispose() {} };
        },
      },
      event: {
        subscribe() {
          return {
            async *[Symbol.asyncIterator]() {
              while (!endStream || eventPushQueue.length > 0) {
                if (eventPushQueue.length > 0) {
                  yield eventPushQueue.shift();
                } else {
                  await new Promise((r) => setTimeout(r, 20));
                }
              }
            },
          };
        },
      },
    };

    const plugin = createOpenCodePlugin({ config: liveConfig });
    expect(plugin.id).toBe('foxhole-ctx');
    const dispose = await plugin.setup(fakeOpenCodeApi);

    try {
      const system: string[] = [];
      await contextHooks[0]!({ sessionID: 'ses_oc_1', system });
      expect(system.length).toBe(1);
      expect(system[0]).toContain('Brave decision: Use Zod validation');

      await toolAfterHooks[0]!({
        tool: 'edit',
        sessionID: 'ses_oc_1',
        agent: 'boss',
        id: 'call_1',
        input: { filePath: path.join(workspace, 'src/auth.ts') },
        status: 'completed',
      });

      eventPushQueue.push({
        type: 'session.execution.succeeded',
        data: { sessionID: 'ses_oc_1' },
      });
      await new Promise((r) => setTimeout(r, 80));

      const events = store.listEvents(proj.namespace, 10);
      expect(events.some((e) => e.event_type === 'file_changed' && e.summary.includes('src/auth.ts'))).toBe(true);
      const handoffs = store.listHandoffs(proj.namespace, 10);
      expect(handoffs.length).toBe(1);
      expect(handoffs[0]!.source_agent).toBe('opencode');

      // Stop daemon and verify fail-open behavior (no thrown exception)
      await app.close();
      const offlineSystem: string[] = [];
      await expect(contextHooks[0]!({ sessionID: 'ses_oc_2', system: offlineSystem })).resolves.toBeUndefined();
      expect(offlineSystem.length).toBe(0);
    } finally {
      endStream = true;
      await dispose();
      store.close();
    }
  });

  it('runs AGY hooks, isolates parallel agents, and flushes offline retry queue', async () => {
    const { dir, workspace, dbPath } = makeTempEnv();
    const config = resolveFoxholeConfig({
      ...process.env,
      FOXHOLE_CTX_HOME: dir,
      FOXHOLE_CTX_DB: dbPath,
      FOXHOLE_CTX_HOST: '127.0.0.1',
      FOXHOLE_CTX_PORT: '0',
    });
    ensureLocalToken(config);
    const store = new FoxholeStore(config.dbPath);
    const app = buildDaemonApp({ store, config });
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const actualPort = Number(new URL(address).port);
    const liveConfig = { ...config, port: actualPort };

    const adapter = new FoxholeAgyAdapter({ config: liveConfig });
    const proj = store.resolveProjectForPath(workspace);
    store.writeMemory(
      {
        namespace: proj.namespace,
        kind: 'fact',
        content: 'Shared project fact for AGY agents',
        tags: [],
        source: 'cli',
        confidence: 1,
      },
      { trustedUserAction: true, pin: true },
    );

    try {
      const startOut = await processAgyHookPayload(
        {
          hookEventName: 'SessionStart',
          conversationId: 'agy-conv-1',
          workspacePaths: [workspace],
          modelName: 'gemini-4',
        },
        adapter,
      );
      expect(JSON.stringify(startOut)).toContain('Shared project fact for AGY agents');

      // Parallel agents write separate tool events and separate handoffs
      await processAgyHookPayload(
        {
          hookEventName: 'PostToolUse',
          conversationId: 'agy-conv-1',
          workspacePaths: [workspace],
          modelName: 'worker-a',
          stepIdx: 1,
          toolCall: { name: 'edit_file', args: { Path: 'a.ts' } },
        },
        adapter,
      );
      await processAgyHookPayload(
        {
          hookEventName: 'PostToolUse',
          conversationId: 'agy-conv-2',
          workspacePaths: [workspace],
          modelName: 'worker-b',
          stepIdx: 1,
          toolCall: { name: 'edit_file', args: { Path: 'b.ts' } },
        },
        adapter,
      );

      await processAgyHookPayload(
        {
          hookEventName: 'Stop',
          conversationId: 'agy-conv-1',
          workspacePaths: [workspace],
          modelName: 'worker-a',
          continuationActive: false,
        },
        adapter,
      );
      await processAgyHookPayload(
        {
          hookEventName: 'Stop',
          conversationId: 'agy-conv-2',
          workspacePaths: [workspace],
          modelName: 'worker-b',
          continuationActive: false,
        },
        adapter,
      );

      const handoffs = store.listHandoffs(proj.namespace, 10);
      expect(handoffs.length).toBe(2);
      expect(handoffs.map((h) => h.source_agent).sort()).toEqual(['agy:worker-a', 'agy:worker-b']);

      // Simulate daemon temporary outage -> queue retry -> flush on reconnect
      await app.close();
      await adapter.onEvent({
        conversationId: 'agy-conv-3',
        agentId: 'agy:offline-worker',
        workspacePath: workspace,
        eventType: 'decision',
        summary: 'Queued decision while daemon temporarily offline',
        idempotencyKey: 'agy:offline:1',
      });

      const app2 = buildDaemonApp({ store, config: liveConfig });
      await app2.listen({ host: '127.0.0.1', port: actualPort });
      try {
        const flushed = await adapter.flushRetryQueue();
        expect(flushed).toBeGreaterThanOrEqual(1);
        const hits = store.searchMemories({ query: 'Queued decision', namespace: proj.namespace, limit: 5 });
        expect(hits.length).toBe(1);
      } finally {
        await app2.close();
      }
    } finally {
      store.close();
    }
  });
});
