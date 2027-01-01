import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensurePrivateDir,
  FoxholeError,
  HandoffInputSchema,
  MemoryKindSchema,
  MemoryStatusSchema,
  MemoryWriteSchema,
  NamespaceSchema,
  ProjectCreateSchema,
  SessionImportSchema,
  SourceAppSchema,
  toSingleLine,
  truncateText,
  validateSafeFilePath,
  type FoxholeConfig,
  type MemoryRecord,
  type SourceApp,
} from '@foxhole-ctx/core';
import { createPairingCode, ensureLocalToken, readLocalToken, type PairingPurpose } from '@foxhole-ctx/daemon';
import { FoxholeBackendClient } from '@foxhole-ctx/mcp';
import { FoxholeStore } from '@foxhole-ctx/storage';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export interface ParsedArgs {
  positional: string[];
  flags: Map<string, string[]>;
}

/** Parses CLI flags (--key value, --key=value, --bool-flag) and positional args cleanly. */
export function parseCliArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token) continue;
    if (!token.startsWith('--')) {
      positional.push(token);
      continue;
    }
    const withoutPrefix = token.slice(2);
    const eqIdx = withoutPrefix.indexOf('=');
    if (eqIdx !== -1) {
      const key = withoutPrefix.slice(0, eqIdx);
      const val = withoutPrefix.slice(eqIdx + 1);
      flags.set(key, [...(flags.get(key) ?? []), val]);
      continue;
    }
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      flags.set(withoutPrefix, [...(flags.get(withoutPrefix) ?? []), next]);
      i++;
    } else {
      flags.set(withoutPrefix, [...(flags.get(withoutPrefix) ?? []), 'true']);
    }
  }

  return { positional, flags };
}

function getFlag(parsed: ParsedArgs, name: string): string | undefined {
  const vals = parsed.flags.get(name);
  return vals?.[vals.length - 1];
}

function getAllFlags(parsed: ParsedArgs, name: string): string[] {
  return parsed.flags.get(name) ?? [];
}

function hasBoolFlag(parsed: ParsedArgs, name: string): boolean {
  const val = getFlag(parsed, name);
  return val === 'true' || val === '1';
}

