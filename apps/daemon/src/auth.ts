import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FoxholeError, sha256Hex, type FoxholeConfig } from '@foxhole-ctx/core';

export interface PairingEntry {
  codeHash: string;
  expiresAt: number;
  createdAt: number;
}

export interface PairedClientRecord {
  clientId: string;
  clientName: string;
  extensionId?: string;
  origin?: string;
  tokenHash: string;
  createdAt: number;
  lastUsedAt: number;
}

export interface AuthContext {
  kind: 'local' | 'extension';
  clientId: string;
  extensionId?: string;
}

/** Ensures the high-entropy local machine token exists at ~/.foxhole-ctx/local-token (0600). */
export function ensureLocalToken(config: FoxholeConfig): string {
  fs.mkdirSync(config.homeDir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(config.localTokenPath)) {
    const existing = fs.readFileSync(config.localTokenPath, 'utf8').trim();
    if (existing.length >= 32) {
      return existing;
    }
  }
  const token = randomBytes(32).toString('hex');
  fs.writeFileSync(config.localTokenPath, `${token}\n`, { mode: 0o600 });
  return token;
}

/** Reads the local machine token if present. */
export function readLocalToken(config: FoxholeConfig): string | null {
  try {
    if (!fs.existsSync(config.localTokenPath)) {
      return null;
    }
    const token = fs.readFileSync(config.localTokenPath, 'utf8').trim();
    return token.length >= 32 ? token : null;
  } catch {
    return null;
  }
}

/** Creates a short-lived one-time pairing code for Brave extension pairing. */
export function createPairingCode(
  config: FoxholeConfig,
  ttlMs = 10 * 60 * 1000,
): { code: string; expires_at: number } {
  fs.mkdirSync(config.homeDir, { recursive: true, mode: 0o700 });
  const code = randomBytes(4).toString('hex').toUpperCase();
  const formatted = `${code.slice(0, 4)}-${code.slice(4, 8)}`;
  const now = Date.now();
  const expiresAt = now + ttlMs;

  const existing = loadPairingEntries(config).filter((entry) => entry.expiresAt > now);
  existing.push({
    codeHash: sha256Hex(normalizeCode(formatted)),
    expiresAt,
    createdAt: now,
  });

  fs.writeFileSync(config.pairingFilePath, JSON.stringify(existing.slice(-5), null, 2), { mode: 0o600 });
  return { code: formatted, expires_at: expiresAt };
}

/** Redeems a single-use pairing code and stores a hashed high-entropy extension bearer token. */
export function redeemPairingCode(
  config: FoxholeConfig,
  rawCode: string,
  clientName: string,
  extensionId?: string,
  origin?: string,
): { token: string; client_id: string } {
  const now = Date.now();
  const targetHash = sha256Hex(normalizeCode(rawCode));
  const entries = loadPairingEntries(config).filter((e) => e.expiresAt > now);
  const matchIdx = entries.findIndex((e) => safeEqualHex(e.codeHash, targetHash));

  if (matchIdx === -1) {
    throw new FoxholeError('UNAUTHORIZED', 'Invalid or expired pairing code.', 401);
  }

  entries.splice(matchIdx, 1);
  fs.writeFileSync(config.pairingFilePath, JSON.stringify(entries, null, 2), { mode: 0o600 });

  const token = randomBytes(32).toString('hex');
  const clientId = `ext_${randomBytes(6).toString('hex')}`;
  const clients = loadPairedClients(config).filter(
    (c) => !(extensionId && c.extensionId === extensionId),
  );

  clients.push({
    clientId,
    clientName,
    extensionId,
    origin,
    tokenHash: sha256Hex(token),
    createdAt: now,
    lastUsedAt: now,
  });

  fs.writeFileSync(config.clientsFilePath, JSON.stringify(clients, null, 2), { mode: 0o600 });
  return { token, client_id: clientId };
}

