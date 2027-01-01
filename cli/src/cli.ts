#!/usr/bin/env node
import { FoxholeError, resolveFoxholeConfig, VERSION } from '@foxhole-ctx/core';
import { runMcpStdioServer } from '@foxhole-ctx/mcp';
import { ZodError } from 'zod';
import {
  handleCaptureCommand,
  handleDaemonCommand,
  handleDirectWriteAndIngest,
  handleMemoryCommand,
  handleProjectCommand,
  parseCliArgs,
} from './commands.js';

function printHelp(): void {
  process.stdout.write(`ctx ${VERSION}

Usage:
  ctx serve                                          Start MCP stdio server
  ctx daemon <start|status|stop|pair-code>           Manage loopback daemon
  ctx pair                                           Print a one-time extension pairing code
  ctx dashboard                                      Print a one-time dashboard sign-in link
  ctx project <list|create> ...                      Manage project namespaces
  ctx brief <namespace> [--max-chars 6000]           Print compact brief
  ctx pack <namespace> [--query "..."] [--max-chars] Print portable <context_snapshot>
  ctx search "<query>" [--namespace ns] [--limit 5]  Full-text search
  ctx write <ns> <kind> "<content>" [--pin]          Write curated memory (CLI may --pin)
  ctx ingest <ns> [--source s] [--kind handoff]      Ingest stdin text into DB
  ctx list [namespace] [--limit 20]                  List recent memories
  ctx capture import <file> --source <app>           Import session JSON/transcript
  ctx capture export <session-id> --format <fmt>     Export session record
  ctx memory <list|pin|unpin|archive|resolve> ...    Manage memory lifecycle
  ctx handoff <namespace> --summary "..."            Create structured handoff
  ctx doctor                                         Verify DB, FTS5, daemon, integrations
  ctx backup [dest-path]                             Online SQLite backup
  ctx restore <backup-path>                          Validate and restore backup
`);
}

async function main(): Promise<void> {
  process.umask(0o077);
  const parsed = parseCliArgs(process.argv.slice(2));
  const cmd = parsed.positional[0];

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'version' || cmd === '--version') {
    process.stdout.write(`${VERSION}\n`);
    return;
  }

  if (cmd === 'serve') {
    await runMcpStdioServer();
    return;
  }

  const config = resolveFoxholeConfig();

  if (cmd === 'daemon') {
    await handleDaemonCommand(parsed.positional[1], config);
    return;
  }
  if (cmd === 'pair' || cmd === 'pair-code') {
    await handleDaemonCommand('pair-code', config);
    return;
  }
  if (cmd === 'dashboard') {
    await handleDaemonCommand('dashboard', config);
    return;
  }
  if (cmd === 'project') {
    await handleProjectCommand(parsed.positional[1], parsed, config);
    return;
  }
  if (cmd === 'memory') {
    await handleMemoryCommand(parsed.positional[1], parsed, config);
    return;
  }
  if (cmd === 'capture') {
    await handleCaptureCommand(parsed.positional[1], parsed, config);
    return;
  }

  await handleDirectWriteAndIngest(cmd, parsed, config);
}

main().catch((err: unknown) => {
  if (err instanceof FoxholeError) {
    process.stderr.write(`Error [${err.code}]: ${err.message}\n`);
  } else if (err instanceof ZodError) {
    process.stderr.write(
      `Validation Error: ${err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}\n`,
    );
  } else {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
  }
  process.exit(1);
});