async function readStdinText(): Promise<string> {
  if (process.stdin.isTTY) {
    return '';
  }
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function callDaemonOrNull<T>(config: FoxholeConfig, method: string, route: string, body?: unknown): Promise<T | null> {
  return new FoxholeBackendClient(config).requestDaemon<T>(method, route, body);
}

async function checkDaemonHealth(config: FoxholeConfig): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1000);
  try {
    const res = await fetch(`http://${config.host}:${config.port}/v1/health`, {
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function requestPairingCode(
  config: FoxholeConfig,
  purpose: PairingPurpose,
): Promise<{ code: string; expires_at: number }> {
  const viaDaemon = await callDaemonOrNull<{ code: string; expires_at: number }>(config, 'POST', '/v1/pair/code', {
    purpose,
  });
  return viaDaemon ?? createPairingCode(config, purpose);
}

export async function handleDaemonCommand(sub: string | undefined, config: FoxholeConfig): Promise<void> {
  if (sub === 'start') {
    if (await checkDaemonHealth(config)) {
      process.stdout.write(`Daemon already running at http://${config.host}:${config.port}\n`);
      return;
    }
    ensurePrivateDir(config.homeDir);
    ensureLocalToken(config);
    const daemonMain = path.resolve(__dirname, '../../apps/daemon/dist/main.js');
    const logPath = path.join(config.homeDir, 'daemon.log');
    const outFd = fs.openSync(logPath, 'a', 0o600);
    const child = spawn(process.execPath, [daemonMain], {
      detached: true,
      stdio: ['ignore', outFd, outFd],
      env: process.env,
    });
    child.unref();

    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 150));
      if (await checkDaemonHealth(config)) {
        process.stdout.write(`Daemon started (pid ${child.pid}) on http://${config.host}:${config.port}\n`);
        return;
      }
    }
    throw new FoxholeError('INTERNAL_ERROR', `Daemon did not become healthy; inspect ${logPath}`);
  }

  if (sub === 'status') {
    const alive = await checkDaemonHealth(config);
    if (!alive) {
      process.stdout.write(`Daemon offline (expected http://${config.host}:${config.port})\n`);
      process.exitCode = 1;
      return;
    }
    const status = await callDaemonOrNull<Record<string, unknown>>(config, 'GET', '/v1/status');
    process.stdout.write(
      `${JSON.stringify({ reachable: true, url: `http://${config.host}:${config.port}`, ...status }, null, 2)}\n`,
    );
    return;
  }

  if (sub === 'stop') {
    const pidPath = path.join(config.homeDir, 'daemon.pid');
    if (!fs.existsSync(pidPath)) {
      process.stdout.write('No daemon PID file found.\n');
      return;
    }
    const pid = Number.parseInt(fs.readFileSync(pidPath, 'utf8').trim(), 10);
    if (!Number.isFinite(pid)) {
      fs.unlinkSync(pidPath);
      return;
    }
    if (!(await checkDaemonHealth(config))) {
      // After a crash the recorded pid may belong to an unrelated process, so it is not signalled.
      process.stdout.write(`Daemon is not answering. If pid ${pid} is a hung foxhole-ctx daemon, stop it yourself.\n`);
      process.exitCode = 1;
      return;
    }
    try {
      process.kill(pid, 'SIGTERM');
      process.stdout.write(`Sent SIGTERM to daemon pid ${pid}\n`);
    } catch {
      process.stdout.write(`Daemon pid ${pid} not running; removed stale PID file.\n`);
      if (fs.existsSync(pidPath)) fs.unlinkSync(pidPath);
    }
    return;
  }

  if (sub === 'pair-code' || sub === 'pair') {
    const res = await requestPairingCode(config, 'extension');
    process.stdout.write(`Pairing Code: ${res.code}\nExpires: ${new Date(res.expires_at).toISOString()}\n`);
    return;
  }

  if (sub === 'dashboard') {
    const res = await requestPairingCode(config, 'dashboard');
    process.stdout.write(
      `Open http://${config.host}:${config.port}/#code=${res.code}\nThe link works once and expires ${new Date(res.expires_at).toISOString()}\n`,
    );
    return;
  }

  throw new FoxholeError('VALIDATION_ERROR', `Unknown daemon subcommand: ${sub ?? '(missing)'}`);
}

export async function handleProjectCommand(
  sub: string | undefined,
  parsed: ParsedArgs,
  config: FoxholeConfig,
): Promise<void> {
  if (sub === 'list') {
    const viaDaemon = await callDaemonOrNull<{
      projects: Array<{ id: string; namespace: string; name: string; root_path: string | null }>;
    }>(config, 'GET', '/v1/projects');
    let projects = viaDaemon?.projects;
    if (!projects) {
      const store = new FoxholeStore(config.dbPath);
      try {
        projects = store.listProjects();
      } finally {
        store.close();
      }
    }
    for (const p of projects) {
      process.stdout.write(`${p.namespace.padEnd(24)} ${p.name.padEnd(24)} ${p.root_path ?? '-'}\n`);
    }
    return;
  }

  if (sub === 'create') {
    const name = parsed.positional[2];
    if (!name) {
      throw new FoxholeError('VALIDATION_ERROR', 'Usage: ctx project create <name> [--namespace <ns>] [--root <path>]');
    }
    const payload = ProjectCreateSchema.parse({
      name,
      namespace: getFlag(parsed, 'namespace'),
      root_path: getFlag(parsed, 'root'),
    });
    const viaDaemon = await callDaemonOrNull<{ project: unknown }>(config, 'POST', '/v1/projects', payload);
    if (viaDaemon) {
      process.stdout.write(`${JSON.stringify(viaDaemon.project, null, 2)}\n`);
      return;
    }
    const store = new FoxholeStore(config.dbPath);
    try {
      const proj = store.ensureProject(payload);
      process.stdout.write(`${JSON.stringify(proj, null, 2)}\n`);
    } finally {
      store.close();
    }
    return;
  }

  throw new FoxholeError('VALIDATION_ERROR', `Unknown project subcommand: ${sub ?? '(missing)'}`);
}

