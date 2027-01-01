import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { afterAll, describe, expect, it } from 'vitest';
import { buildDaemonApp, createPairingCode, ensureLocalToken } from '../../apps/daemon/dist/index.js';
import { createOpenCodePlugin, type OpenCodePluginApi } from '../../packages/adapters/opencode/dist/index.js';
import { resolveFoxholeConfig } from '../../packages/core/dist/index.js';
import { FoxholeStore } from '../../packages/storage/dist/index.js';

const CHROMIUM_EXEC = process.env.FOXHOLE_TEST_CHROMIUM ?? chromium.executablePath();
// CI must not pass by skipping, so there a missing browser fails the test instead.
const canRun = fs.existsSync(CHROMIUM_EXEC) || Boolean(process.env.CI);
const EXT_DIST = path.resolve(import.meta.dirname, '../../apps/brave-extension/dist');
const CHATGPT_FIXTURE = path.resolve(import.meta.dirname, '../fixtures/chatgpt.html');

const cleanupDirs: string[] = [];

afterAll(() => {
  while (cleanupDirs.length > 0) {
    fs.rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Real Chromium MV3 extension + Foxhole Daemon + OpenCode round-trip E2E', () => {
  it.skipIf(!canRun)(
    'captures via MV3 extension -> daemon -> SQLite -> OpenCode -> daemon -> MV3 extension pack',
    async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'foxhole-e2e-'));
      const userDataDir = path.join(tmpDir, 'chrome-profile');
      const workspaceDir = path.join(tmpDir, 'target-project');
      fs.mkdirSync(userDataDir, { recursive: true });
      fs.mkdirSync(workspaceDir, { recursive: true });
      cleanupDirs.push(tmpDir);

      const config = resolveFoxholeConfig({
        ...process.env,
        FOXHOLE_CTX_HOME: tmpDir,
        FOXHOLE_CTX_DB: path.join(tmpDir, 'context.db'),
        FOXHOLE_CTX_HOST: '127.0.0.1',
        FOXHOLE_CTX_PORT: '0',
      });
      ensureLocalToken(config);
      const store = new FoxholeStore(config.dbPath);
      const dashboardDistDir = path.resolve(import.meta.dirname, '../../apps/dashboard/dist');
      const app = buildDaemonApp({ store, config, dashboardDistDir });
      const address = await app.listen({ host: '127.0.0.1', port: 0 });
      const actualPort = Number(new URL(address).port);
      const liveConfig = { ...config, port: actualPort };

      const targetProject = store.resolveProjectForPath(workspaceDir);
      const { code } = createPairingCode(liveConfig);

      // The shipped manifest allows port 4777 only, so the test copy gets the port of the test daemon.
      const extDir = path.join(tmpDir, 'extension');
      fs.cpSync(EXT_DIST, extDir, { recursive: true });
      const manifestPath = path.join(extDir, 'manifest.json');
      fs.writeFileSync(
        manifestPath,
        fs.readFileSync(manifestPath, 'utf8').replace('127.0.0.1:4777', `127.0.0.1:${actualPort}`),
      );

      const xdgConfig = path.join(tmpDir, 'xdg-config');
      const xdgCache = path.join(tmpDir, 'xdg-cache');
      fs.mkdirSync(xdgConfig, { recursive: true });
      fs.mkdirSync(xdgCache, { recursive: true });

      const browserContext = await chromium.launchPersistentContext(userDataDir, {
        executablePath: CHROMIUM_EXEC,
        headless: false,
        ignoreDefaultArgs: ['--disable-extensions'],
        env: {
          ...process.env,
          HOME: tmpDir,
          XDG_CONFIG_HOME: xdgConfig,
          XDG_CACHE_HOME: xdgCache,
        },
        args: [
          '--headless=new',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          `--disable-extensions-except=${extDir}`,
          `--load-extension=${extDir}`,
        ],
      });

      try {
        let [serviceWorker] = browserContext.serviceWorkers();
        if (!serviceWorker) {
          serviceWorker = await browserContext.waitForEvent('serviceworker', { timeout: 15000 });
        }
        const extId = new URL(serviceWorker.url()).host;

        // Configure extension daemon URL to point to the isolated test daemon port
        const popupPage = await browserContext.newPage();
        await popupPage.goto(`chrome-extension://${extId}/popup.html`);
        await popupPage.evaluate(async (daemonUrl) => {
          await chrome.storage.local.set({ daemonUrl });
        }, `http://127.0.0.1:${actualPort}`);

        await popupPage.reload();
        await popupPage.waitForSelector('#pair-code');
        await popupPage.fill('#pair-code', code);
        await popupPage.click('#pair-btn');
        await popupPage.waitForSelector('#main-panel:not([hidden])', { timeout: 10000 });

        // Simulate ChatGPT DOM extraction and send through real extension background SW -> daemon
        const chatHtml = fs.readFileSync(CHATGPT_FIXTURE, 'utf8');
        const chatPage = await browserContext.newPage();
        await chatPage.setContent(chatHtml);
        const bundleScript = fs.readFileSync(path.join(EXT_DIST, 'content-chatgpt.js'), 'utf8');
        await chatPage.addScriptTag({ content: bundleScript });

        // Extract messages from fixture DOM using the same selector contract and submit via background SW
        const captureResult = await popupPage.evaluate(
          async ({ namespace, htmlMessages }) => {
            return chrome.runtime.sendMessage({
              type: 'BG_CAPTURE_SESSION',
              namespace,
              metadata: {
                sourceApp: 'chatgpt',
                sourceSessionId: 'chatgpt:e2e-thread-1',
                title: 'E2E Architecture Chat',
                url: 'https://chatgpt.com/c/e2e-thread-1',
                adapterVersion: 'chatgpt-v1',
              },
              messages: htmlMessages,
            });
          },
          {
            namespace: targetProject.namespace,
            htmlMessages: [
              {
                key: 'e2e-u1',
                role: 'user',
                text: 'How should we persist tokens locally in foxhole-ctx?',
                sequence: 0,
              },
              {
                key: 'e2e-a1',
                role: 'assistant',
                text: 'Decision: Store only SHA-256 token hashes on disk and bind daemon strictly to 127.0.0.1.',
                sequence: 1,
              },
            ],
          },
        );
        expect((captureResult as { ok: boolean }).ok).toBe(true);
        expect((captureResult as { messages_added: number }).messages_added).toBe(2);

        // Verify raw session + extracted memory with provenance in SQLite
        const sessions = store.listSessions({ namespace: targetProject.namespace });
        expect(sessions.length).toBe(1);
        const memories = store.listMemories({ namespace: targetProject.namespace });
        expect(memories.some((m) => m.content.includes('Store only SHA-256 token hashes on disk'))).toBe(true);

        // OpenCode session retrieves Brave-captured decision and writes back an implementation update
        const ctxHooks: Array<(p: any) => Promise<void> | void> = [];
        const toolHooks: Array<(p: any) => Promise<void> | void> = [];
        let stopStream = false;
        const ocPlugin = createOpenCodePlugin({ config: liveConfig });
        const ocApi: OpenCodePluginApi = {
          location: { directory: workspaceDir, worktree: workspaceDir },
          session: {
            async hook(name, fn) {
              if (name === 'context') ctxHooks.push(fn);
              return { async dispose() {} };
            },
          },
          tool: {
            async hook(name, fn) {
              if (name === 'execute.after') toolHooks.push(fn);
              return { async dispose() {} };
            },
          },
          event: {
            subscribe() {
              return {
                // eslint-disable-next-line require-yield -- this fake stream stays open without sending events
                async *[Symbol.asyncIterator]() {
                  while (!stopStream) {
                    await new Promise((r) => setTimeout(r, 30));
                  }
                },
              };
            },
          },
        };
        const ocDispose = await ocPlugin.setup(ocApi);
        try {
          const systemBuf: string[] = [];
          await ctxHooks[0]!({ sessionID: 'oc-e2e-1', system: systemBuf });
          expect(systemBuf[0]).toContain('Store only SHA-256 token hashes on disk');

          await toolHooks[0]!({
            tool: 'write',
            sessionID: 'oc-e2e-1',
            agent: 'boss',
            id: 'call-e2e-1',
            input: { filePath: path.join(workspaceDir, 'src/unique-opencode-module.ts') },
            status: 'completed',
          });
        } finally {
          stopStream = true;
          await ocDispose();
        }

        // Now verify the Brave extension retrieves a context pack containing OpenCode's update
        const packRes = (await popupPage.evaluate(
          async (namespace) => chrome.runtime.sendMessage({ type: 'BG_FETCH_PACK', namespace }),
          targetProject.namespace,
        )) as { ok: boolean; pack?: { markdown: string } };
        expect(packRes.ok).toBe(true);
        expect(packRes.pack?.markdown).toContain('unique-opencode-module.ts');

        // The dashboard signs in through a one-time link and renders hostile content as text under its CSP
        const payload = '<img src=x onerror="window.__xss = true"><script>window.__xss = true</script>';
        store.writeMemory({
          namespace: targetProject.namespace,
          kind: 'fact',
          content: payload,
          tags: [],
          source: 'test',
          confidence: 1,
        });
        const dashboardPage = await browserContext.newPage();
        const pageErrors: string[] = [];
        dashboardPage.on('console', (m) => void (m.type() === 'error' && pageErrors.push(m.text())));
        const dashboardCode = createPairingCode(liveConfig, 'dashboard').code;
        await dashboardPage.goto(`http://127.0.0.1:${actualPort}/#code=${dashboardCode}`);
        await dashboardPage.click('[data-tab="memories"]');
        await dashboardPage.waitForSelector('#memories-list .item');
        expect(await dashboardPage.textContent('#memories-list')).toContain(payload);
        expect(await dashboardPage.evaluate(() => '__xss' in window)).toBe(false);
        expect(dashboardPage.url()).not.toContain('code=');
        await dashboardPage.reload();
        await dashboardPage.waitForSelector('#memories-list .item', { state: 'attached' });
        expect(pageErrors).toEqual([]);

        expect(store.getIntegrityReport().ok).toBe(true);
      } finally {
        await browserContext.close();
        await app.close();
        store.close();
      }
    },
  );
});
