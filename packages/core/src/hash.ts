import { createHash } from 'node:crypto';
import type { MemoryKind } from './types.js';

/** Computes lowercase SHA-256 hex digest. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** Computes deterministic memory deduplication hash matching Spec v1 & v2. */
export function computeMemoryContentHash(namespace: string, kind: MemoryKind, content: string): string {
  return sha256Hex(`${namespace}:${kind}:${content.trim()}`);
}

/** Computes deterministic message deduplication hash within a session. */
export function computeMessageContentHash(role: string, content: string): string {
  return sha256Hex(`${role}:${content.trim().replace(/\s+/g, ' ')}`);
}

/** Computes deterministic session deduplication hash from source app and normalized message sequence. */
export function computeSessionContentHash(
  sourceApp: string,
  messages: Array<{ role: string; content: string }>,
): string {
  const canonical = messages
    .map((m, idx) => `${idx}:${m.role}:${m.content.trim().replace(/\s+/g, ' ')}`)
    .join('\n');
  return sha256Hex(`${sourceApp}\n${canonical}`);
}

/**
 * Extracts a conservative normalized key for explicit key-value / subject-claim statements
 * so contradictory claims on the same subject can be flagged as disputed without false positives.
 */
export function computeNormalizedKey(content: string, explicitKey?: string): string | null {
  if (explicitKey && explicitKey.trim().length > 0) {
    return explicitKey
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._:/-]+/g, '-')
      .slice(0, 128);
  }

  const trimmed = content.trim();
  const colonMatch = /^([A-Za-z][A-Za-z0-9 _/-]{2,40}):\s+(.+)$/.exec(trimmed);
  if (colonMatch?.[1]) {
    return colonMatch[1]
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '');
  }

  const isMatch = /^(?:the\s+)?([a-z][a-z0-9 _-]{2,36})\s+(?:is|uses|runs on|targets|port is)\s+([^.!?\n]{2,80})/i.exec(trimmed);
  if (isMatch?.[1]) {
    return isMatch[1]
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_|_$/g, '');
  }

  return null;
}
