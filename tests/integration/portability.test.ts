import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FoxholeAgyAdapter } from '../../packages/adapters/agy/dist/index.js';
import { resolveFoxholeConfig } from '../../packages/core/dist/index.js';
import { FAKE_SECRETS, REPO_ROOT, startDaemonApp, tempDir } from '../helpers.js';

const read = (file: string) => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');

describe('portability', () => {
  it('runs the AGY hook and MCP commands from any checkout and any home directory', () => {
    const home = tempDir();
    fs.symlinkSync(REPO_ROOT, path.join(home, 'foxhole-ctx'));
    const env = { PATH: process.env.PATH, HOME: home };

    const hooks = JSON.parse(read('integrations/agy/hooks.json'))['foxhole-ctx-lifecycle'];
    const commands = new Set<string>([
      hooks.SessionStart[0].command,
      hooks.PostToolUse[0].hooks[0].command,
      hooks.Stop[0].command,
    ]);
    for (const command of commands) {
      for (const variant of [env, { ...env, HOME: tempDir(), FOXHOLE_CTX_ROOT: REPO_ROOT }]) {
        expect(execFileSync('sh', ['-c', command], { env: variant, input: '{}', encoding: 'utf8' })).toBe('{}\n');
      }
    }

    const mcp = JSON.parse(read('integrations/agy/mcp_config.json')).mcpServers['foxhole-ctx'];
    for (const variant of [env, { ...env, HOME: tempDir(), FOXHOLE_CTX_ROOT: REPO_ROOT }]) {
      const res = spawnSync(mcp.command, mcp.args, { env: variant, input: '', encoding: 'utf8' });
      expect(res).toMatchObject({ status: 0, stdout: '' });
    }
  });

  it('runs ctx doctor and ctx dashboard against a fresh home directory', () => {
    const home = tempDir();
    const ctx = (...args: string[]) =>
      spawnSync(process.execPath, [path.join(REPO_ROOT, 'cli/dist/cli.js'), ...args], {
        // Port 9 is never the daemon, so a daemon that is running on this machine is not contacted.
        env: { PATH: process.env.PATH, HOME: home, FOXHOLE_CTX_PORT: '9' },
        encoding: 'utf8',
      });
    const doctor = ctx('doctor');
    expect(doctor.status, doctor.stderr).toBe(0);
    expect(JSON.parse(doctor.stdout)).toMatchObject({ ok: true, database: { fts_synced: true, fts_errors: [] } });
    expect(ctx('dashboard').stdout).toMatch(/^Open http:\/\/127\.0\.0\.1:9\/#code=[0-9A-F]{4}-[0-9A-F]{4}\n/);
    for (const file of fs.readdirSync(path.join(home, '.foxhole-ctx'))) {
      expect(fs.statSync(path.join(home, '.foxhole-ctx', file)).mode & 0o077, file).toBe(0);
    }
  });

  it('keeps the OpenCode config private when it registers the plugin', () => {
    const home = tempDir();
    const config = path.join(home, '.config/opencode/opencode.json');
    fs.mkdirSync(path.dirname(config), { recursive: true });
    fs.writeFileSync(config, '{"provider":{"x":1}}', { mode: 0o600 });
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts/wire-opencode.mjs')], {
      env: { ...process.env, HOME: home },
    });
    expect(JSON.parse(fs.readFileSync(config, 'utf8'))).toEqual({
      provider: { x: 1 },
      plugins: [path.join(REPO_ROOT, 'integrations/opencode-plugin')],
    });
    expect(fs.statSync(config).mode & 0o777).toBe(0o600);
  });
});

describe('AGY retry queue', () => {
  it('redacts queued requests and drops ones the daemon will never accept', async () => {
    const config = { ...resolveFoxholeConfig({ FOXHOLE_CTX_HOME: tempDir() }), port: 9 };
    const event = (summary: string) => ({
      conversationId: 'c',
      agentId: 'agy',
      workspacePath: '/x/demo',
      eventType: 'error' as const,
      summary,
      payload: { note: FAKE_SECRETS.github },
    });
    await new FoxholeAgyAdapter({ config }).onEvent(event('offline'));
    const queueFile = path.join(config.homeDir, 'agy-retry-queue.json');
    expect(fs.readFileSync(queueFile, 'utf8')).not.toContain(FAKE_SECRETS.github);

    const daemon = startDaemonApp();
    await daemon.app.listen({ host: '127.0.0.1', port: 0 });
    const port = (daemon.app.server.address() as { port: number }).port;
    const queue = JSON.parse(fs.readFileSync(queueFile, 'utf8'));
    queue.unshift({ method: 'POST', route: '/v1/events', body: { bad: true }, queuedAt: 1 });
    fs.writeFileSync(path.join(daemon.dir, 'agy-retry-queue.json'), JSON.stringify(queue));

    expect(await new FoxholeAgyAdapter({ config: { ...daemon.config, port } }).flushRetryQueue()).toBe(1);
    expect(daemon.store.listEvents()).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(daemon.dir, 'agy-retry-queue.json'), 'utf8'))).toEqual([]);
  });
});
