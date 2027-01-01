import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const extDir = path.resolve(import.meta.dirname, '../apps/brave-extension/dist');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'brave-ext-verify-'));
try {
  const ctx = await chromium.launchPersistentContext(tmpDir, {
    executablePath: process.env.BRAVE_PATH ?? '/usr/bin/brave-browser',
    headless: false,
    ignoreDefaultArgs: ['--disable-extensions'],
    args: [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      `--disable-extensions-except=${extDir}`,
      `--load-extension=${extDir}`,
    ],
  });
  let [sw] = ctx.serviceWorkers();
  if (!sw) {
    sw = await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  }
  const extId = new URL(sw.url()).host;
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForSelector('#daemon-badge');
  const badgeText = await popup.textContent('#daemon-badge');
  process.stdout.write(`Brave Browser loaded extension ${extId}; popup badge="${badgeText}"\n`);
  await ctx.close();
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
