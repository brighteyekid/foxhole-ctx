import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { JSDOM, VirtualConsole } from 'jsdom';
import { describe, expect, it, vi } from 'vitest';
import { createPairingCode } from '../../apps/daemon/dist/index.js';
import { fact, REPO_ROOT, startDaemonApp } from '../helpers.js';

const PAYLOAD = '<script>alert(1)</script><img src=x onerror="alert(2)">';
const dist = (file: string) => path.join(REPO_ROOT, file);

describe('dashboard rendering', () => {
  it('shows stored HTML as text in every view', async () => {
    const daemon = startDaemonApp();
    const { store } = daemon;
    store.writeMemory(fact(`memory ${PAYLOAD}`));
    store.writeMemory(fact(`task ${PAYLOAD}`, { kind: 'task' }));
    store.writeMemory(fact(`one ${PAYLOAD}`, { normalized_key: 'k' }));
    store.writeMemory(fact(`two ${PAYLOAD}`, { normalized_key: 'k' }));
    store.ensureProject({ name: PAYLOAD, namespace: 'evil' });
    store.createHandoff({
      namespace: 'demo',
      summary: PAYLOAD,
      next_steps: [PAYLOAD],
      open_files: [],
      blockers: [],
      source: PAYLOAD,
    });
    store.importSession({
      namespace: 'demo',
      source_app: 'chatgpt',
      source_session_id: 'x',
      title: PAYLOAD,
      capture_method: 'extension',
      extract_memories: false,
      messages: [{ sequence: 0, role: 'user', content: `message ${PAYLOAD}` }],
    });

    const html = (await daemon.call('GET', '/')).body;
    const { code } = createPairingCode(daemon.config, 'dashboard');
    const dom = new JSDOM(html, {
      url: `http://127.0.0.1:4777/#code=${code}`,
      runScripts: 'outside-only',
      virtualConsole: new VirtualConsole(),
    });
    const { window } = dom;
    const { document } = window;
    window.fetch = (async (url: string, init: RequestInit = {}) => {
      const res = await daemon.app.inject({
        method: (init.method ?? 'GET') as 'GET',
        url,
        headers: { host: '127.0.0.1:4777', ...Object.fromEntries(new Headers(init.headers).entries()) },
        ...(init.body ? { payload: init.body as string } : {}),
      });
      return new Response(res.body, { status: res.statusCode });
    }) as typeof window.fetch;
    window.Headers = Headers;

    await new Promise<void>((resolve) => {
      if (document.readyState !== 'loading') resolve();
      else document.addEventListener('DOMContentLoaded', () => resolve());
    });
    window.eval(fs.readFileSync(dist('apps/dashboard/dist/app.js'), 'utf8'));
    document.dispatchEvent(new window.Event('DOMContentLoaded'));

    await vi.waitFor(() => expect(document.getElementById('sessions-list')!.children.length).toBe(1));
    expect(window.location.hash).toBe('');
    document.querySelector<HTMLButtonElement>('#sessions-list button')!.click();
    await vi.waitFor(() =>
      expect(document.getElementById('transcript-view')!.textContent).toContain('message <script>'),
    );

    expect(document.querySelectorAll('.list script, .list img, [onerror]')).toHaveLength(0);
    for (const id of [
      'memories-list',
      'conflicts-list',
      'tasks-handoffs-list',
      'projects-list',
      'sessions-list',
      'transcript-view',
    ]) {
      expect(document.getElementById(id)!.textContent, id).toContain(PAYLOAD);
    }
    window.close();
  });
});

