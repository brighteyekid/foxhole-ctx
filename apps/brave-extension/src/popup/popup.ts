interface BgStatusResponse {
  ok: boolean;
  daemonUrl: string;
  daemonReachable: boolean;
  paired: boolean;
  lastNamespace: string;
  projects: Array<{ namespace: string; name: string }>;
}

interface ContentPreviewResponse {
  ok: boolean;
  error?: string;
  totalCount?: number;
  metadata?: {
    sourceApp: 'chatgpt' | 'claude' | 'gemini';
    sourceSessionId?: string;
    title?: string;
    url: string;
    adapterVersion: string;
  };
}

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Missing element: ${id}`);
  return node as T;
}

const SITES: Record<string, { name: string; script: string }> = {
  'chatgpt.com': { name: 'ChatGPT', script: 'content-chatgpt.js' },
  'chat.openai.com': { name: 'ChatGPT', script: 'content-chatgpt.js' },
  'claude.ai': { name: 'Claude', script: 'content-claude.js' },
  'gemini.google.com': { name: 'Gemini', script: 'content-gemini.js' },
};

const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

function showStatus(text: string, isError = false): void {
  const box = el<HTMLParagraphElement>('status-box');
  box.textContent = text;
  box.classList.toggle('error', isError);
  box.hidden = false;
}

/** Runs a popup action and shows any failure in the status box instead of losing it as an unhandled rejection. */
async function run(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (err) {
    showStatus(err instanceof Error ? err.message : 'Something went wrong. Reopen the popup and try again.', true);
  }
}

/** Runs an action with its button disabled, so that a second click cannot start it twice. */
async function runWithButton(id: string, busyText: string, action: () => Promise<void>): Promise<void> {
  const button = el<HTMLButtonElement>(id);
  const label = button.textContent;
  button.disabled = true;
  button.textContent = busyText;
  await run(action);
  button.textContent = label;
  button.disabled = false;
}

async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] ?? null;
}

async function refreshPopup(): Promise<void> {
  const status = (await chrome.runtime.sendMessage({ type: 'BG_GET_STATUS' })) as BgStatusResponse;
  const badge = el<HTMLSpanElement>('daemon-badge');
  const ready = status.daemonReachable && status.paired;

  badge.textContent = ready ? 'Connected' : status.daemonReachable ? 'Not paired' : 'Offline';
  badge.className = `state ${ready ? 'online' : status.daemonReachable ? '' : 'offline'}`;
  el('offline-panel').hidden = status.daemonReachable;
  el('pair-panel').hidden = !status.daemonReachable || status.paired;
  el('main-panel').hidden = !ready;
  el('paired-footer').hidden = !ready;

  if (!ready) {
    if (status.daemonReachable) el('pair-code').focus();
    return;
  }

  el<HTMLSelectElement>('project-select').replaceChildren(
    ...status.projects.map((p) => {
      const label = p.name.toLowerCase() === p.namespace ? p.name : `${p.name} (${p.namespace})`;
      const selected = p.namespace === status.lastNamespace;
      return new Option(label, p.namespace, selected, selected);
    }),
  );

  await inspectActiveTab();
}

async function inspectActiveTab(): Promise<void> {
  const heading = el<HTMLHeadingElement>('site-status');
  const summary = el<HTMLParagraphElement>('preview-summary');
  const captureBtn = el<HTMLButtonElement>('capture-btn');
  captureBtn.disabled = true;

  const tab = await getActiveTab();
  const hostname = tab?.url && URL.canParse(tab.url) ? new URL(tab.url).hostname : '';
  const site = SITES[hostname];
  if (!tab?.id || !site) {
    heading.textContent = 'No conversation here';
    summary.textContent = 'Open a chat in ChatGPT, Claude, or Gemini to save it.';
    return;
  }

  heading.textContent = `${site.name} conversation`;
  try {
    const preview = (await sendMessageWithAutoInject(tab.id, hostname, {
      type: 'FOXHOLE_PREVIEW',
    })) as ContentPreviewResponse;
    if (!preview?.ok) {
      summary.textContent = preview?.error ?? `Couldn't read this ${site.name} page.`;
      return;
    }
    const count = preview.totalCount ?? 0;
    heading.textContent = preview.metadata?.title || heading.textContent;
    summary.textContent = count > 0 ? `${plural(count, 'message')} on ${site.name}` : 'This chat has no messages yet.';
    captureBtn.disabled = count === 0;
  } catch {
    summary.textContent = `Reload the ${site.name} tab, then open this again.`;
  }
}

