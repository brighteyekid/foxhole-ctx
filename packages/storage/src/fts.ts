/**
 * Sanitizes arbitrary user/agent search input for SQLite FTS5 `MATCH` queries so
 * punctuation like `CVE-2023-38646`, `foo:bar`, `C++`, unbalanced quotes, or bare
 * operators never cause FTS5 syntax errors.
 */
export function sanitizeFtsQuery(raw: string): string {
  // SQLite reads MATCH text as a C string, so a NUL would cut off the closing quote.
  const trimmed = raw
    .slice(0, 500)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim();
  if (!trimmed) {
    return '';
  }

  const tokens = trimmed
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => /[\p{L}\p{N}]/u.test(token))
    .slice(0, 16)
    .map((token) => {
      const escaped = token.replace(/"/g, '""');
      return `"${escaped}"`;
    });

  return tokens.join(' ');
}
