/**
 * Sanitizes arbitrary user/agent search input for SQLite FTS5 `MATCH` queries so
 * punctuation like `CVE-2023-38646`, `foo:bar`, `C++`, unbalanced quotes, or bare
 * operators never cause FTS5 syntax errors.
 */
export function sanitizeFtsQuery(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }

  const tokens = trimmed
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => /[A-Za-z0-9]/.test(token))
    .slice(0, 16)
    .map((token) => {
      const escaped = token.replace(/"/g, '""');
      return `"${escaped}"`;
    });

  return tokens.join(' ');
}
