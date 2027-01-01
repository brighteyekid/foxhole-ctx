import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import {
  ensurePrivateDir,
  FoxholeError,
  sha256Hex,
  writePrivateFile,
  type FoxholeConfig,
} from '@foxhole-ctx/core';

/** An extension code must never buy dashboard access, which carries full local privileges. */
export type PairingPurpose = 'extension' | 'dashboard';

export const PAIRING_CODE_TTL_MS = 120_000;

export interface PairingEntry {
  codeHash: string;
  purpose: PairingPurpose;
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
  ensurePrivateDir(config.homeDir);
  const existing = readLocalToken(config);
  if (existing) {
    if ((fs.statSync(config.localTokenPath).mode & 0o077) !== 0) {
      fs.chmodSync(config.localTokenPath, 0o600);
    }
    return existing;
  }
  const token = randomBytes(32).toString('hex');
  writePrivateFile(config.localTokenPath, `${token}\n`);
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

/** Creates a short-lived one-time code for pairing the extension or signing in to the dashboard. */
export function createPairingCode(
  config: FoxholeConfig,
  purpose: PairingPurpose = 'extension',
  ttlMs = PAIRING_CODE_TTL_MS,
): { code: string; expires_at: number } {
  ensurePrivateDir(config.homeDir);
  const code = randomBytes(4).toString('hex').toUpperCase();
  const formatted = `${code.slice(0, 4)}-${code.slice(4, 8)}`;
  const now = Date.now();
  const expiresAt = now + ttlMs;

  const existing = loadPairingEntries(config).filter((entry) => entry.expiresAt > now);
  existing.push({
    codeHash: sha256Hex(normalizeCode(formatted)),
    purpose,
    expiresAt,
    createdAt: now,
  });

  writePrivateFile(config.pairingFilePath, JSON.stringify(existing.slice(-5), null, 2));
  return { code: formatted, expires_at: expiresAt };
}

/** Removes a matching unexpired code so that it can never be used again, or throws 401. */
export function consumePairingCode(config: FoxholeConfig, rawCode: string, purpose: PairingPurpose): void {
  const now = Date.now();
  const targetHash = sha256Hex(normalizeCode(rawCode));
  const entries = loadPairingEntries(config).filter((e) => e.expiresAt > now);
  const matchIdx = entries.findIndex((e) => e.purpose === purpose && safeEqual(e.codeHash, targetHash));

  if (matchIdx === -1) {
    throw new FoxholeError('UNAUTHORIZED', 'Invalid or expired pairing code.', 401);
  }

  entries.splice(matchIdx, 1);
  writePrivateFile(config.pairingFilePath, JSON.stringify(entries, null, 2));
}

/** Redeems a single-use pairing code and stores a hashed high-entropy extension bearer token. */
export function redeemPairingCode(
  config: FoxholeConfig,
  rawCode: string,
  clientName: string,
  extensionId?: string,
  origin?: string,
): { token: string; client_id: string } {
  consumePairingCode(config, rawCode, 'extension');

  const now = Date.now();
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

  writePrivateFile(config.clientsFilePath, JSON.stringify(clients, null, 2));
  return { token, client_id: clientId };
}

/** Revokes a paired client so that its token stops working immediately. */
export function revokePairedClient(config: FoxholeConfig, clientId: string): void {
  const remaining = loadPairedClients(config).filter((c) => c.clientId !== clientId);
  writePrivateFile(config.clientsFilePath, JSON.stringify(remaining, null, 2));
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
  if (safeEqual(presented, localToken)) {
    return { kind: 'local', clientId: 'local-machine' };
  }

  const presentedHash = sha256Hex(presented);
  const clients = loadPairedClients(config);
  const matched = clients.find((c) => safeEqual(c.tokenHash, presentedHash));
  if (!matched) {
    throw new FoxholeError('UNAUTHORIZED', 'Invalid or revoked authorization token.', 401);
  }

  const now = Date.now();
  if (now - matched.lastUsedAt > 60_000) {
    matched.lastUsedAt = now;
    writePrivateFile(config.clientsFilePath, JSON.stringify(clients, null, 2));
  }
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
  ]);
  return allowed.has(normalized);
}

const EXTENSION_ORIGIN = /^chrome-extension:\/\/([a-p]{32})$/;

export function extensionIdFromOrigin(origin: string | undefined): string | undefined {
  return origin ? EXTENSION_ORIGIN.exec(origin)?.[1] : undefined;
}

/**
 * Strict CORS/Origin allowlist: the local dashboard, plus extensions that have paired. An extension that
 * has not paired yet may only reach the routes it needs to pair.
 */
export function isAllowedOrigin(
  origin: string | undefined,
  config: FoxholeConfig,
  isPairingRoute = false,
): boolean {
  if (origin === undefined) {
    return true;
  }
  if (origin === `http://127.0.0.1:${config.port}` || origin === `http://localhost:${config.port}`) {
    return true;
  }
  const extensionId = extensionIdFromOrigin(origin);
  if (!extensionId) {
    return false;
  }
  return isPairingRoute || loadPairedClients(config).some((c) => c.extensionId === extensionId);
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

/** Hashing both sides gives equal lengths, so timingSafeEqual neither throws nor leaks the length. */
function safeEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash('sha256').update(String(value)).digest();
  return timingSafeEqual(digest(a), digest(b));
}
