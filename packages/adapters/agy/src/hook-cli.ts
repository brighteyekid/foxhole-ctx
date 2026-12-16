import { redactSecrets, truncateText } from '@foxhole-ctx/core';
import { FoxholeAgyAdapter } from './adapter.js';

interface AgyHookCommonInput {
  conversationId?: string;
  workspacePaths?: string[];
  modelName?: string;
  lastUserInput?: string;
  hookEventName?: string;
  cwd?: string;
  stepIdx?: number;
  error?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  executionNum?: number;
  terminationReason?: string;
  continuationActive?: boolean;
}

/** Processes one AGY camelCase protojson hook stdin payload and returns the AGY stdout JSON object. */
export async function processAgyHookPayload(
  input: AgyHookCommonInput,
  adapter = new FoxholeAgyAdapter(),
): Promise<Record<string, unknown>> {
  const conversationId = input.conversationId || 'agy-unknown-session';
  const workspacePath = input.workspacePaths?.[0] || input.cwd || process.cwd();
  const agentId = `agy:${input.modelName || 'agent'}`;
  const eventName = input.hookEventName || '';

  if (eventName === 'SessionStart') {
    const markdown = await adapter.onSessionStart({
      conversationId,
      agentId,
      workspacePath,
      query: input.lastUserInput,
    });
    if (!markdown) {
      return {};
    }
    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: `Foxhole Shared Context loaded automatically for this session:\n\n${markdown}`,
          },
        },
      ],
    };
  }

  if (eventName === 'PostToolUse') {
    const toolName = input.toolCall?.name ?? 'unknown_tool';
    const args = input.toolCall?.args ?? {};
    const stepIdx = input.stepIdx ?? 0;

    if (input.error) {
      await adapter.onEvent({
        conversationId,
        agentId,
        workspacePath,
        eventType: 'error',
        summary: truncateText(`AGY tool ${toolName} failed: ${redactSecrets(input.error).redacted}`, 400),
        payload: { tool: toolName, stepIdx },
        idempotencyKey: `agy:${conversationId}:post:${stepIdx}:err`,
      });
      return {};
    }

    const filePath = extractAgyFilePath(args);
    if (filePath && /write_file|edit_file|multi_replace|replace_file/i.test(toolName)) {
      await adapter.onEvent({
        conversationId,
        agentId,
        workspacePath,
        eventType: 'file_changed',
        summary: `Updated ${filePath} via ${toolName}`,
        payload: { tool: toolName, file: filePath, stepIdx },
        idempotencyKey: `agy:${conversationId}:post:${stepIdx}:file`,
      });
      return {};
    }

    if (toolName === 'run_command') {
      const cmd = typeof args.CommandLine === 'string' ? redactSecrets(args.CommandLine).redacted : 'command';
      await adapter.onEvent({
        conversationId,
        agentId,
        workspacePath,
        eventType: 'command_result',
        summary: truncateText(`Ran command: ${cmd}`, 320),
        payload: { tool: toolName, stepIdx },
        idempotencyKey: `agy:${conversationId}:post:${stepIdx}:cmd`,
      });
    }
    return {};
  }

  if (eventName === 'Stop') {
    if (!input.continuationActive) {
      await adapter.onSessionEnd({
        conversationId,
        agentId,
        workspacePath,
      });
    }
    return {};
  }

  return {};
}

function extractAgyFilePath(args: Record<string, unknown>): string | undefined {
  for (const key of ['Path', 'TargetFile', 'path', 'file_path']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) {
      return val.trim();
    }
  }
  return undefined;
}

async function runCli(): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    process.stdout.write('{}\n');
    return;
  }

  let parsed: AgyHookCommonInput = {};
  try {
    parsed = JSON.parse(raw) as AgyHookCommonInput;
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  const out = await processAgyHookPayload(parsed);
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

if (process.argv[1] && process.argv[1].endsWith('hook-cli.js')) {
  runCli().catch((err) => {
    process.stderr.write(`foxhole-ctx agy hook error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.stdout.write('{}\n');
    process.exit(0);
  });
}
