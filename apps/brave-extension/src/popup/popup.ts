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

function showStatus(text: string, isError = false): void {
  const box = el<HTMLDivElement>('status-box');
  box.textContent = text;
  box.className = `status ${isError ? 'error' : 'ok'}`;
}

/** Runs a popup action and shows any failure in the status box instead of losing it as an unhandled rejection. */
function run(action: () => Promise<void>): void {
  action().catch((err: unknown) => {
    showStatus(err instanceof Error ? err.message : 'Something went wrong. Reopen the popup and retry.', true);
  });
}

async function getActiveTab(): Promise<chrome.tabs.Tab | null> {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs[0] ?? null;
}

async function refreshPopup(): Promise<void> {
  const status = (await chrome.runtime.sendMessage({ type: 'BG_GET_STATUS' })) as BgStatusResponse;
  const badge = el<HTMLSpanElement>('daemon-badge');
  const pairPanel = el<HTMLElement>('pair-panel');
  const mainPanel = el<HTMLElement>('main-panel');

  if (status.daemonReachable) {
    badge.textContent = 'Daemon Online';
    badge.className = 'badge online';
  } else {
    badge.textContent = 'Daemon Offline';
    badge.className = 'badge offline';
    showStatus('Foxhole daemon is unreachable on 127.0.0.1:4777.', true);
  }

  if (!status.paired) {
    pairPanel.classList.remove('hidden');
    mainPanel.classList.add('hidden');
    return;
  }

  pairPanel.classList.add('hidden');
  mainPanel.classList.remove('hidden');

  const select = el<HTMLSelectElement>('project-select');
  select.replaceChildren();
  for (const p of status.projects) {
    const opt = document.createElement('option');
    opt.value = p.namespace;
    opt.textContent = `${p.namespace} (${p.name})`;
    if (p.namespace === status.lastNamespace) {
      opt.selected = true;
    }
    select.appendChild(opt);
  }

  await inspectActiveTab(status.daemonReachable);
}

async function inspectActiveTab(daemonReachable: boolean): Promise<void> {
  const siteEl = el<HTMLSpanElement>('site-status');
  const previewEl = el<HTMLParagraphElement>('preview-summary');
  const captureBtn = el<HTMLButtonElement>('capture-btn');

  const tab = await getActiveTab();
  if (!tab?.id || !tab.url) {
    siteEl.textContent = 'Unavailable';
    captureBtn.disabled = true;
    return;
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(tab.url);
  } catch {
    siteEl.textContent = 'Unsupported';
    captureBtn.disabled = true;
    return;
  }

  const supported = ['chatgpt.com', 'chat.openai.com', 'claude.ai', 'gemini.google.com'].includes(
    parsedUrl.hostname,
  );
  if (!supported) {
    siteEl.textContent = parsedUrl.hostname;
    previewEl.textContent = 'Navigate to ChatGPT, Claude, or Gemini to capture.';
    captureBtn.disabled = true;
    return;
  }

  siteEl.textContent = parsedUrl.hostname;
  try {
    const preview = (await sendMessageWithAutoInject(tab.id, parsedUrl.hostname, {
      type: 'FOXHOLE_PREVIEW',
    })) as ContentPreviewResponse;
    if (!preview?.ok) {
      previewEl.textContent = preview?.error ?? 'Unable to extract messages on this page.';
      captureBtn.disabled = true;
      return;
    }
    const title = preview.metadata?.title ? `"${preview.metadata.title}" — ` : '';
    previewEl.textContent = `${title}${preview.totalCount ?? 0} messages ready (${preview.metadata?.adapterVersion}).`;
    captureBtn.disabled = !daemonReachable;
  } catch {
    previewEl.textContent = 'Content script not active yet. Refresh the chat tab and retry.';
    captureBtn.disabled = true;
  }
}

function scriptFileForHostname(hostname: string): string | null {
  if (hostname === 'chatgpt.com' || hostname === 'chat.openai.com') return 'content-chatgpt.js';
  if (hostname === 'claude.ai') return 'content-claude.js';
  if (hostname === 'gemini.google.com') return 'content-gemini.js';
  return null;
}

