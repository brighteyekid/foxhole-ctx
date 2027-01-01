import { spawn } from 'node:child_process';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureLocalToken } from '../../apps/daemon/dist/index.js';
import { resolveFoxholeConfig } from '../../packages/core/dist/index.js';
import { FoxholeBackendClient } from '../../integrations/mcp/dist/index.js';
import { fact, FAKE_SECRETS, openStore, REPO_ROOT, tempDir } from '../helpers.js';

interface Frame {
  jsonrpc: string;
  id?: number;
  result?: any;
  error?: { code: number; message: string };
}

/** Talks raw JSON-RPC to "ctx serve", so that every byte on stdout is checked rather than skipped by a client. */
function startServer(home = tempDir()) {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'cli/dist/cli.js'), 'serve'], {
    env: { PATH: process.env.PATH, HOME: home, FOXHOLE_CTX_HOME: home, FOXHOLE_CTX_DB: path.join(home, 'test.db') },
  });
  let stdout = '';
  let stderr = '';
  const waiting = new Map<number, (frame: Frame) => void>();
  let parsed = 0;
  child.stderr.on('data', (d) => (stderr += d));
  child.stdout.on('data', (d) => {
    stdout += d;
    const lines = stdout.split('\n').slice(0, -1);
    for (const line of lines.slice(parsed)) {
      parsed++;
      const frame = JSON.parse(line) as Frame;
      if (frame.id !== undefined) waiting.get(frame.id)?.(frame);
    }
  });

  let nextId = 1;
  const send = (message: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (method: string, params: object = {}) =>
    new Promise<Frame>((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      send({ id, method, params });
    });
  const tool = async (name: string, args: object) => {
    const { result } = await request('tools/call', { name, arguments: args });
    return { isError: Boolean(result.isError), text: result.content[0].text as string };
  };
  const initialize = async () => {
    const res = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    send({ method: 'notifications/initialized' });
    return res;
  };
  const stop = () =>
    new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
      child.on('close', (code) => resolve({ code, stdout, stderr }));
      child.stdin.end();
    });
  return { home, initialize, request, stop, tool };
}

