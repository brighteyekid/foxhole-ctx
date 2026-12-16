import {
  deriveMessageKey,
  extractCleanText,
  type CapturedMessage,
  type ChatAdapter,
  type ConversationMetadata,
} from './adapter.js';

export const GEMINI_ADAPTER_VERSION = 'gemini-v1';

/** Isolated DOM adapter for Gemini Web (gemini.google.com). */
export class GeminiAdapter implements ChatAdapter {
  private readonly doc: Document;
  private readonly getUrl: () => URL;

  constructor(doc: Document = document, getUrl: () => URL = () => new URL(window.location.href)) {
    this.doc = doc;
    this.getUrl = getUrl;
  }

  public canHandle(url: URL): boolean {
    return url.hostname === 'gemini.google.com';
  }

  public async getConversationMetadata(): Promise<ConversationMetadata> {
    const url = this.getUrl();
    const match = /\/app\/([a-zA-Z0-9_-]+)/.exec(url.pathname);
    const titleEl = this.doc.querySelector('.conversation-title, [data-test-id="conversation-title"]');
    const title =
      titleEl?.textContent?.trim() ||
      this.doc.title?.replace(/\s*[-|]\s*(?:Google )?Gemini\s*$/i, '').trim() ||
      undefined;
    return {
      sourceApp: 'gemini',
      sourceSessionId: match?.[1] ? `gemini:${match[1]}` : undefined,
      title,
      url: url.toString(),
      adapterVersion: GEMINI_ADAPTER_VERSION,
    };
  }

  public async extractMessages(): Promise<CapturedMessage[]> {
    const nodes = Array.from(
      this.doc.querySelectorAll(
        'user-query, model-response, [data-message-author], .query-text, .model-response-text',
      ),
    );

    const filteredNodes = nodes.filter((node) => {
      if (node.classList.contains('query-text') && node.closest('user-query')) {
        return false;
      }
      if (node.classList.contains('model-response-text') && node.closest('model-response')) {
        return false;
      }
      return true;
    });

    if (filteredNodes.length === 0) {
      throw new Error(`Selector mismatch or empty conversation DOM on Gemini (${GEMINI_ADAPTER_VERSION}).`);
    }

    const messages: CapturedMessage[] = [];
    for (const node of filteredNodes) {
      const tag = node.tagName.toLowerCase();
      const authorAttr = node.getAttribute('data-message-author')?.toLowerCase();
      const isUser =
        tag === 'user-query' ||
        authorAttr === 'user' ||
        node.classList.contains('query-text');
      const role = isUser ? 'user' : 'assistant';

      const contentEl =
        node.querySelector('.query-text, .model-response-text, .markdown') ?? node;
      const text = extractCleanText(contentEl);
      if (!text) continue;

      const sequence = messages.length;
      const domId = node.getAttribute('id') ?? node.getAttribute('data-turn-id');
      messages.push({
        key: deriveMessageKey(role, sequence, text, domId),
        role,
        text,
        sequence,
      });
    }

    if (messages.length === 0) {
      throw new Error(`No readable message text found on Gemini (${GEMINI_ADAPTER_VERSION}).`);
    }
    return messages;
  }

  public observeChanges(onChange: () => void): () => void {
    const observer = new MutationObserver(() => onChange());
    if (this.doc.body) {
      observer.observe(this.doc.body, { childList: true, subtree: true });
    }
    return () => observer.disconnect();
  }
}
