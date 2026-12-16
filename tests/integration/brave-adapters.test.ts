import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';
import { ChatGptAdapter } from '../../apps/brave-extension/src/content/chatgpt.js';
import { ClaudeAdapter } from '../../apps/brave-extension/src/content/claude.js';
import { GeminiAdapter } from '../../apps/brave-extension/src/content/gemini.js';

const fixturesDir = path.resolve(import.meta.dirname, '../fixtures');

describe('Brave extension DOM adapters against saved fixtures', () => {
  it('extracts ordered messages and metadata from ChatGPT fixture', async () => {
    const html = fs.readFileSync(path.join(fixturesDir, 'chatgpt.html'), 'utf8');
    const dom = new JSDOM(html, { url: 'https://chatgpt.com/c/6789-arch-review' });
    const adapter = new ChatGptAdapter(dom.window.document, () => new URL(dom.window.location.href));

    expect(adapter.canHandle(new URL(dom.window.location.href))).toBe(true);
    expect(adapter.canHandle(new URL('https://claude.ai/chat/1'))).toBe(false);

    const meta = await adapter.getConversationMetadata();
    expect(meta.sourceApp).toBe('chatgpt');
    expect(meta.sourceSessionId).toBe('chatgpt:6789-arch-review');
    expect(meta.title).toBe('Auth Architecture Review');

    const messages = await adapter.extractMessages();
    expect(messages.length).toBe(2);
    expect(messages[0]!.role).toBe('user');
    expect(messages[0]!.text).toContain('How should we persist tokens locally');
    expect(messages[0]!.text).not.toContain('Copy');
    expect(messages[1]!.role).toBe('assistant');
    expect(messages[1]!.text).toContain('Decision: Store only SHA-256 token hashes');
  });

  it('extracts ordered messages from modern 2026 ChatGPT codex-web DOM fixture', async () => {
    const html = fs.readFileSync(path.join(fixturesDir, 'chatgpt-codex-web.html'), 'utf8');
    const dom = new JSDOM(html, { url: 'https://chatgpt.com/c/6b21d19d-a038-83ee-8ce9-602c9c0eece7' });
    const adapter = new ChatGptAdapter(dom.window.document, () => new URL(dom.window.location.href));

    const meta = await adapter.getConversationMetadata();
    expect(meta.sourceApp).toBe('chatgpt');
    expect(meta.sourceSessionId).toBe('chatgpt:6b21d19d-a038-83ee-8ce9-602c9c0eece7');
    expect(meta.title).toBe('G Talent Overview');
    expect(meta.adapterVersion).toBe('chatgpt-v2');

    const messages = await adapter.extractMessages();
    expect(messages.length).toBe(2);
    expect(messages[0]!.role).toBe('user');
    expect(messages[0]!.key).toBe('dom:user-message-1gwyrgx-0');
    expect(messages[0]!.text).not.toContain('You said:');
    expect(messages[0]!.text).toContain('https://www.gtalent.jp/en about them');
    expect(messages[1]!.role).toBe('assistant');
    expect(messages[1]!.key).toBe('dom:b80024f9-c362-4680-9bf9-97e02808f012');
    expect(messages[1]!.text).not.toContain('ChatGPT said:');
    expect(messages[1]!.text).toContain('G Talent (Japan) — Company Overview');
  });

  it('extracts ordered messages and metadata from Claude fixture', async () => {
    const html = fs.readFileSync(path.join(fixturesDir, 'claude.html'), 'utf8');
    const dom = new JSDOM(html, { url: 'https://claude.ai/chat/abc-123' });
    const adapter = new ClaudeAdapter(dom.window.document, () => new URL(dom.window.location.href));

    expect(adapter.canHandle(new URL(dom.window.location.href))).toBe(true);
    const meta = await adapter.getConversationMetadata();
    expect(meta.sourceApp).toBe('claude');
    expect(meta.sourceSessionId).toBe('claude:abc-123');
    expect(meta.title).toBe('SQLite FTS5 Sync');

    const messages = await adapter.extractMessages();
    expect(messages.length).toBe(2);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[1]!.text).toContain('Constraint: Never allow MCP writes');
  });

  it('extracts ordered messages and metadata from Gemini fixture', async () => {
    const html = fs.readFileSync(path.join(fixturesDir, 'gemini.html'), 'utf8');
    const dom = new JSDOM(html, { url: 'https://gemini.google.com/app/xyz-999' });
    const adapter = new GeminiAdapter(dom.window.document, () => new URL(dom.window.location.href));

    expect(adapter.canHandle(new URL(dom.window.location.href))).toBe(true);
    const meta = await adapter.getConversationMetadata();
    expect(meta.sourceApp).toBe('gemini');
    expect(meta.sourceSessionId).toBe('gemini:xyz-999');
    expect(meta.title).toBe('OpenCode Integration');

    const messages = await adapter.extractMessages();
    expect(messages.length).toBe(2);
    expect(messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(messages[1]!.text).toContain("session.hook('context')");
  });

  it('throws explicit diagnostic error when DOM selectors break instead of saving empty data', async () => {
    const html = fs.readFileSync(path.join(fixturesDir, 'broken.html'), 'utf8');
    const dom = new JSDOM(html, { url: 'https://chatgpt.com/c/broken' });

    await expect(new ChatGptAdapter(dom.window.document).extractMessages()).rejects.toThrow(
      /Selector mismatch/i,
    );
    await expect(new ClaudeAdapter(dom.window.document).extractMessages()).rejects.toThrow(
      /Selector mismatch/i,
    );
    await expect(new GeminiAdapter(dom.window.document).extractMessages()).rejects.toThrow(
      /Selector mismatch/i,
    );
  });
});
