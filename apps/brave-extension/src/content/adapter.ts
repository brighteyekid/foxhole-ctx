export type SupportedSite = 'chatgpt' | 'claude' | 'gemini';
export type MessageRole = 'user' | 'assistant' | 'system' | 'tool' | 'unknown';

export interface ConversationMetadata {
  sourceApp: SupportedSite;
  sourceSessionId?: string;
  title?: string;
  url: string;
  adapterVersion: string;
}

export interface CapturedMessage {
  key: string;
  role: MessageRole;
  text: string;
  sequence: number;
  timestamp?: number;
}

export interface ChatAdapter {
  canHandle(url: URL): boolean;
  getConversationMetadata(): Promise<ConversationMetadata>;
  extractMessages(): Promise<CapturedMessage[]>;
  observeChanges?(onChange: () => void): () => void;
}

const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'DD',
  'DIV',
  'DL',
  'DT',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'TABLE',
  'TR',
  'UL',
]);

/** Deterministic non-cryptographic 64-bit hex digest for stable client-side message keys. */
export function deriveMessageKey(role: MessageRole, sequence: number, text: string, domId?: string | null): string {
  if (domId && domId.trim().length > 0) {
    return `dom:${domId.trim().slice(0, 96)}`;
  }
  const normalized = `${role}:${sequence}:${text.trim().replace(/\s+/g, ' ')}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `drv:${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}`;
}

/** Extracts visible readable text with clean block line breaks while stripping UI chrome. */
export function extractCleanText(root: Element): string {
  const clone = root.cloneNode(true) as Element;
  const noisy = clone.querySelectorAll(
    'script, style, noscript, svg, .sr-only, [hidden], [data-conversation-role], button[aria-label*="Copy" i]',
  );
  for (const el of noisy) {
    el.remove();
  }

  const chunks: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const value = (node.nodeValue ?? '').replace(/\u00a0/g, ' ');
      if (value) chunks.push(value);
      return;
    }
    if (node.nodeType !== 1) {
      return;
    }
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (tag === 'BR') {
      chunks.push('\n');
      return;
    }
    const isBlock = BLOCK_TAGS.has(tag);
    if (isBlock) chunks.push('\n');
    for (const child of Array.from(el.childNodes)) {
      walk(child);
    }
    if (isBlock) chunks.push('\n');
  };

  walk(clone);
  return chunks
    .join('')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
