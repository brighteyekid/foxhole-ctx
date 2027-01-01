import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/** Creates a directory as owner-only and tightens it if it already exists with wider permissions. */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if ((fs.statSync(dir).mode & 0o077) !== 0) {
    fs.chmodSync(dir, 0o700);
  }
}

/** Atomically replaces a file with owner-only permissions, whatever mode the previous file had. */
export function writePrivateFile(filePath: string, data: string | Buffer): void {
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, data, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    throw err;
  }
}