describe('Brave extension', () => {
  const ID = 'a'.repeat(32);
  const ownPage = { id: ID, url: `chrome-extension://${ID}/popup.html` };

  function loadBackground(fetchImpl: typeof fetch) {
    let listener!: (msg: unknown, sender: object, respond: (r: any) => void) => boolean;
    const stored: Record<string, any> = { token: 't' };
    const setAccessLevel = vi.fn(async () => undefined);
    const chrome = {
      runtime: {
        id: ID,
        getURL: (p: string) => `chrome-extension://${ID}/${p}`,
        onMessage: { addListener: (fn: typeof listener) => (listener = fn) },
      },
      storage: {
        local: {
          get: async () => structuredClone(stored),
          set: async (v: object) => void Object.assign(stored, v),
          remove: async (keys: string[]) => keys.forEach((k) => delete stored[k]),
          setAccessLevel,
        },
      },
    };
    vm.runInNewContext(fs.readFileSync(dist('apps/brave-extension/dist/background.js'), 'utf8'), {
      chrome,
      fetch: fetchImpl,
      Headers,
      URLSearchParams,
      AbortSignal,
      console,
    });
    const send = (msg: unknown, sender: object = ownPage) =>
      new Promise<any>((resolve) => {
        if (!listener(msg, sender, resolve)) resolve('ignored');
      });
    return { send, setAccessLevel, stored };
  }

  const capture = (messages: unknown, metadata: object = {}) => ({
    type: 'BG_CAPTURE_SESSION',
    namespace: 'demo',
    metadata: {
      sourceApp: 'chatgpt',
      sourceSessionId: 's1',
      url: 'https://chatgpt.com/c/1',
      adapterVersion: 'v',
      ...metadata,
    },
    messages,
  });
  const message = (i: number, text = `m${i}`) => ({ key: `k${i}`, role: 'user', text, sequence: i });

  it('requests only the permissions it uses', () => {
    const manifest = JSON.parse(fs.readFileSync(dist('apps/brave-extension/dist/manifest.json'), 'utf8'));
    expect(manifest.permissions.sort()).toEqual(['activeTab', 'scripting', 'storage']);
    expect(manifest.host_permissions.sort()).toEqual([
      'http://127.0.0.1:4777/*',
      'https://chat.openai.com/*',
      'https://chatgpt.com/*',
      'https://claude.ai/*',
      'https://gemini.google.com/*',
    ]);
    expect(manifest).not.toHaveProperty('externally_connectable');
    expect(manifest).not.toHaveProperty('web_accessible_resources');
  });

  it('never assigns HTML from a page or the daemon', () => {
    for (const dir of ['apps/brave-extension/src', 'apps/dashboard/src']) {
      for (const file of fs
        .readdirSync(dist(dir), { recursive: true, encoding: 'utf8' })
        .filter((f) => f.endsWith('.ts'))) {
        expect(fs.readFileSync(path.join(dist(dir), file), 'utf8'), file).not.toMatch(
          /\.(?:innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|\beval\(/,
        );
      }
    }
  });

  it('ignores messages that do not come from its own pages', async () => {
    const fetchImpl = vi.fn();
    const { send, setAccessLevel } = loadBackground(fetchImpl as never);
    for (const sender of [
      { id: 'b'.repeat(32), url: ownPage.url },
      { id: ID, url: 'https://chatgpt.com/c/1', tab: { id: 1 } },
      { id: ID, url: `https://evil.example/chrome-extension://${ID}/` },
      {},
    ]) {
      expect(await send({ type: 'BG_GET_STATUS' }, sender)).toBe('ignored');
    }
    expect(await send('text')).toBe('ignored');
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(setAccessLevel).toHaveBeenCalledWith({ accessLevel: 'TRUSTED_CONTEXTS' });
  });

  it('validates captures before it sends them', async () => {
    const fetchImpl = vi.fn();
    const { send } = loadBackground(fetchImpl as never);
    for (const bad of [
      capture('nope'),
      capture([null]),
      capture([{ ...message(0), role: 'root' }]),
      capture([{ ...message(0), text: 5 }]),
      capture([message(0)], { sourceApp: 'other' }),
      capture([message(0)], { url: 'javascript:alert(1)' }),
      { ...capture([message(0)]), metadata: null },
    ]) {
      expect(await send(bad)).toMatchObject({ ok: false });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('captures a conversation that is larger than one daemon request allows', async () => {
    const daemon = startDaemonApp();
    const { code } = createPairingCode(daemon.config);
    const extensionHeaders = { origin: `chrome-extension://${ID}` };
    const { token } = (await daemon.call('POST', '/v1/pair', { headers: extensionHeaders, body: { code } })).json();
    const { send, stored } = loadBackground((async (url: string, init: RequestInit) => {
      const res = await daemon.app.inject({
        method: init.method as 'POST',
        url: new URL(url).pathname,
        headers: {
          ...Object.fromEntries(new Headers(init.headers).entries()),
          host: '127.0.0.1:4777',
          ...extensionHeaders,
        },
        payload: init.body as string,
      });
      return new Response(res.body, { status: res.statusCode });
    }) as never);
    stored.token = token;

    const messages = Array.from({ length: 650 }, (_, i) => message(i, `m${i} ${'é'.repeat(3000)}`));
    messages.push(message(650, 'z'.repeat(40_000)));
    const first = await send(capture(messages));
    expect(first).toMatchObject({ ok: true, messages_added: 651 });
    expect(await send(capture(messages))).toMatchObject({ status: 'up_to_date' });
    expect(daemon.store.getSessionWithMessages(first.session_id).messages).toHaveLength(651);
  });

  it('reports an offline daemon instead of leaving a rejected promise', async () => {
    const { send } = loadBackground((async () => {
      throw new TypeError('Failed to fetch');
    }) as never);
    expect(await send({ type: 'BG_GET_STATUS' })).toMatchObject({ ok: true, daemonReachable: false });
    expect(await send({ type: 'BG_FETCH_PACK', namespace: 'demo' })).toEqual({
      ok: false,
      error: expect.stringContaining('offline'),
    });
    expect(await send({ type: 'BG_UNPAIR' })).toEqual({ ok: true });
  });
});
