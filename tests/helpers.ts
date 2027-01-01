import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach } from 'vitest';
import { buildDaemonApp, ensureLocalToken } from '../apps/daemon/dist/index.js';
import { resolveFoxholeConfig } from '../packages/core/dist/index.js';
import { FoxholeStore } from '../packages/storage/dist/index.js';

export const REPO_ROOT = path.resolve(import.meta.dirname, '..');

const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
});

export function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxhole-test-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function openStore(dbPath = path.join(tempDir(), 'context.db')): FoxholeStore {
  const store = new FoxholeStore(dbPath);
  cleanups.push(() => store.close());
  return store;
}

export function startDaemonApp() {
  const dir = tempDir();
  const config = resolveFoxholeConfig({ FOXHOLE_CTX_HOME: dir });
  const localToken = ensureLocalToken(config);
  const store = openStore(config.dbPath);
  const app = buildDaemonApp({ store, config, dashboardDistDir: path.join(REPO_ROOT, 'apps/dashboard/dist') });
  cleanups.push(() => app.close());

  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'OPTIONS',
    url: string,
    options: { token?: string; headers?: Record<string, string>; body?: unknown } = {},
  ) =>
    app.inject({
      method,
      url,
      headers: {
        host: '127.0.0.1:4777',
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...options.headers,
      },
      ...(options.body !== undefined ? { payload: options.body as object } : {}),
    });

  return { app, call, config, dir, localToken, store };
}

export const fact = (content: string, extra: Record<string, unknown> = {}) => ({
  namespace: 'demo',
  kind: 'fact' as const,
  content,
  tags: [],
  source: 'test',
  confidence: 0.9,
  ...extra,
});

/** Fake credentials are assembled at run time so that secret scanners do not flag this repository. */
export const FAKE_SECRETS = {
  awsKey: `AKIA${'ABCDEFGHIJKLMNOP'}`,
  awsSession: `ASIA${'ABCDEFGHIJKLMNOP'}`,
  github: `ghp_${'a1B2'.repeat(9)}`,
  githubPat: `github_pat_${'a1B2c3'.repeat(8)}`,
  openai: `sk-proj-${'a1B2c3'.repeat(6)}`,
  anthropic: `sk-ant-${'a1B2c3'.repeat(6)}`,
  google: `AIza${'a1B2c'.repeat(7)}`,
  bearer: `Bearer ${'opaque1token2'.repeat(3)}`,
  jwt: ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'c2lnbmF0dXJlLXZhbHVl'].join('.'),
  pem: ['-----BEGIN RSA PRIVATE', 'KEY-----\nMIIEowIBAAKCAQEAfakefakefake\n-----END RSA PRIVATE KEY-----'].join(' '),
  pemTruncated: ['-----BEGIN PRIVATE', 'KEY-----\nMIIEtruncatedBODYwithoutEND'].join(' '),
  postgres: 'postgres://admin:hunter2pass@db.example.com/app',
  mongodb: 'mongodb+srv://admin:hunter3pass@cluster.example.com/app',
};

/** The part of each fake credential that must never appear on disk. */
export const SECRET_NEEDLES = [
  FAKE_SECRETS.awsKey,
  FAKE_SECRETS.awsSession,
  FAKE_SECRETS.github,
  FAKE_SECRETS.githubPat,
  FAKE_SECRETS.openai,
  FAKE_SECRETS.anthropic,
  FAKE_SECRETS.google,
  'opaque1token2',
  'c2lnbmF0dXJlLXZhbHVl',
  'fakefakefake',
  'truncatedBODY',
  'hunter2pass',
  'hunter3pass',
];