describe('ctx serve over stdio', () => {
  it('emits only valid JSON-RPC frames through initialize, tools/list, and tools/call', async () => {
    const server = startServer();
    const init = await server.initialize();
    expect(init.result.serverInfo.name).toBe('foxhole-ctx');

    const { tools } = (await server.request('tools/list')).result;
    expect(tools.map((t: { name: string }) => t.name).sort()).toEqual([
      'ctx_brief',
      'ctx_context',
      'ctx_feedback',
      'ctx_handoff',
      'ctx_search',
      'ctx_session',
      'ctx_write',
    ]);
    for (const t of tools) expect(t.inputSchema.additionalProperties, t.name).toBe(false);

    const written = JSON.parse(
      (
        await server.tool('ctx_write', {
          namespace: 'demo',
          kind: 'decision',
          content: 'Use foo-bar for http://x',
          source: 'test',
        })
      ).text,
    );
    expect(written.status).toBe('created');
    const found = JSON.parse((await server.tool('ctx_search', { query: 'foo-bar' })).text);
    expect(found.memories[0].id).toBe(written.id);
    expect((await server.tool('ctx_brief', { namespace: 'demo' })).text).toContain('Use foo-bar');

    const { code, stdout, stderr } = await server.stop();
    expect(code).toBe(0);
    const lines = stdout.trimEnd().split('\n');
    expect(lines).toHaveLength(5);
    for (const line of lines) expect(JSON.parse(line).jsonrpc).toBe('2.0');
    expect(stderr).toContain('MCP stdio server connected');
  });

  it('rejects malformed, oversized, and unknown arguments on all seven tools', async () => {
    const server = startServer();
    await server.initialize();
    const ns = 'demo';
    const write = { namespace: ns, kind: 'fact', content: 'x', source: 't' };
    const handoff = { namespace: ns, summary: 's', next_steps: ['n'], source: 't' };
    const bad: Array<[string, object]> = [
      ['ctx_brief', { namespace: ns, max_chars: 32_001 }],
      ['ctx_brief', { namespace: '../etc' }],
      ['ctx_search', { query: 'x'.repeat(501) }],
      ['ctx_search', { query: 'x', limit: 9 }],
      ['ctx_search', { query: 'x', limit: 1.5 }],
      ['ctx_search', { query: { $ne: 1 } }],
      ['ctx_write', { ...write, content: 'x'.repeat(2001) }],
      ['ctx_write', { ...write, kind: 'nonsense' }],
      ['ctx_write', { ...write, pinned: true }],
      ['ctx_write', { ...write, provenance: { extra: 1 } }],
      ['ctx_handoff', { ...handoff, next_steps: Array(11).fill('n') }],
      ['ctx_session', { source_app: 'netscape' }],
      ['ctx_session', { source_app: 'agy', messages: Array(501).fill({ sequence: 0, role: 'user', content: 'x' }) }],
      ['ctx_context', { namespace: ns, depth: 3 }],
      ['ctx_feedback', { memory_id: 'x', action: 'delete' }],
    ];
    for (const [name, args] of bad) {
      const res = await server.tool(name, args);
      expect(res.isError, `${name} ${JSON.stringify(args).slice(0, 80)}`).toBe(true);
      expect(res.text).not.toMatch(/\n\s+at |node_modules|\.js:/);
      expect(res.text.length).toBeLessThan(2000);
    }
    expect((await server.stop()).code).toBe(0);
  });

  it('returns structured errors without paths or secrets, and bounded results', async () => {
    const home = tempDir();
    const store = openStore(path.join(home, 'test.db'));
    for (let i = 0; i < 12; i++) {
      store.writeMemory(fact(`needle ${i} ${'x'.repeat(1900)}`));
      for (let j = 0; j < 30; j++) {
        store.writeMemory(
          fact(`needle ${i} ${'x'.repeat(1900)}`, { provenance: { source_ref: `${j}${'r'.repeat(500)}` } }),
        );
      }
    }
    const server = startServer(home);
    await server.initialize();

    const missing = await server.tool('ctx_feedback', {
      memory_id: `/srv/private/.foxhole-ctx/${FAKE_SECRETS.github}`,
      action: 'archive',
    });
    expect(missing.isError).toBe(true);
    expect(JSON.parse(missing.text).error.code).toBe('NOT_FOUND');
    expect(missing.text).not.toContain('/srv');
    expect(missing.text).not.toContain(FAKE_SECRETS.github);

    const search = await server.tool('ctx_search', { query: 'needle', limit: 8 });
    expect(search.text.length).toBeLessThanOrEqual(24_100);
    expect(JSON.parse(search.text).memories.length).toBeGreaterThan(0);
    const context = await server.tool('ctx_context', { namespace: 'demo', max_chars: 32_000 });
    expect(context.text.length).toBeLessThanOrEqual(40_000);
    await server.stop();
  });
});

describe('daemon client', () => {
  async function clientFor(handler: http.RequestListener) {
    const server = http.createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const config = {
      ...resolveFoxholeConfig({ FOXHOLE_CTX_HOME: tempDir() }),
      port: (server.address() as AddressInfo).port,
    };
    ensureLocalToken(config);
    const client = new FoxholeBackendClient(config);
    return {
      client,
      close: () => {
        client.close();
        server.closeAllConnections();
        server.close();
      },
    };
  }

  it('does not repeat a write directly when the daemon took it but never answered', async () => {
    const { client, close } = await clientFor((req) => void req.socket.destroy());
    try {
      await expect(client.writeMemory(fact('once'))).rejects.toThrow(/did not confirm/);
      expect(client.getStoreDirect().listMemories()).toEqual([]);
      expect((await client.search({ query: 'once', limit: 5 })).memories).toEqual([]);
    } finally {
      close();
    }
  });

  it('writes directly when the daemon is not running', async () => {
    const { client, close } = await clientFor(() => undefined);
    close();
    try {
      expect((await client.writeMemory(fact('offline'))).status).toBe('created');
    } finally {
      client.close();
    }
  });
});
