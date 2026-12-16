import { computeNormalizedKey } from './hash.js';
import { redactSecrets } from './security.js';
import type { AgentEventType, MemoryKind } from './types.js';

export interface CandidateMemory {
  kind: MemoryKind;
  content: string;
  tags: string[];
  confidence: number;
  normalizedKey: string | null;
  sourceRef: string;
  messageId?: string;
}

interface RulePattern {
  kind: MemoryKind;
  regex: RegExp;
  confidence: number;
  tag: string;
}

const LINE_RULES: RulePattern[] = [
  {
    kind: 'decision',
    regex: /^(?:decision|decided|architecture decision)\s*:\s*(.+)$/i,
    confidence: 0.78,
    tag: 'decision',
  },
  {
    kind: 'decision',
    regex: /\b(?:we decided to|decision is to|let's standardize on|agreed to use)\s+([^.!?\n]{8,240})/i,
    confidence: 0.7,
    tag: 'decision',
  },
  {
    kind: 'constraint',
    regex: /^(?:constraint|rule|requirement|must not|never)\s*:\s*(.+)$/i,
    confidence: 0.76,
    tag: 'constraint',
  },
  {
    kind: 'constraint',
    regex: /\b(?:must not|cannot|never bind|do not use|strictly)\s+([^.!?\n]{8,220})/i,
    confidence: 0.62,
    tag: 'constraint',
  },
  {
    kind: 'task',
    regex: /^(?:todo|task|action item|next step)\s*:\s*(.+)$/i,
    confidence: 0.75,
    tag: 'task',
  },
  {
    kind: 'open_question',
    regex: /^(?:open question|question|unresolved)\s*:\s*(.+)$/i,
    confidence: 0.72,
    tag: 'open-question',
  },
];

/** Truncates text cleanly without exceeding maxChars. */
export function truncateText(input: string, maxChars: number): string {
  if (input.length <= maxChars) {
    return input;
  }
  if (maxChars <= 3) {
    return input.slice(0, maxChars);
  }
  return `${input.slice(0, maxChars - 3)}...`;
}

/**
 * Deterministic rule-based candidate memory extraction from conversation messages.
 * All extracted items are marked machine-generated and stay unpinned.
 */
export function extractCandidatesFromMessages(
  messages: Array<{ id?: string; sequence: number; role: string; content: string }>,
): CandidateMemory[] {
  const results: CandidateMemory[] = [];
  const seen = new Set<string>();

  for (const msg of messages) {
    const cleanText = redactSecrets(msg.content).redacted;
    const lines = cleanText.split(/\r?\n/).slice(0, 120);

    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (line.length < 10 || line.length > 500) {
        continue;
      }

      for (const rule of LINE_RULES) {
        const match = rule.regex.exec(line);
        if (!match) {
          continue;
        }
        const extracted = truncateText((match[1] ?? line).trim(), 480);
        if (extracted.length < 8) {
          continue;
        }
        const dedupKey = `${rule.kind}:${extracted.toLowerCase()}`;
        if (seen.has(dedupKey)) {
          continue;
        }
        seen.add(dedupKey);

        results.push({
          kind: rule.kind,
          content: extracted,
          tags: ['auto-extracted', rule.tag],
          confidence: rule.confidence,
          normalizedKey: computeNormalizedKey(extracted),
          sourceRef: `msg:${msg.sequence}:${msg.role}`,
          messageId: msg.id,
        });
        break;
      }
    }
  }

  return results.slice(0, 25);
}

/** Extracts deterministic curated memory candidates from structured agent lifecycle events. */
export function extractCandidateFromAgentEvent(
  eventType: AgentEventType,
  summary: string,
  agent: string,
): CandidateMemory | null {
  const cleanSummary = redactSecrets(summary).redacted.trim();
  if (cleanSummary.length < 6) {
    return null;
  }

  if (eventType === 'decision') {
    return {
      kind: 'decision',
      content: truncateText(cleanSummary, 1000),
      tags: ['agent-event', agent],
      confidence: 0.85,
      normalizedKey: computeNormalizedKey(cleanSummary),
      sourceRef: `event:${agent}:decision`,
    };
  }

  if (eventType === 'error') {
    return {
      kind: 'status',
      content: truncateText(`Error (${agent}): ${cleanSummary}`, 1000),
      tags: ['error', agent],
      confidence: 0.82,
      normalizedKey: null,
      sourceRef: `event:${agent}:error`,
    };
  }

  if (eventType === 'task_started' || eventType === 'task_updated') {
    return {
      kind: 'task',
      content: truncateText(cleanSummary, 1000),
      tags: ['agent-task', agent],
      confidence: 0.8,
      normalizedKey: computeNormalizedKey(cleanSummary),
      sourceRef: `event:${agent}:${eventType}`,
    };
  }

  return null;
}
