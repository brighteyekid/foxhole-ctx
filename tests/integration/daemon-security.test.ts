import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildDaemonApp, createPairingCode } from '../../apps/daemon/dist/index.js';
import { resolveFoxholeConfig } from '../../packages/core/dist/index.js';
import { fact, startDaemonApp, tempDir } from '../helpers.js';

const EXT_A = 'a'.repeat(32);
const EXT_B = 'b'.repeat(32);
const origin = (id: string) => ({ origin: `chrome-extension://${id}` });

async function pair(daemon: ReturnType<typeof startDaemonApp>, id: string): Promise<string> {
  const { code } = createPairingCode(daemon.config);
  const res = await daemon.call('POST', '/v1/pair', { headers: origin(id), body: { code } });
  expect(res.statusCode).toBe(200);
  return res.json().token;
}

afterEach(() => void vi.useRealTimers());

describe('loopback binding, Host, and Origin', () => {
  it.each(['0.0.0.0', '::', '192.168.1.10', 'example.com'])('refuses to bind to %s', (host) => {
    expect(() => resolveFoxholeConfig({ FOXHOLE_CTX_HOST: host })).toThrow(/loopback-only/);
  });

  it.each([
    '127.0.0.1.evil.com',
    '127.0.0.1.evil.com:4777',
    'evil.com:4777',
    '127.0.0.1:9999',
    '127.0.0.1',
    'localhost',
    '127.0.0.1:4777@evil.example',
    'localhost.evil.com:4777',
    '0.0.0.0:4777',
    '',
  ])('rejects Host "%s" on every kind of route', async (host) => {
    const { call, localToken } = startDaemonApp();
    for (const url of ['/', '/v1/health', '/v1/projects', '/missing']) {
      expect((await call('GET', url, { token: localToken, headers: { host } })).statusCode, url).toBe(403);
    }
  });

  it.each(['127.0.0.1:4777', 'localhost:4777', '[::1]:4777'])('accepts Host %s', async (host) => {
    expect((await startDaemonApp().call('GET', '/v1/health', { headers: { host } })).statusCode).toBe(200);
  });

  it.each([
    'https://evil.com',
    'null',
    'http://127.0.0.1:4777.evil.com',
    'http://127.0.0.1:3000',
    `chrome-extension://${EXT_A}`,
  ])('blocks Origin %s even with a valid token', async (value) => {
    const { call, localToken, store } = startDaemonApp();
    for (const method of ['POST', 'OPTIONS'] as const) {
      const res = await call(method, '/v1/memories', {
        token: localToken,
        headers: { origin: value },
        body: fact('x'),
      });
      expect(res.statusCode).toBe(403);
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    }
    expect(store.listMemories()).toEqual([]);
  });

  it('sends Vary and hardening headers on every response', async () => {
    const { call } = startDaemonApp();
    for (const url of ['/', '/v1/health', '/v1/projects']) {
      expect((await call('GET', url)).headers).toMatchObject({
        vary: 'Origin',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
    }
    const csp = (await call('GET', '/')).headers['content-security-policy'];
    for (const rule of ["default-src 'self'", "script-src 'self'", "object-src 'none'", "frame-ancestors 'none'"]) {
      expect(csp).toContain(rule);
    }
  });
});

describe('tokens and pairing', () => {
  it('rejects missing, malformed, and wrong tokens with 401, then limits guessing without locking out real clients', async () => {
    const { call, localToken } = startDaemonApp();
    for (const authorization of [
      '',
      'Bearer ',
      'Bearer x',
      `Basic ${localToken}`,
      `Bearer ${localToken}x`,
      'Bearer é',
    ]) {
      expect((await call('GET', '/v1/projects', { headers: { authorization } })).statusCode).toBe(401);
    }
    let last = 0;
    for (let i = 0; i < 40; i++) last = (await call('GET', '/v1/projects', { token: `guess${i}` })).statusCode;
    expect(last).toBe(429);
    expect((await call('GET', '/v1/projects', { token: localToken })).statusCode).toBe(200);
  });

  it('expires pairing codes within two minutes', async () => {
    const daemon = startDaemonApp();
    vi.useFakeTimers({ toFake: ['Date'] });
    const { code, expires_at } = createPairingCode(daemon.config);
    expect(expires_at - Date.now()).toBeLessThanOrEqual(120_000);
    vi.setSystemTime(Date.now() + 120_001);
    expect((await daemon.call('POST', '/v1/pair', { headers: origin(EXT_A), body: { code } })).statusCode).toBe(401);
  });

  it('accepts a code once, even when two requests race', async () => {
    const daemon = startDaemonApp();
    const { code } = createPairingCode(daemon.config);
    const attempt = () => daemon.call('POST', '/v1/pair', { headers: origin(EXT_A), body: { code } });
    const codes = (await Promise.all([attempt(), attempt()])).map((r) => r.statusCode).sort();
    expect(codes).toEqual([200, 401]);
  });

  it('limits pairing attempts on loopback', async () => {
    const daemon = startDaemonApp();
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) {
      statuses.push(
        (await daemon.call('POST', '/v1/pair', { headers: origin(EXT_A), body: { code: `BAD0-000${i % 10}` } }))
          .statusCode,
      );
    }
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401));
    expect(statuses.slice(10)).toEqual([429, 429]);
  });

  it('ties a token to the extension that paired, and revokes it on unpair', async () => {
    const daemon = startDaemonApp();
    const tokenA = await pair(daemon, EXT_A);
    await pair(daemon, EXT_B);
    const projects = (id: string) => daemon.call('GET', '/v1/projects', { token: tokenA, headers: origin(id) });

    expect((await projects(EXT_A)).statusCode).toBe(200);
    expect((await projects(EXT_B)).statusCode).toBe(401);
    expect(
      (await daemon.call('POST', '/v1/unpair', { token: tokenA, headers: origin(EXT_A), body: {} })).statusCode,
    ).toBe(200);
    expect((await projects(EXT_A)).statusCode).toBe(403);
    expect((await daemon.call('GET', '/v1/projects', { token: tokenA })).statusCode).toBe(401);
  });

  it('keeps an extension token away from transcripts, settings, audit data, and project roots', async () => {
    const daemon = startDaemonApp();
    const token = await pair(daemon, EXT_A);
    for (const url of [
      '/v1/sessions',
      '/v1/sessions/x',
      '/v1/memories',
      '/v1/audit',
      '/v1/status',
      '/v1/retention',
      '/v1/events',
      '/v1/handoffs',
    ]) {
      expect((await daemon.call('GET', url, { token, headers: origin(EXT_A) })).statusCode, url).toBe(403);
    }
    await daemon.call('POST', '/v1/projects', { token, body: { name: 'demo', root_path: '/' } });
    expect(daemon.store.getProjectByNamespace('demo')!.root_path).toBeNull();

    const { id } = daemon.store.writeMemory(fact('x'));
    await daemon.call('POST', `/v1/memories/${id}/feedback`, { token, body: { action: 'archive', actor: 'cli' } });
    expect(daemon.store.listAuditLogs()[0]!.actor).toMatch(/^ext_/);
  });

  it('signs in to the dashboard with a dashboard code only, and never hands out the local token', async () => {
    const daemon = startDaemonApp();
    expect((await daemon.call('GET', '/v1/dashboard/token')).statusCode).toBe(404);

    const signIn = (code: string, headers = {}) =>
      daemon.call('POST', '/v1/dashboard/session', { body: { code }, headers });
    expect((await signIn(createPairingCode(daemon.config, 'extension').code)).statusCode).toBe(401);

    const dashboardCode = createPairingCode(daemon.config, 'dashboard').code;
    expect(
      (await daemon.call('POST', '/v1/pair', { headers: origin(EXT_A), body: { code: dashboardCode } })).statusCode,
    ).toBe(401);
    await pair(daemon, EXT_A);
    expect((await signIn(dashboardCode, origin(EXT_A))).statusCode).toBe(403);

    const session = await signIn(dashboardCode);
    expect(session.statusCode).toBe(200);
    expect(session.json().token).not.toBe(daemon.localToken);
    expect((await daemon.call('GET', '/v1/status', { token: session.json().token })).statusCode).toBe(200);
    expect((await signIn(dashboardCode)).statusCode).toBe(401);
  });

  it('repairs loose permissions on the data directory and token', () => {
    const { config, dir } = startDaemonApp();
    fs.chmodSync(dir, 0o755);
    fs.chmodSync(config.localTokenPath, 0o644);
    createPairingCode(config);
    buildDaemonApp({ store: {} as never, config });
    for (const [file, mode] of [
      [dir, 0o700],
      [config.localTokenPath, 0o600],
      [config.pairingFilePath, 0o600],
    ] as const) {
      expect(fs.statSync(file).mode & 0o777, file).toBe(mode);
    }
  });
});