/** Lists paired clients without exposing token hashes. */
export function listPairedClients(config: FoxholeConfig): Array<Omit<PairedClientRecord, 'tokenHash'>> {
  return loadPairedClients(config).map(({ tokenHash: _hash, ...rest }) => rest);
}

/** Authenticates an Authorization Bearer header against local token or paired extension tokens. */
export function authenticateRequest(config: FoxholeConfig, authHeader?: string): AuthContext {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new FoxholeError('UNAUTHORIZED', 'Missing Bearer authorization token.', 401);
  }
  const presented = authHeader.slice('Bearer '.length).trim();
  if (!presented) {
    throw new FoxholeError('UNAUTHORIZED', 'Empty Bearer authorization token.', 401);
  }

  const localToken = ensureLocalToken(config);
  if (safeEqualUtf8(presented, localToken)) {
    return { kind: 'local', clientId: 'local-machine' };
  }

  const presentedHash = sha256Hex(presented);
  const clients = loadPairedClients(config);
  const matched = clients.find((c) => safeEqualHex(c.tokenHash, presentedHash));
  if (!matched) {
    throw new FoxholeError('UNAUTHORIZED', 'Invalid or revoked authorization token.', 401);
  }

  matched.lastUsedAt = Date.now();
  fs.writeFileSync(config.clientsFilePath, JSON.stringify(clients, null, 2), { mode: 0o600 });
  return {
    kind: 'extension',
    clientId: matched.clientId,
    extensionId: matched.extensionId,
  };
}

/** Blocks DNS rebinding by validating the Host header against loopback addresses. */
export function isAllowedHost(hostHeader: string | undefined, port: number): boolean {
  if (!hostHeader) {
    return false;
  }
  const normalized = hostHeader.trim().toLowerCase();
  const allowed = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
    '127.0.0.1',
    'localhost',
  ]);
  return allowed.has(normalized);
}

/** Strict CORS/Origin allowlist for loopback dashboard and Brave extension origins only. */
export function isAllowedOrigin(origin: string | undefined, config: FoxholeConfig): boolean {
  if (!origin) {
    return true;
  }
  if (origin === `http://127.0.0.1:${config.port}` || origin === `http://localhost:${config.port}`) {
    return true;
  }
  if (/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
    return true;
  }
  return false;
}

/** Simple in-memory fixed-window rate limiter keyed by client/IP + route bucket. */
export class RateLimiter {
  private readonly hits = new Map<string, { count: number; resetAt: number }>();

  public check(key: string, maxHits: number, windowMs: number): void {
    const now = Date.now();
    const entry = this.hits.get(key);
    if (!entry || entry.resetAt <= now) {
      this.hits.set(key, { count: 1, resetAt: now + windowMs });
      return;
    }
    if (entry.count >= maxHits) {
      throw new FoxholeError('RATE_LIMITED', 'Rate limit exceeded. Retry shortly.', 429);
    }
    entry.count++;
  }
}

function loadPairingEntries(config: FoxholeConfig): PairingEntry[] {
  try {
    if (!fs.existsSync(config.pairingFilePath)) {
      return [];
    }
    const parsed = JSON.parse(fs.readFileSync(config.pairingFilePath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as PairingEntry[]) : [];
  } catch {
    return [];
  }
}

function loadPairedClients(config: FoxholeConfig): PairedClientRecord[] {
  try {
    if (!fs.existsSync(config.clientsFilePath)) {
      return [];
    }
    const parsed = JSON.parse(fs.readFileSync(config.clientsFilePath, 'utf8'));
    return Array.isArray(parsed) ? (parsed as PairedClientRecord[]) : [];
  } catch {
    return [];
  }
}

function normalizeCode(raw: string): string {
  return raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function safeEqualUtf8(a: string, b: string): boolean {
  const hashA = createHash('sha256').update(a).digest();
  const hashB = createHash('sha256').update(b).digest();
  return timingSafeEqual(hashA, hashB);
}