export async function handleMemoryCommand(
  sub: string | undefined,
  parsed: ParsedArgs,
  config: FoxholeConfig,
): Promise<void> {
  if (sub === 'list') {
    const ns = getFlag(parsed, 'namespace');
    const statusRaw = getFlag(parsed, 'status');
    const limit = Number.parseInt(getFlag(parsed, 'limit') ?? '50', 10);
    const status = statusRaw ? MemoryStatusSchema.parse(statusRaw) : undefined;

    const params = new URLSearchParams({ limit: String(limit) });
    if (ns) params.set('namespace', ns);
    if (status) params.set('status', status);
    const viaDaemon = await callDaemonOrNull<{ memories: MemoryRecord[] }>(
      config,
      'GET',
      `/v1/memories?${params.toString()}`,
    );

    let memories = viaDaemon?.memories;
    if (!memories) {
      const store = new FoxholeStore(config.dbPath);
      try {
        memories = store.listMemories({ namespace: ns, status, limit });
      } finally {
        store.close();
      }
    }
    printMemoriesTable(memories);
    return;
  }

  const memId = parsed.positional[2];
  if (!memId) {
    throw new FoxholeError('VALIDATION_ERROR', `Usage: ctx memory ${sub ?? '<action>'} <memory-id>`);
  }

  if (sub === 'pin' || sub === 'unpin') {
    const pinned = sub === 'pin';
    const viaDaemon = await callDaemonOrNull<{ memory: MemoryRecord }>(
      config,
      'POST',
      `/v1/memories/${encodeURIComponent(memId)}/pin`,
      { pinned, actor: 'cli' },
    );
    if (viaDaemon) {
      process.stdout.write(`${JSON.stringify(viaDaemon.memory, null, 2)}\n`);
      return;
    }
    const store = new FoxholeStore(config.dbPath);
    try {
      const updated = store.setMemoryPinned(memId, pinned, 'cli');
      process.stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
    } finally {
      store.close();
    }
    return;
  }

  if (sub === 'archive') {
    const viaDaemon = await callDaemonOrNull<{ memory: MemoryRecord }>(
      config,
      'POST',
      `/v1/memories/${encodeURIComponent(memId)}/feedback`,
      { action: 'archive', actor: 'cli' },
    );
    if (viaDaemon) {
      process.stdout.write(`${JSON.stringify(viaDaemon.memory, null, 2)}\n`);
      return;
    }
    const store = new FoxholeStore(config.dbPath);
    try {
      const updated = store.applyFeedback(
        { memory_id: memId, action: 'archive', actor: 'cli' },
        { trustedUserAction: true },
      );
      process.stdout.write(`${JSON.stringify(updated, null, 2)}\n`);
    } finally {
      store.close();
    }
    return;
  }

  if (sub === 'resolve') {
    const winnerId = getFlag(parsed, 'superseded-by');
    if (!winnerId) {
      throw new FoxholeError(
        'VALIDATION_ERROR',
        'Usage: ctx memory resolve <memory-id> --superseded-by <new-memory-id>',
      );
    }
    const viaDaemon = await callDaemonOrNull<unknown>(
      config,
      'POST',
      `/v1/memories/${encodeURIComponent(memId)}/resolve`,
      { winner_id: winnerId, actor: 'cli' },
    );
    if (viaDaemon) {
      process.stdout.write(`${JSON.stringify(viaDaemon, null, 2)}\n`);
      return;
    }
    const store = new FoxholeStore(config.dbPath);
    try {
      const resolved = store.resolveConflict(memId, winnerId, 'cli');
      process.stdout.write(`${JSON.stringify(resolved, null, 2)}\n`);
    } finally {
      store.close();
    }
    return;
  }

  throw new FoxholeError('VALIDATION_ERROR', `Unknown memory subcommand: ${sub ?? '(missing)'}`);
}

