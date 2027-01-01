import fs from 'node:fs';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { redactSecrets, redactUnknown, toBoundedJson } from '../packages/core/dist/index.js';
import { FAKE_SECRETS, openStore, SECRET_NEEDLES } from './helpers.js';

const everySecret = Object.values(FAKE_SECRETS);

describe('secret redaction', () => {
  it.each(Object.entries(FAKE_SECRETS))('redacts %s and keeps the surrounding text', (_name, secret) => {
    const { redacted, redactionCount } = redactSecrets(`before text\n${secret}\n\n# after text`);
    expect(redactionCount).toBeGreaterThan(0);
    for (const needle of SECRET_NEEDLES) expect(redacted).not.toContain(needle);
    expect(redacted).toContain('before text');
    expect(redacted).toContain('# after text');
  });

  it('leaves ordinary URLs and prose alone', () => {
    const text = 'See https://example.com:8443/@team/docs and http://localhost:4777/v1. The password policy is strict.';
    expect(redactSecrets(text).redacted).toBe(text);
  });

  it('redacts quoted JSON fields, nested keys, and values below the depth limit', () => {
    expect(redactSecrets('{"db_password": "correct horse"}').redacted).not.toContain('correct horse');

    let deep: unknown = { note: FAKE_SECRETS.github };
    for (let i = 0; i < 12; i++) deep = { child: deep };
    const out = JSON.stringify(redactUnknown({ refresh_token: 'short', [FAKE_SECRETS.awsKey]: 1, deep }));
    expect(out).not.toContain('short');
    expect(out).not.toContain(FAKE_SECRETS.awsKey);
    expect(out).not.toContain(FAKE_SECRETS.github);
  });

  it('keeps oversized metadata as valid JSON', () => {
    const json = toBoundedJson({ text: '"\\'.repeat(20_000) }, 8000);
    expect(json.length).toBeLessThanOrEqual(8000);
    expect(JSON.parse(json).truncated).toBe(true);
  });

  it('handles hostile input at the message size limit without catastrophic backtracking', () => {
    const fill = (unit: string) => unit.repeat(Math.ceil(32_000 / unit.length)).slice(0, 32_000);
    const hostile = [
      '\n',
      ' ',
      'SECRET',
      'SECRET=',
      'eyJaaaaaaaaaaaa-',
      'eyJaaaaaaaaaa.',
      'postgres://a:',
      'postgres://::::',
      'a://b:c',
      'Bearer ',
      '"password":"',
      '"token" ',
      '\nCookie',
      ['-----BEGIN PRIVATE', 'KEY-----'].join(' '),
    ];
    for (const unit of hostile) {
      const started = performance.now();
      redactSecrets(fill(unit));
      expect(performance.now() - started, JSON.stringify(unit)).toBeLessThan(1000);
    }
  });

  it('never writes a secret to any table, FTS index, or database file', () => {
    const store = openStore();
    const dump = everySecret.join('\n');
    const session = store.importSession({
      namespace: 'sec',
      source_app: 'chatgpt',
      source_session_id: 'chatgpt:1',
      title: dump,
      url: `https://chatgpt.com/c/1?key=${FAKE_SECRETS.github}`,
      capture_method: 'extension',
      extract_memories: true,
      metadata: { nested: { dump } },
      messages: [
        { sequence: 0, role: 'user', content: dump, metadata: { dump } },
        { sequence: 1, role: 'assistant', content: `Decision: deploy using ${FAKE_SECRETS.github}` },
      ],
    });
    const memory = store.writeMemory({
      namespace: 'sec',
      kind: 'fact',
      content: dump,
      tags: [FAKE_SECRETS.awsKey],
      source: FAKE_SECRETS.github,
      normalized_key: FAKE_SECRETS.openai,
      confidence: 1,
      provenance: { source_ref: FAKE_SECRETS.postgres },
      metadata: { dump },
    });
    store.recordEvent({
      namespace: 'sec',
      session_id: FAKE_SECRETS.github,
      agent: 'agy',
      event_type: 'error',
      summary: dump.slice(0, 1900),
      payload: { dump, headers: { authorization: 'plain-value' } },
    });
    store.createHandoff({
      namespace: 'sec',
      summary: dump.slice(0, 1400),
      next_steps: [FAKE_SECRETS.jwt],
      open_files: [`/tmp/${FAKE_SECRETS.github}.txt`],
      blockers: [FAKE_SECRETS.mongodb],
      source: 'agy',
      idempotency_key: FAKE_SECRETS.github,
    });
    store.applyFeedback({
      memory_id: memory.id,
      action: 'archive',
      reason: dump.slice(0, 500),
      actor: FAKE_SECRETS.github,
    });

    const db = new Database(store.dbPath, { readonly: true });
    try {
      for (const table of [
        'projects',
        'sessions',
        'messages',
        'memories',
        'memory_sources',
        'agent_events',
        'handoffs',
        'audit_logs',
      ]) {
        const rows = JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all());
        expect(rows.length, table).toBeGreaterThan(2);
        for (const needle of SECRET_NEEDLES) expect(rows, table).not.toContain(needle);
      }
    } finally {
      db.close();
    }

    for (const needle of [FAKE_SECRETS.github, FAKE_SECRETS.awsKey, 'hunter2pass', 'fakefakefake']) {
      expect(store.searchMessages(needle, 'sec', 8)).toEqual([]);
      expect(store.searchMemories({ query: needle, limit: 8 })).toEqual([]);
    }
    // The raw files also cover FTS shadow tables. FTS5 lowercases its terms.
    const raw = ['', '-wal']
      .map((s) => fs.readFileSync(`${store.dbPath}${s}`, 'latin1'))
      .join('')
      .toLowerCase();
    for (const needle of SECRET_NEEDLES) expect(raw).not.toContain(needle.toLowerCase());
    expect(session.messages_added).toBe(2);
  });
});