async function sendMessageWithAutoInject(tabId: number, hostname: string, payload: unknown): Promise<unknown> {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch {
    const site = SITES[hostname];
    if (!site) throw new Error('This page is not supported.');
    await chrome.scripting.executeScript({ target: { tabId }, files: [site.script] });
    return await chrome.tabs.sendMessage(tabId, payload);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  void run(refreshPopup);

  el('retry-btn').addEventListener('click', () => void runWithButton('retry-btn', 'Checking…', refreshPopup));

  el('pair-panel').addEventListener('submit', (ev) => {
    ev.preventDefault();
    void runWithButton('pair-btn', 'Pairing…', async () => {
      const code = el<HTMLInputElement>('pair-code').value.trim();
      const res = (await chrome.runtime.sendMessage({ type: 'BG_PAIR', code })) as {
        ok: boolean;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(res.error ?? 'Pairing failed. Run "ctx pair" for a new code.');
      }
      showStatus('This browser is paired.');
      await refreshPopup();
    });
  });

  el('unpair-btn').addEventListener(
    'click',
    () =>
      void run(async () => {
        await chrome.runtime.sendMessage({ type: 'BG_UNPAIR' });
        showStatus('This browser is no longer paired.');
        await refreshPopup();
      }),
  );

  el<HTMLSelectElement>('project-select').addEventListener(
    'change',
    (ev) =>
      void run(async () => {
        const target = ev.target as HTMLSelectElement;
        await chrome.runtime.sendMessage({ type: 'BG_SET_NAMESPACE', namespace: target.value });
      }),
  );

  const newProjectForm = el<HTMLFormElement>('new-proj-row');
  const setNewProjectOpen = (open: boolean) => {
    newProjectForm.hidden = !open;
    el('new-proj-toggle').setAttribute('aria-expanded', String(open));
    if (open) el('new-proj-input').focus();
  };
  el('new-proj-toggle').addEventListener('click', () => setNewProjectOpen(newProjectForm.hidden));

  newProjectForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    void runWithButton('new-proj-create', 'Creating…', async () => {
      const name = el<HTMLInputElement>('new-proj-input').value.trim();
      const res = (await chrome.runtime.sendMessage({ type: 'BG_CREATE_PROJECT', name })) as {
        ok: boolean;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(res.error ?? 'The project could not be created.');
      }
      newProjectForm.reset();
      setNewProjectOpen(false);
      showStatus(`Project "${name}" is ready.`);
      await refreshPopup();
    });
  });

  el('capture-btn').addEventListener(
    'click',
    () =>
      void runWithButton('capture-btn', 'Saving…', async () => {
        const tab = await getActiveTab();
        if (!tab?.id || !tab.url) return;
        const extracted = (await sendMessageWithAutoInject(tab.id, new URL(tab.url).hostname, {
          type: 'FOXHOLE_EXTRACT',
        })) as {
          ok: boolean;
          error?: string;
          metadata?: unknown;
          messages?: unknown[];
        };
        if (!extracted?.ok) {
          throw new Error(extracted?.error ?? 'The conversation could not be read.');
        }

        const res = (await chrome.runtime.sendMessage({
          type: 'BG_CAPTURE_SESSION',
          namespace: el<HTMLSelectElement>('project-select').value || 'global',
          metadata: extracted.metadata,
          messages: extracted.messages,
        })) as {
          ok: boolean;
          error?: string;
          status?: string;
          messages_added?: number;
          extracted_count?: number;
        };
        if (!res.ok) {
          throw new Error(res.error ?? 'The conversation could not be saved.');
        }
        if (res.status === 'up_to_date') {
          showStatus('Already saved. There are no new messages.');
          return;
        }
        const found = res.extracted_count ?? 0;
        showStatus(
          `Saved ${plural(res.messages_added ?? 0, 'message')}${found > 0 ? ` and found ${plural(found, 'memory', 'memories')}` : ''}.`,
        );
      }),
  );

  el('fetch-pack-btn').addEventListener(
    'click',
    () =>
      void runWithButton('fetch-pack-btn', 'Copying…', async () => {
        const namespace = el<HTMLSelectElement>('project-select').value || 'global';
        const res = (await chrome.runtime.sendMessage({ type: 'BG_FETCH_PACK', namespace })) as {
          ok: boolean;
          error?: string;
          pack?: { markdown: string };
        };
        if (!res.ok || !res.pack) {
          throw new Error(res.error ?? 'The context could not be loaded.');
        }
        const output = el<HTMLTextAreaElement>('pack-output');
        const preview = el<HTMLDetailsElement>('pack-preview');
        output.value = `<context_snapshot namespace="${namespace}">\n${res.pack.markdown}\n</context_snapshot>`;
        preview.hidden = false;
        try {
          await navigator.clipboard.writeText(output.value);
          showStatus('Copied. Paste it into the chat.');
        } catch {
          preview.open = true;
          output.select();
          showStatus('The browser blocked copying. Copy the selected text instead.', true);
        }
      }),
  );
});
