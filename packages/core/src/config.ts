import os from 'node:os';
import path from 'node:path';
import { FoxholeError } from './types.js';

export interface FoxholeConfig {
  homeDir: string;
  dbPath: string;
  host: string;
  port: number;
  localTokenPath: string;
  pairingFilePath: string;
  clientsFilePath: string;
  backupDir: string;
  isExplicitDbOverride: boolean;
}

/** Resolves runtime directories, DB path, and loopback daemon coordinates from env or defaults. */
export function resolveFoxholeConfig(env: NodeJS.ProcessEnv = process.env): FoxholeConfig {
  const homeDir = env.FOXHOLE_CTX_HOME
    ? path.resolve(env.FOXHOLE_CTX_HOME)
    : path.join(os.homedir(), '.foxhole-ctx');

  const defaultDbPath = path.join(homeDir, 'context.db');
  const explicitDb = env.FOXHOLE_CTX_DB ? path.resolve(env.FOXHOLE_CTX_DB) : null;
  const dbPath = explicitDb ?? defaultDbPath;

  const requestedHost = env.FOXHOLE_CTX_HOST?.trim() || '127.0.0.1';
  if (requestedHost !== '127.0.0.1' && requestedHost !== 'localhost') {
    throw new FoxholeError('VALIDATION_ERROR', 'FOXHOLE_CTX_HOST must be 127.0.0.1; the daemon is loopback-only.');
  }
  const host = '127.0.0.1';
  const parsedPort = Number.parseInt(env.FOXHOLE_CTX_PORT ?? '4777', 10);
  const port = Number.isFinite(parsedPort) && parsedPort > 0 && parsedPort <= 65535 ? parsedPort : 4777;

  return {
    homeDir,
    dbPath,
    host,
    port,
    localTokenPath: path.join(homeDir, 'local-token'),
    pairingFilePath: path.join(homeDir, 'pairing.json'),
    clientsFilePath: path.join(homeDir, 'clients.json'),
    backupDir: path.join(homeDir, 'backups'),
    isExplicitDbOverride: explicitDb !== null && explicitDb !== defaultDbPath,
  };
}