export async function handleCaptureCommand(
  sub: string | undefined,
  parsed: ParsedArgs,
  config: FoxholeConfig,
): Promise<void> {
  if (sub === 'import') {
    const fileArg = parsed.positional[2];
    const sourceRaw = getFlag(parsed, 'source') ?? 'import';
    const ns = NamespaceSchema.parse(getFlag(parsed, 'namespace') ?? 'global');
    if (!fileArg) {
      throw new FoxholeError(
        'VALIDATION_ERROR',
        'Usage: ctx capture import <file> --source <chatgpt|claude|gemini|opencode|agy>',
      );
    }
    const safeFile = validateSafeFilePath(fileArg);
    const raw = fs.readFileSync(safeFile, 'utf8');
    const sourceApp = SourceAppSchema.parse(sourceRaw);

    let payload: {
      namespace: string;
      source_app: SourceApp;
      source_session_id?: string;
      title?: string;
      capture_method: 'import';
      messages: Array<{
        sequence: number;
        role: 'user' | 'assistant' | 'system' | 'tool' | 'unknown';
        content: string;
      }>;
      extract_memories: boolean;
    };

    try {
      const json = JSON.parse(raw) as {
        title?: string;
        source_session_id?: string;
        messages?: Array<{ sequence?: number; role?: string; content: string }>;
      };
      if (Array.isArray(json.messages) && json.messages.length > 0) {
        payload = {
          namespace: ns,
          source_app: sourceApp,
          source_session_id: json.source_session_id,
          title: json.title ?? path.basename(safeFile),
          capture_method: 'import',
          messages: json.messages.map((m, idx) => ({
            sequence: m.sequence ?? idx,
            role: normalizeRole(m.role),
            content: m.content,
          })),
          extract_memories: true,
        };
      } else {
        throw new Error('fallback-text');
      }
    } catch {
      payload = {
        namespace: ns,
        source_app: sourceApp,
        title: path.basename(safeFile),
        capture_method: 'import',
        messages: [{ sequence: 0, role: 'unknown', content: raw.trim() }],
        extract_memories: true,
      };
    }

    const viaDaemon = await callDaemonOrNull<unknown>(config, 'POST', '/v1/sessions/import', payload);
    if (viaDaemon) {
      process.stdout.write(`${JSON.stringify(viaDaemon, null, 2)}\n`);
      return;
    }
    const store = new FoxholeStore(config.dbPath);
    try {
      const result = store.importSession(SessionImportSchema.parse(payload), 'cli');
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } finally {
      store.close();
    }
    return;
  }

  if (sub === 'export') {
    const sessionId = parsed.positional[2];
    const format = getFlag(parsed, 'format') ?? 'markdown';
    if (!sessionId) {
      throw new FoxholeError('VALIDATION_ERROR', 'Usage: ctx capture export <session-id> --format <json|markdown>');
    }
    const viaDaemon = await callDaemonOrNull<{
      session: { id: string; title: string | null; source_app: string; namespace: string; captured_at: number };
      messages: Array<{ sequence: number; role: string; content: string }>;
    }>(config, 'GET', `/v1/sessions/${encodeURIComponent(sessionId)}`);

    let data = viaDaemon;
    if (!data) {
      const store = new FoxholeStore(config.dbPath);
      try {
        data = store.getSessionWithMessages(sessionId);
      } finally {
        store.close();
      }
    }

    if (format === 'json') {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
      return;
    }
    const lines = [
      `# Session ${data.session.id}`,
      `- Namespace: ${data.session.namespace}`,
      `- Source: ${data.session.source_app}`,
      `- Title: ${toSingleLine(data.session.title ?? '(untitled)')}`,
      `- Captured: ${new Date(data.session.captured_at).toISOString()}`,
      '',
      ...data.messages.map(
        (m) =>
          `### [${m.sequence}] ${m.role}\n\n${m.content.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')}\n`,
      ),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
    return;
  }

  throw new FoxholeError('VALIDATION_ERROR', `Unknown capture subcommand: ${sub ?? '(missing)'}`);
}

export async function handleDirectWriteAndIngest(
  command: string,
  parsed: ParsedArgs,
  config: FoxholeConfig,
): Promise<void> {
  if (command === 'write') {
    const ns = NamespaceSchema.parse(parsed.positional[1]);
    const kind = MemoryKindSchema.parse(parsed.positional[2]);
    const content = parsed.positional[3];
    if (!content) {
      throw new FoxholeError(
        'VALIDATION_ERROR',
        'Usage: ctx write <namespace> <kind> "<content>" [--tags a,b] [--source cli] [--pin]',
      );
    }
    const tagsRaw = getFlag(parsed, 'tags');
    const tags = tagsRaw
      ? tagsRaw
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : [];
    const source = getFlag(parsed, 'source') ?? 'cli';
    const pin = hasBoolFlag(parsed, 'pin');

    const store = new FoxholeStore(config.dbPath);
    try {
      const res = store.writeMemory(
        MemoryWriteSchema.parse({
          namespace: ns,
          kind,
          content,
          tags,
          source,
          confidence: pin ? 1.0 : 0.9,
          provenance: { source_app: 'cli', source_ref: `cli:${source}` },
        }),
        { trustedUserAction: true, pin, machineGenerated: false },
      );
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } finally {
      store.close();
    }
    return;
  }

  if (command === 'ingest') {
    const ns = NamespaceSchema.parse(parsed.positional[1] ?? 'global');
    const source = getFlag(parsed, 'source') ?? 'gemini-web';
    const kind = MemoryKindSchema.parse(getFlag(parsed, 'kind') ?? 'handoff');
    const stdinText = (await readStdinText()).trim();
    if (!stdinText) {
      throw new FoxholeError('VALIDATION_ERROR', 'ctx ingest expects content on stdin.');
    }

    const sourceApp = inferSourceFromString(source);
    const viaDaemon = await callDaemonOrNull<{ session_id: string }>(config, 'POST', '/v1/sessions/import', {
      namespace: ns,
      source_app: sourceApp,
      title: `Ingested via CLI (${source})`,
      capture_method: 'import',
      messages: [{ sequence: 0, role: 'assistant', content: stdinText }],
      extract_memories: true,
    });

    if (viaDaemon) {
      const memRes = await callDaemonOrNull<unknown>(config, 'POST', '/v1/memories', {
        namespace: ns,
        kind,
        content: truncateText(stdinText, 2000),
        tags: ['ingested', source],
        source,
        source_app: sourceApp,
        provenance: { session_id: viaDaemon.session_id, source_app: sourceApp, source_ref: `ingest:${source}` },
      });
      process.stdout.write(`${JSON.stringify({ session: viaDaemon, memory: memRes }, null, 2)}\n`);
      return;
    }

    const store = new FoxholeStore(config.dbPath);
    try {
      const sesRes = store.importSession(
        SessionImportSchema.parse({
          namespace: ns,
          source_app: sourceApp,
          title: `Ingested via CLI (${source})`,
          capture_method: 'import',
          messages: [{ sequence: 0, role: 'assistant', content: stdinText }],
          extract_memories: true,
        }),
        'cli',
      );
      const memRes = store.writeMemory(
        {
          namespace: ns,
          kind,
          content: truncateText(stdinText, 2000),
          tags: ['ingested', source],
          source,
          source_app: sourceApp,
          confidence: 0.85,
          provenance: { session_id: sesRes.session_id, source_app: sourceApp, source_ref: `ingest:${source}` },
        },
        { trustedUserAction: true, pin: false, machineGenerated: false },
      );
      process.stdout.write(`${JSON.stringify({ session: sesRes, memory: memRes }, null, 2)}\n`);
    } finally {
      store.close();
    }
    return;
  }

  if (command === 'handoff') {
    const ns = NamespaceSchema.parse(parsed.positional[1] ?? 'global');
    const summaryFlag = getFlag(parsed, 'summary');
    const stdinSummary = summaryFlag ? '' : (await readStdinText()).trim();
    const summary = summaryFlag ?? stdinSummary;
    if (!summary) {
      throw new FoxholeError('VALIDATION_ERROR', 'Usage: ctx handoff <namespace> --summary "..." [--next "..."]');
    }
    const nextSteps = getAllFlags(parsed, 'next');
    const openFiles = getAllFlags(parsed, 'open-file');
    const blockers = getAllFlags(parsed, 'blocker');
    const source = getFlag(parsed, 'source') ?? 'cli';

    const backend = new FoxholeBackendClient(config);
    try {
      const res = await backend.createHandoff(
        HandoffInputSchema.parse({
          namespace: ns,
          summary,
          next_steps: nextSteps.length > 0 ? nextSteps : ['Review handoff context'],
          open_files: openFiles,
          blockers,
          source,
        }),
      );
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    } finally {
      backend.close();
    }
    return;
  }

  if (command === 'list') {
    const nsArg = parsed.positional[1];
    const limit = Number.parseInt(getFlag(parsed, 'limit') ?? '20', 10);
    const store = new FoxholeStore(config.dbPath);
    try {
      const memories = store.listMemories({
        namespace: nsArg ? NamespaceSchema.parse(nsArg) : undefined,
        limit,
      });
      printMemoriesTable(memories);
    } finally {
      store.close();
    }
    return;
  }

  if (command === 'brief' || command === 'pack') {
    const ns = NamespaceSchema.parse(parsed.positional[1] ?? 'global');
    const query = getFlag(parsed, 'query');
    const maxChars = Number.parseInt(getFlag(parsed, 'max-chars') ?? (command === 'brief' ? '6000' : '8000'), 10);
    const backend = new FoxholeBackendClient(config);
    try {
      const pack =
        command === 'brief' ? await backend.getBrief(ns, maxChars) : await backend.getContextPack(ns, query, maxChars);

      if (command === 'pack' && !hasBoolFlag(parsed, 'raw')) {
        process.stdout.write(`<context_snapshot namespace="${ns}">\n${pack.markdown}\n</context_snapshot>\n`);
      } else {
        process.stdout.write(`${pack.markdown}\n`);
      }
    } finally {
      backend.close();
    }
    return;
  }

  if (command === 'search') {
    const query = parsed.positional[1];
    if (!query) {
      throw new FoxholeError(
        'VALIDATION_ERROR',
        'Usage: ctx search "<query>" [--namespace <ns>] [--kind <kind>] [--limit 5]',
      );
    }
    const ns = getFlag(parsed, 'namespace');
    const kind = getFlag(parsed, 'kind');
    const limit = Number.parseInt(getFlag(parsed, 'limit') ?? '5', 10);

    const backend = new FoxholeBackendClient(config);
    try {
      const result = await backend.search({
        query,
        namespace: ns ? NamespaceSchema.parse(ns) : undefined,
        kind: kind ? MemoryKindSchema.parse(kind) : undefined,
        limit: Math.min(Math.max(limit, 1), 8),
      });
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } finally {
      backend.close();
    }
    return;
  }

  if (command === 'doctor') {
    await runDoctor(config);
    return;
  }

  if (command === 'backup') {
    const dest = parsed.positional[1];
    const store = new FoxholeStore(config.dbPath);
    try {
      const outPath = await store.backup(dest);
      process.stdout.write(`Backup created: ${outPath}\n`);
    } finally {
      store.close();
    }
    return;
  }

  if (command === 'restore') {
    const src = parsed.positional[1];
    if (!src) {
      throw new FoxholeError('VALIDATION_ERROR', 'Usage: ctx restore <backup-path>');
    }
    const store = new FoxholeStore(config.dbPath);
    try {
      await store.restore(src);
      process.stdout.write(`Database restored cleanly from ${src}\n`);
    } finally {
      store.close();
    }
    return;
  }

  throw new FoxholeError('VALIDATION_ERROR', `Unknown command: ${command}`);
}

async function runDoctor(config: FoxholeConfig): Promise<void> {
  const store = new FoxholeStore(config.dbPath);
  let integrity;
  try {
    integrity = store.getIntegrityReport();
  } finally {
    store.close();
  }

  const daemonReachable = await checkDaemonHealth(config);
  let pairedClientsCount = 0;
  try {
    if (fs.existsSync(config.clientsFilePath)) {
      const parsed = JSON.parse(fs.readFileSync(config.clientsFilePath, 'utf8'));
      if (Array.isArray(parsed)) pairedClientsCount = parsed.length;
    }
  } catch {
    pairedClientsCount = 0;
  }

  const home = os.homedir();
  const agyPluginDir = path.join(home, '.gemini', 'config', 'plugins', 'foxhole-ctx');
  const opencodeConfigPath = path.join(home, '.config', 'opencode', 'opencode.json');
  let opencodeConfigured = false;
  try {
    if (fs.existsSync(opencodeConfigPath)) {
      const text = fs.readFileSync(opencodeConfigPath, 'utf8');
      opencodeConfigured = text.includes('foxhole-ctx');
    }
  } catch {
    opencodeConfigured = false;
  }

  const report = {
    ok: integrity.ok,
    database: {
      exists: fs.existsSync(config.dbPath),
      journal_mode: integrity.journal_mode,
      foreign_keys: integrity.foreign_keys === 1,
      schema_version: integrity.schema_version,
      integrity_check: integrity.integrity_check,
      fts_synced: integrity.fts_synced,
      fts_errors: integrity.fts_errors,
      counts: integrity.counts,
    },
    daemon: {
      url: `http://${config.host}:${config.port}`,
      reachable: daemonReachable,
      local_token_present: readLocalToken(config) !== null,
      paired_extensions: pairedClientsCount,
    },
    integrations: {
      agy_plugin_installed: fs.existsSync(path.join(agyPluginDir, 'plugin.json')),
      opencode_configured: opencodeConfigured,
    },
  };

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!integrity.ok) {
    process.exitCode = 1;
  }
}

