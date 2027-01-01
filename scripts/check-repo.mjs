// Fails when a tracked file contains a personal path, an email address, a credential, or a database file.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
  cwd: root,
  encoding: 'utf8',
})
  .split('\0')
  .filter((file) => file && fs.existsSync(path.join(root, file)));

const rules = [
  ['personal path', /(?:\/home\/|\/Users\/|[A-Z]:\\Users\\)[A-Za-z0-9._-]+/g],
  [
    'email address',
    /\b[A-Za-z0-9._%+-]+@(?!(?:[A-Za-z0-9-]+\.)*example(?:\.(?:com|org|net))?\b)[A-Za-z0-9-]+\.[A-Za-z]{2,}\b/g,
  ],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----\s*[A-Za-z0-9+/=]{20,}/g],
  ['AWS key', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['GitHub token', /\b(?:gh[opusr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})/g],
  ['API key', /\b(?:sk-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35}|xox[abeprs]-[0-9A-Za-z-]{20,}|npm_[0-9A-Za-z]{36})/g],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
];

const problems = [];
for (const file of files) {
  if (/\.(?:db|sqlite3?)(?:-wal|-shm)?$|(?:^|\/)(?:\.env|local-token|clients\.json|pairing\.json)$/.test(file)) {
    problems.push(`${file}: database, token, or environment file must not be committed`);
    continue;
  }
  const lines = fs.readFileSync(path.join(root, file), 'utf8').split('\n');
  lines.forEach((line, index) => {
    for (const [name, pattern] of rules) {
      for (const match of line.match(pattern) ?? []) {
        // Only the start of the match is printed, so a real credential does not reach the CI log.
        problems.push(`${file}:${index + 1}: ${name} (${match.slice(0, 12)}…)`);
      }
    }
  });
}

if (problems.length > 0) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(`Checked ${files.length} files: no personal paths, emails, credentials, or database files.`);
