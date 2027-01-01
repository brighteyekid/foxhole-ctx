import type { ChatAdapter } from './adapter.js';

declare global {
  interface Window {
    __foxholeContentRegistered?: boolean;
  }
}

/** Attaches popup-to-content-script message handlers once per page for preview and extraction. */
export function registerAdapterRuntime(adapter: ChatAdapter): void {
  if (window.__foxholeContentRegistered) {
    return;
  }
  window.__foxholeContentRegistered = true;

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || !message || typeof message !== 'object') {
      return false;
    }

    if (message.type === 'FOXHOLE_EXTRACT' || message.type === 'FOXHOLE_PREVIEW') {
      (async () => {
        const url = new URL(window.location.href);
        if (!adapter.canHandle(url)) {
          return { ok: false, error: `Unsupported site for this adapter: ${url.hostname}` };
        }
        const metadata = await adapter.getConversationMetadata();
        const messages = await adapter.extractMessages();
        return {
          ok: true,
          metadata,
          messages: message.type === 'FOXHOLE_PREVIEW' ? messages.slice(0, 3) : messages,
          totalCount: messages.length,
        };
      })()
        .then((res) => sendResponse(res))
        .catch((err: unknown) => {
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : 'DOM extraction failed.',
          });
        });
      return true;
    }

    return false;
  });
}
