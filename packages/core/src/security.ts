import path from 'node:path';
import { FoxholeError } from './types.js';

interface SecretPattern {
  name: string;
  regex: RegExp;
  replacement: string;
}

/*
 * Every quantifier that can restart inside its own match is bounded, so hostile input cannot cause
 * quadratic backtracking.
 */
const SECRET_PATTERNS: SecretPattern[] = [
  {
    name: 'database_uri',
    regex:
      /\b(postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|mssql|sqlserver):\/\/[^\s:"'<>@]{0,256}:[^\s"'<>]{1,1024}@/gi,
    replacement: '$1://[REDACTED]@',
  },
  {
    name: 'uri_userinfo',
    regex: /\b([a-z][a-z0-9+.-]{1,30}):\/\/[^\s:/@"'<>]{0,256}:[^\s/@"'<>]{1,1024}@/gi,
    replacement: '$1://[REDACTED]@',
  },
  {
    name: 'bearer_token',
    regex: /\b(Bearer|Basic)\s{1,8}[A-Za-z0-9._~+/-]{12,}=*/gi,
    replacement: '$1 [REDACTED:TOKEN]',
  },
  {
    name: 'jwt',
    regex: /\beyJ[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,8192}\.[A-Za-z0-9_-]{10,}/g,
    replacement: '[REDACTED:JWT]',
  },
  {
    name: 'openai_anthropic_key',
    regex: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}/g,
    replacement: '[REDACTED:API_KEY]',
  },
  {
    name: 'github_token',
    regex: /\b(?:gh[opusr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
    replacement: '[REDACTED:GITHUB_TOKEN]',
  },
  {
    name: 'aws_access_key',
    regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replacement: '[REDACTED:AWS_KEY]',
  },
  {
    name: 'google_api_key',
    regex: /\b(?:AIza[0-9A-Za-z_-]{30,}|GOCSPX-[0-9A-Za-z_-]{20,}|ya29\.[0-9A-Za-z_-]{20,})/g,
    replacement: '[REDACTED:GOOGLE_KEY]',
  },
  {
    name: 'slack_token',
    regex: /\bxox[abeprs]-[0-9A-Za-z-]{12,}/g,
    replacement: '[REDACTED:SLACK_TOKEN]',
  },
  {
    name: 'vendor_token',
    regex: /\b(?:[sr]k_(?:live|test)_[0-9A-Za-z]{16,}|npm_[0-9A-Za-z]{30,}|glpat-[0-9A-Za-z_-]{20,})/g,
    replacement: '[REDACTED:TOKEN]',
  },
  {
    name: 'cookie_header',
    regex: /(^|\n)[ \t]*(Cookie|Set-Cookie|X-Api-Key|Authorization)[ \t]*:[^\n]+/gi,
    replacement: '$1$2: [REDACTED]',
  },
  {
    name: 'json_secret_field',
    regex:
      /(["'])([A-Z0-9_-]{0,64}(?:api[_-]?key|secret|password|passwd|token|private[_-]?key)[A-Z0-9_-]{0,64})\1(\s{0,4}:\s{0,4})(["'])[^"'\n]{6,}\4/gi,
    replacement: '$1$2$1$3$4[REDACTED]$4',
  },
  {
    name: 'env_secret_assignment',
    regex:
      /\b([A-Z0-9_]{0,64}(?:API_KEY|SECRET|PASSWORD|PASSWD|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY)[A-Z0-9_]{0,64})\s{0,4}=\s{0,4}["']?[^\s"']{8,}["']?/gi,
    replacement: '$1=[REDACTED]',
  },
];

const PEM_HEADER = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_FOOTER = /-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----/g;
// Whole base64 runs only, so a cut-off key does not swallow the start of a credential on the next line.
const PEM_BODY = /(?:(?:\s|\\[nr])*[A-Za-z0-9+/=]{16,}(?![A-Za-z0-9+/=:]))*/y;

/** Redacts PEM private keys, including truncated blocks with no END line, in a single forward pass. */
function redactPemBlocks(input: string): { redacted: string; count: number } {
  let output = '';
  let cursor = 0;
  let count = 0;
  let footerPossible = true;

  PEM_HEADER.lastIndex = 0;
  for (let header = PEM_HEADER.exec(input); header; header = PEM_HEADER.exec(input)) {
    const bodyStart = header.index + header[0].length;
    let end = -1;
    if (footerPossible) {
      PEM_FOOTER.lastIndex = bodyStart;
      const footer = PEM_FOOTER.exec(input);
      if (footer) end = footer.index + footer[0].length;
      else footerPossible = false;
    }
    if (end === -1) {
      PEM_BODY.lastIndex = bodyStart;
      end = bodyStart + (PEM_BODY.exec(input)?.[0].length ?? 0);
    }
    output += `${input.slice(cursor, header.index)}[REDACTED:PRIVATE_KEY]`;
    cursor = end;
    PEM_HEADER.lastIndex = end;
    count++;
  }
  return { redacted: output + input.slice(cursor), count };
}

/** Redacts common API keys, tokens, cookies, credential URIs, and private keys before persistence or logging. */
export function redactSecrets(input: string): { redacted: string; redactionCount: number } {
  const pem = redactPemBlocks(input);
  let redacted = pem.redacted;
  let redactionCount = pem.count;

  for (const pattern of SECRET_PATTERNS) {
    const matches = redacted.match(pattern.regex);
    if (matches && matches.length > 0) {
      redactionCount += matches.length;
      redacted = redacted.replace(pattern.regex, pattern.replacement);
    }
  }

  return { redacted, redactionCount };
}

const MAX_REDACTABLE_CHARS = 32_000;
const SENSITIVE_KEY =
  /^(?:x[-_])?(?:(?:access|refresh|auth|id|bearer|session|client)[-_]?)?(?:token|password|passwd|secret|authorization|(?:set[-_])?cookie|api[-_]?key|private[-_]?key)$/i;

/** Recursively redacts strings and keys inside structured JSON-compatible input. */
export function redactUnknown<T>(value: T, depth = 0): T {
  if (typeof value === 'string') {
    return redactSecrets(value.slice(0, MAX_REDACTABLE_CHARS)).redacted as unknown as T;
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (depth > 8) {
    return '[TRUNCATED]' as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactUnknown(item, depth + 1)) as unknown as T;
  }
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      redactSecrets(k.slice(0, 256)).redacted,
      SENSITIVE_KEY.test(k) && typeof v === 'string' ? '[REDACTED]' : redactUnknown(v, depth + 1),
    ]),
  ) as T;
}

/** Serializes redacted metadata, replacing anything over the limit with a preview that is still valid JSON. */
export function toBoundedJson(value: unknown, maxChars = 8000): string {
  const json = JSON.stringify(redactUnknown(value ?? {}));
  if (json.length <= maxChars) {
    return json;
  }
  return JSON.stringify({ truncated: true, preview: json.slice(0, Math.floor(maxChars / 3)) });
}

/** Collapses control characters and whitespace so stored text cannot forge Markdown sections or terminal escapes. */
export function toSingleLine(input: string): string {
  return input
    .replace(/<\/?context_snapshot/gi, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\s]+/g, ' ')
    .trim();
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
    .replace(/^[^a-z0-9]+|-+$/g, '')
    .slice(0, 128);
  if (!cleaned || cleaned.includes('..')) {
    return 'global';
  }
  return cleaned;
}
