import path from 'node:path';
import { FoxholeError } from './types.js';

interface SecretPattern {
  name: string;
  regex: RegExp;
  replacement: string;
}

const SECRET_PATTERNS: SecretPattern[] = [
  {
    name: 'private_key_block',
    regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED:PRIVATE_KEY]',
  },
  {
    name: 'bearer_token',
    regex: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
    replacement: '$1 [REDACTED:TOKEN]',
  },
  {
    name: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED:JWT]',
  },
  {
    name: 'openai_anthropic_key',
    regex: /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,})\b/g,
    replacement: '[REDACTED:API_KEY]',
  },
  {
    name: 'github_token',
    regex: /\b((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replacement: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    name: 'aws_access_key',
    regex: /\b(AKIA[0-9A-Z]{16})\b/g,
    replacement: '[REDACTED:AWS_KEY]',
  },
  {
    name: 'google_api_key',
    regex: /\b(AIza[0-9A-Za-z_-]{30,})\b/g,
    replacement: '[REDACTED:GOOGLE_KEY]',
  },
  {
    name: 'slack_token',
    regex: /\b(xox[baprs]-[0-9A-Za-z-]{12,})\b/g,
    replacement: '[REDACTED:SLACK_TOKEN]',
  },
  {
    name: 'cookie_header',
    regex: /(^|\n)\s*(Cookie|Set-Cookie|X-Api-Key|Authorization)\s*:\s*[^\n]+/gi,
    replacement: '$1$2: [REDACTED]',
  },
  {
    name: 'env_secret_assignment',
    regex: /\b([A-Z0-9_]*(?:API_KEY|SECRET|PASSWORD|PASSWD|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY)[A-Z0-9_]*)\s*=\s*["']?([^\s"']{8,})["']?/gi,
    replacement: '$1=[REDACTED]',
  },
];

/** Redacts common API keys, tokens, cookies, and private key blocks before persistence or logging. */
export function redactSecrets(input: string): { redacted: string; redactionCount: number } {
  let redacted = input;
  let redactionCount = 0;

  for (const pattern of SECRET_PATTERNS) {
    const matches = redacted.match(pattern.regex);
    if (matches && matches.length > 0) {
      redactionCount += matches.length;
      redacted = redacted.replace(pattern.regex, pattern.replacement);
    }
  }

  return { redacted, redactionCount };
}

/** Recursively redacts strings inside structured JSON-compatible metadata and event payloads. */
export function redactUnknown<T>(value: T, depth = 0): T {
  if (depth > 8 || value === null || value === undefined) {
    return value;
  }
  if (typeof value === 'string') {
    return redactSecrets(value).redacted as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, depth + 1)) as unknown as T;
  }
  if (typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (/^(token|password|secret|authorization|cookie|api_?key)$/i.test(k) && typeof v === 'string') {
        output[k] = '[REDACTED]';
      } else {
        output[k] = redactUnknown(v, depth + 1);
      }
    }
    return output as T;
  }
  return value;
}

/** Validates file paths against null bytes and directory traversal outside an optional root directory. */
export function validateSafeFilePath(candidate: string, allowedRoot?: string): string {
  if (!candidate || candidate.includes('\0')) {
    throw new FoxholeError('PATH_TRAVERSAL', 'Invalid file path.', 400);
  }
  const normalizedInput = candidate.replace(/\\/g, '/');
  if (normalizedInput.split('/').includes('..')) {
    throw new FoxholeError('PATH_TRAVERSAL', 'Path traversal segments are not allowed.', 400);
  }
  const resolved = path.resolve(candidate);
  if (allowedRoot) {
    const rootResolved = path.resolve(allowedRoot);
    if (resolved !== rootResolved && !resolved.startsWith(rootResolved + path.sep)) {
      throw new FoxholeError('PATH_TRAVERSAL', 'Path escapes allowed workspace boundary.', 403);
    }
  }
  return resolved;
}

/** Derives a safe project namespace slug from a project name or filesystem path. */
export function normalizeNamespace(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:/-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 128);
  if (!cleaned || cleaned.includes('..')) {
    return 'global';
  }
  return cleaned;
}
