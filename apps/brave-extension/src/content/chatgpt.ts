import {
  deriveMessageKey,
  extractCleanText,
  type CapturedMessage,
  type ChatAdapter,
  type ConversationMetadata,
  type MessageRole,
} from './adapter.js';

export const CHATGPT_ADAPTER_VERSION = 'chatgpt-v2';

/** Isolated DOM adapter for ChatGPT supporting both codex-web and classic conversation DOMs. */
export class ChatGptAdapter implements ChatAdapter {
  private readonly doc: Document;
  private readonly getUrl: () => URL;

  constructor(doc: Document = document, getUrl: () => URL = () => new URL(window.location.href)) {
    this.doc = doc;
    this.getUrl = getUrl;
  }

  public canHandle(url: URL): boolean {
    return url.hostname === 'chatgpt.com' || url.hostname === 'chat.openai.com';
  }

  public async getConversationMetadata(): Promise<ConversationMetadata> {
    const url = this.getUrl();
    const match = /\/c\/([a-zA-Z0-9-]+)/.exec(url.pathname);
    const title = this.doc.title?.replace(/\s*[-|]\s*ChatGPT\s*$/i, '').trim() || undefined;
    return {
      sourceApp: 'chatgpt',
      sourceSessionId: match?.[1] ? `chatgpt:${match[1]}` : undefined,
      title,
      url: url.toString(),
      adapterVersion: CHATGPT_ADAPTER_VERSION,
    };
  }

  public async extractMessages(): Promise<CapturedMessage[]> {
    // Strategy 1: ChatGPT codex-web app-shell DOM ([data-conversation-role] + [data-transcript-key])
    const conversationRoles = Array.from(this.doc.querySelectorAll('[data-conversation-role]'));
    if (conversationRoles.length > 0) {
      const messages = this.extractFromConversationRoles(conversationRoles);
      if (messages.length > 0) {
        return messages;
      }
    }

    // Strategy 2: Classic ChatGPT DOM ([data-message-author-role] / conversation-turn articles)
    const roleNodes = Array.from(this.doc.querySelectorAll('[data-message-author-role]'));
    const turnNodes =
      roleNodes.length > 0
        ? roleNodes
        : Array.from(this.doc.querySelectorAll('article[data-testid^="conversation-turn-"]'));

    if (turnNodes.length === 0) {
      throw new Error(`Selector mismatch or empty conversation DOM on ChatGPT (${CHATGPT_ADAPTER_VERSION}).`);
    }

    const messages: CapturedMessage[] = [];
    for (const node of turnNodes) {
      const rawRole =
        node.getAttribute('data-message-author-role') ??
        node.querySelector('[data-message-author-role]')?.getAttribute('data-message-author-role') ??
        'unknown';
      const role = normalizeChatGptRole(rawRole);
      const bodyEl =
        node.querySelector('.markdown, .whitespace-pre-wrap, [data-message-content]') ?? node;
      const text = extractCleanText(bodyEl);
      if (!text) continue;

      const sequence = messages.length;
      const domId = node.getAttribute('data-message-id') ?? node.getAttribute('data-testid');
      messages.push({
        key: deriveMessageKey(role, sequence, text, domId),
        role,
        text,
        sequence,
      });
    }

    if (messages.length === 0) {
      throw new Error(`No readable message text found on ChatGPT (${CHATGPT_ADAPTER_VERSION}).`);
    }
    return messages;
  }

  private extractFromConversationRoles(roleNodes: Element[]): CapturedMessage[] {
    const messages: CapturedMessage[] = [];
    for (const roleEl of roleNodes) {
      const rawRole = roleEl.getAttribute('data-conversation-role') ?? 'unknown';
      const role = normalizeChatGptRole(rawRole);
      const container = roleEl.closest('[data-transcript-key]');
      const bodyEl =
        roleEl.nextElementSibling ??
        container?.querySelector('[data-response-body]') ??
        roleEl.parentElement;
      if (!bodyEl) continue;

      const text = extractCleanText(bodyEl);
      if (!text) continue;

      const sequence = messages.length;
      const domId =
        container?.getAttribute('data-transcript-key') ??
        roleEl.parentElement?.getAttribute('data-content-search-unit-key');
      messages.push({
        key: deriveMessageKey(role, sequence, text, domId),
        role,
        text,
        sequence,
      });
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

function normalizeChatGptRole(raw: string): MessageRole {
  const val = raw.toLowerCase();
  if (val === 'user') return 'user';
  if (val === 'assistant') return 'assistant';
  if (val === 'system') return 'system';
  if (val === 'tool') return 'tool';
  return 'unknown';
}