function printMemoriesTable(memories: MemoryRecord[]): void {
  if (memories.length === 0) {
    process.stdout.write('No memories found.\n');
    return;
  }
  const header = `${'ID'.padEnd(16)} ${'NAMESPACE'.padEnd(16)} ${'KIND'.padEnd(13)} ${'STATUS'.padEnd(10)} ${'PIN'.padEnd(4)} ${'SOURCE'.padEnd(14)} CONTENT`;
  process.stdout.write(`${header}\n`);
  for (const m of memories) {
    const line = [
      m.id.padEnd(16),
      truncateText(m.namespace, 15).padEnd(16),
      m.kind.padEnd(13),
      m.status.padEnd(10),
      (m.pinned ? 'yes' : 'no').padEnd(4),
      truncateText(toSingleLine(m.created_by), 13).padEnd(14),
      truncateText(toSingleLine(m.content), 80),
    ].join(' ');
    process.stdout.write(`${line}\n`);
  }
}

function normalizeRole(role?: string): 'user' | 'assistant' | 'system' | 'tool' | 'unknown' {
  const r = (role ?? '').toLowerCase();
  if (r === 'user' || r === 'human') return 'user';
  if (r === 'assistant' || r === 'model' || r === 'ai') return 'assistant';
  if (r === 'system') return 'system';
  if (r === 'tool') return 'tool';
  return 'unknown';
}

function inferSourceFromString(source: string): SourceApp {
  const s = source.toLowerCase();
  if (s.includes('chatgpt') || s.includes('openai')) return 'chatgpt';
  if (s.includes('claude')) return 'claude';
  if (s.includes('gemini')) return 'gemini';
  if (s.includes('opencode')) return 'opencode';
  if (s.includes('agy')) return 'agy';
  if (s.includes('cli')) return 'cli';
  return 'import';
}
