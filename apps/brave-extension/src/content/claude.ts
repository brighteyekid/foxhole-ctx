import {
  deriveMessageKey,
  extractCleanText,
  type CapturedMessage,
  type ChatAdapter,
  type ConversationMetadata,
} from './adapter.js';

export const CLAUDE_ADAPTER_VERSION = 'claude-v1';

/** Isolated DOM adapter for Claude Web (claude.ai). */
export class ClaudeAdapter implements ChatAdapter {
  private readonly doc: Document;
  private readonly getUrl: () => URL;

  constructor(doc: Document = document, getUrl: () => URL = () => new URL(window.location.href)) {
    this.doc = doc;
    this.getUrl = getUrl;
  }

  public canHandle(url: URL): boolean {
    return url.hostname === 'claude.ai';
  }

  public async getConversationMetadata(): Promise<ConversationMetadata> {
    const url = this.getUrl();
    const match = /\/chat\/([a-zA-Z0-9-]+)/.exec(url.pathname);
    const titleEl = this.doc.querySelector('[data-testid="chat-title-button"], header h1');
    const title =
      titleEl?.textContent?.trim() || this.doc.title?.replace(/\s*[-|]\s*Claude\s*$/i, '').trim() || undefined;
    return {
      sourceApp: 'claude',
      sourceSessionId: match?.[1] ? `claude:${match[1]}` : undefined,
      title,
      url: url.toString(),
      adapterVersion: CLAUDE_ADAPTER_VERSION,
    };
  }

  public async extractMessages(): Promise<CapturedMessage[]> {
    const nodes = Array.from(
      this.doc.querySelectorAll(
        '[data-testid="user-message"], .font-claude-response, [data-testid="assistant-message"], [data-message-role]',
      ),
    );

    if (nodes.length === 0) {
      throw new Error(`Selector mismatch or empty conversation DOM on Claude (${CLAUDE_ADAPTER_VERSION}).`);
    }

    const messages: CapturedMessage[] = [];
    for (const node of nodes) {
      const explicitRole = node.getAttribute('data-message-role');
      const isUser =
        explicitRole === 'user' ||
        node.getAttribute('data-testid') === 'user-message' ||
        node.classList.contains('font-user-message');
      const role = isUser ? 'user' : 'assistant';

      const contentEl = node.querySelector('.standard-markdown, .prose, .whitespace-pre-wrap') ?? node;
      const text = extractCleanText(contentEl);
      if (!text) continue;

      const sequence = messages.length;
      const domId = node.getAttribute('data-message-id');
      messages.push({
        key: deriveMessageKey(role, sequence, text, domId),
        role,
        text,
        sequence,
      });
    }

    if (messages.length === 0) {
      throw new Error(`No readable message text found on Claude (${CLAUDE_ADAPTER_VERSION}).`);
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