describe('request handling', () => {
  it('reports malformed input as a client error and hides internal errors', async () => {
    const { call, localToken, store } = startDaemonApp();
    const json = { 'content-type': 'application/json' };
    expect((await call('POST', '/v1/memories', { token: localToken, headers: json, body: '{bad' })).statusCode).toBe(
      400,
    );
    expect(
      (await call('POST', '/v1/memories', { token: localToken, headers: { 'content-type': 'text/xml' }, body: '<a/>' }))
        .statusCode,
    ).toBe(415);

    vi.spyOn(store, 'listProjects').mockImplementation(() => {
      throw new Error('SQLITE_ERROR at /secret/path');
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const res = await call('GET', '/v1/projects', { token: localToken });
    stderr.mockRestore();
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('SQLITE');
    expect(res.body).not.toContain('/secret');
  });

  it('never returns 500 for a hostile search', async () => {
    const { call, localToken } = startDaemonApp();
    for (const query of ['foo-bar', '"unclosed', 'a:b', 'OR NOT *', "') DROP TABLE messages;--", 'a\0b']) {
      expect((await call('POST', '/v1/context/search', { token: localToken, body: { query } })).statusCode, query).toBe(
        200,
      );
    }
  });

  it('reads include_archived=false as false', async () => {
    const { call, localToken, store } = startDaemonApp();
    const { id } = store.writeMemory(fact('gone'));
    store.applyFeedback({ memory_id: id, action: 'archive', actor: 'cli' });
    const count = async (v: string) =>
      (await call('GET', `/v1/memories?include_archived=${v}`, { token: localToken })).json().memories.length;
    expect(await count('false')).toBe(0);
    expect(await count('true')).toBe(1);
  });

  it('uses only the configured home directory', () => {
    const dir = tempDir();
    const config = resolveFoxholeConfig({ FOXHOLE_CTX_HOME: dir });
    for (const file of [config.dbPath, config.localTokenPath, config.clientsFilePath, config.pairingFilePath]) {
      expect(file.startsWith(dir)).toBe(true);
    }
  });
});
