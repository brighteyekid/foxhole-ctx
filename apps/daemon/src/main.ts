import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveFoxholeConfig } from '@foxhole-ctx/core';
import { FoxholeStore } from '@foxhole-ctx/storage';
import { ensureLocalToken } from './auth.js';
import { buildDaemonApp } from './server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Launches the persistent loopback Foxhole Context Daemon and handles clean shutdown signals. */
export async function startDaemon(): Promise<void> {
  const config = resolveFoxholeConfig();
  fs.mkdirSync(config.homeDir, { recursive: true, mode: 0o700 });
  ensureLocalToken(config);

  const dashboardDistDir = path.resolve(__dirname, '../../dashboard/dist');
  const store = new FoxholeStore(config.dbPath);
  const app = buildDaemonApp({ store, config, dashboardDistDir });

  const pidPath = path.join(config.homeDir, 'daemon.pid');

  const shutdown = async () => {
    try {
      await app.close();
    } finally {
      store.close();
      if (fs.existsSync(pidPath)) {
        try {
          fs.unlinkSync(pidPath);
        } catch {
          // ignore cleanup failure on exit
        }
      }
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await app.listen({ host: config.host, port: config.port });
  fs.writeFileSync(pidPath, `${process.pid}\n`, { mode: 0o600 });
  process.stderr.write(`foxhole-ctx daemon listening on http://${config.host}:${config.port}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startDaemon().catch((err) => {
    process.stderr.write(`foxhole-ctx daemon startup failed: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