async function sendMessageWithAutoInject(
  tabId: number,
  hostname: string,
  payload: unknown,
): Promise<unknown> {
  try {
    return await chrome.tabs.sendMessage(tabId, payload);
  } catch {
    const file = scriptFileForHostname(hostname);
    if (!file || !chrome.scripting) {
      throw new Error('Content script unavailable.');
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [file],
    });
    return await chrome.tabs.sendMessage(tabId, payload);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  run(refreshPopup);

  el<HTMLButtonElement>('pair-btn').addEventListener('click', () => run(async () => {
    const code = el<HTMLInputElement>('pair-code').value.trim();
    const res = (await chrome.runtime.sendMessage({ type: 'BG_PAIR', code })) as {
      ok: boolean;
      error?: string;
    };
    if (!res.ok) {
      showStatus(res.error ?? 'Pairing failed.', true);
      return;
    }
    showStatus('Paired with Foxhole Daemon.');
    await refreshPopup();
  }));

  el<HTMLButtonElement>('unpair-btn').addEventListener('click', () => run(async () => {
    await chrome.runtime.sendMessage({ type: 'BG_UNPAIR' });
    showStatus('Extension unpaired.');
    await refreshPopup();
  }));

  el<HTMLSelectElement>('project-select').addEventListener('change', (ev) => run(async () => {
    const target = ev.target as HTMLSelectElement;
    await chrome.runtime.sendMessage({ type: 'BG_SET_NAMESPACE', namespace: target.value });
  }));

  el<HTMLButtonElement>('new-proj-toggle').addEventListener('click', () => {
    el<HTMLDivElement>('new-proj-row').classList.toggle('hidden');
  });

  el<HTMLButtonElement>('new-proj-create').addEventListener('click', () => run(async () => {
    const name = el<HTMLInputElement>('new-proj-input').value.trim();
    const res = (await chrome.runtime.sendMessage({ type: 'BG_CREATE_PROJECT', name })) as {
      ok: boolean;
      error?: string;
      project?: { namespace: string };
    };
    if (!res.ok) {
      showStatus(res.error ?? 'Failed to create project.', true);
      return;
    }
    el<HTMLInputElement>('new-proj-input').value = '';
    el<HTMLDivElement>('new-proj-row').classList.add('hidden');
    showStatus(`Project "${res.project?.namespace}" ready.`);
    await refreshPopup();
  }));

  el<HTMLButtonElement>('capture-btn').addEventListener('click', () => run(async () => {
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
      showStatus(extracted?.error ?? 'Extraction failed.', true);
      return;
    }

    const namespace = el<HTMLSelectElement>('project-select').value || 'global';
    const captureRes = (await chrome.runtime.sendMessage({
      type: 'BG_CAPTURE_SESSION',
      namespace,
      metadata: extracted.metadata,
      messages: extracted.messages,
    })) as {
      ok: boolean;
      error?: string;
      status?: string;
      messages_added?: number;
      extracted_count?: number;
    };
    if (!captureRes.ok) {
      showStatus(captureRes.error ?? 'Capture upload failed.', true);
      return;
    }
    if (captureRes.status === 'up_to_date') {
      showStatus('Conversation is already up to date in Foxhole.');
    } else {
      showStatus(
        `Captured ${captureRes.messages_added} message(s), extracted ${captureRes.extracted_count} candidate memory(ies).`,
      );
    }
  }));

  el<HTMLButtonElement>('fetch-pack-btn').addEventListener('click', () => run(async () => {
    const namespace = el<HTMLSelectElement>('project-select').value || 'global';
    const res = (await chrome.runtime.sendMessage({ type: 'BG_FETCH_PACK', namespace })) as {
      ok: boolean;
      error?: string;
      pack?: { markdown: string; total_chars: number };
    };
    if (!res.ok || !res.pack) {
      showStatus(res.error ?? 'Failed to fetch context pack.', true);
      return;
    }
    const output = el<HTMLTextAreaElement>('pack-output');
    output.value = `<context_snapshot namespace="${namespace}">\n${res.pack.markdown}\n</context_snapshot>`;
    try {
      await navigator.clipboard.writeText(output.value);
      showStatus(`Copied ${output.value.length} chars for "${namespace}".`);
    } catch {
      showStatus(`Loaded ${output.value.length} chars for "${namespace}" (select & copy below).`);
    }
  }));
});
