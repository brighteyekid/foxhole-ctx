import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildDaemonApp, ensureLocalToken } from '../../apps/daemon/dist/index.js';
import { resolveFoxholeConfig } from '../../packages/core/dist/index.js';
import { FoxholeStore } from '../../packages/storage/dist/index.js';

const tempDirs: string[] = [];

function setupDaemon() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxhole-daemon-test-'));
  tempDirs.push(dir);
  const config = resolveFoxholeConfig({
    ...process.env,
    FOXHOLE_CTX_HOME: dir,
    FOXHOLE_CTX_DB: path.join(dir, 'context.db'),
    FOXHOLE_CTX_PORT: '4777',
  });
  const localToken = ensureLocalToken(config);
  const store = new FoxholeStore(config.dbPath);
  const app = buildDaemonApp({ store, config });
  return { app, store, config, localToken, dir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Foxhole Daemon HTTP API & security boundaries', () => {
  it('exposes clean /v1/health without leaking paths or secrets and blocks invalid hosts/origins', async () => {
    const { app, store } = setupDaemon();
    try {
      const health = await app.inject({
        method: 'GET',
        url: '/v1/health',
        headers: { host: '127.0.0.1:4777' },
      });
      expect(health.statusCode).toBe(200);
      const body = health.json();
      expect(body.ok).toBe(true);
      expect(JSON.stringify(body)).not.toContain('context.db');

      // DNS rebinding Host block
      const badHost = await app.inject({
        method: 'GET',
        url: '/v1/health',
        headers: { host: 'evil.attacker.com:4777' },
      });
      expect(badHost.statusCode).toBe(403);

      // Untrusted browser origin block (never wildcard CORS)
      const badOrigin = await app.inject({
        method: 'POST',
        url: '/v1/memories',
        headers: {
          host: '127.0.0.1:4777',
          origin: 'https://evil.example',
        },
      });
      expect(badOrigin.statusCode).toBe(403);
      expect(badOrigin.headers['access-control-allow-origin']).toBeUndefined();

      // Unauthenticated write blocked
      const unauth = await app.inject({
        method: 'POST',
        url: '/v1/memories',
        headers: { host: '127.0.0.1:4777' },
        payload: { namespace: 'x', kind: 'fact', content: 'test', source: 'x' },
      });
      expect(unauth.statusCode).toBe(401);
    } finally {
      await app.close();
      store.close();
    }
  });

  it('pairs Brave extension via one-time pairing code and isolates pin privileges', async () => {
    const { app, store, localToken } = setupDaemon();
    const extOrigin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    try {
      const codeRes = await app.inject({
        method: 'POST',
        url: '/v1/pair/code',
        headers: {
          host: '127.0.0.1:4777',
          authorization: `Bearer ${localToken}`,
        },
        payload: {},
      });
      expect(codeRes.statusCode).toBe(200);
      const { code } = codeRes.json() as { code: string };

      const pairRes = await app.inject({
        method: 'POST',
        url: '/v1/pair',
        headers: {
          host: '127.0.0.1:4777',
          origin: extOrigin,
        },
        payload: { code, client_name: 'brave-extension', extension_id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
      });
      expect(pairRes.statusCode).toBe(200);
      expect(pairRes.headers['access-control-allow-origin']).toBe(extOrigin);
      const { token: extToken } = pairRes.json() as { token: string };

      // Replay of same one-time code fails
      const replay = await app.inject({
        method: 'POST',
        url: '/v1/pair',
        headers: { host: '127.0.0.1:4777', origin: extOrigin },
        payload: { code, client_name: 'brave-extension' },
      });
      expect(replay.statusCode).toBe(401);

      // Paired extension can import ChatGPT session
      const importRes = await app.inject({
        method: 'POST',
        url: '/v1/sessions/import',
        headers: {
          host: '127.0.0.1:4777',
          origin: extOrigin,
          authorization: `Bearer ${extToken}`,
        },
        payload: {
          namespace: 'foxhole-demo',
          source_app: 'chatgpt',
          source_session_id: 'chatgpt:demo-1',
          title: 'Demo Session',
          capture_method: 'extension',
          messages: [
            { sequence: 0, role: 'user', content: 'How should auth work?' },
            { sequence: 1, role: 'assistant', content: 'Decision: Require paired bearer tokens on all writes.' },
          ],
        },
      });
      expect(importRes.statusCode).toBe(200);
      const imported = importRes.json() as { extracted_memory_ids: string[] };
      expect(imported.extracted_memory_ids.length).toBe(1);

      // Extension token CANNOT pin memories (trusted local token required)
      const extPinAttempt = await app.inject({
        method: 'POST',
        url: `/v1/memories/${imported.extracted_memory_ids[0]}/pin`,
        headers: {
          host: '127.0.0.1:4777',
          origin: extOrigin,
          authorization: `Bearer ${extToken}`,
        },
        payload: { pinned: true },
      });
      expect(extPinAttempt.statusCode).toBe(403);

      // Local token CAN fetch context pack containing Brave decision
      const ctxRes = await app.inject({
        method: 'GET',
        url: '/v1/context/foxhole-demo',
        headers: {
          host: '127.0.0.1:4777',
          authorization: `Bearer ${localToken}`,
        },
      });
      expect(ctxRes.statusCode).toBe(200);
      expect(ctxRes.json().markdown).toContain('Require paired bearer tokens on all writes');
    } finally {
      await app.close();
      store.close();
    }
  });
});
