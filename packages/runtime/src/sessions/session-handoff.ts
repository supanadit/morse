import type { SessionHandoffTier, SessionSegmentRecord } from '@morse/core';
import type { SessionMessage } from '@morse/protocol';

export const HANDOFF_REQUEST_MARKER = '<!-- morse:handoff-request -->';
export const HANDOFF_CONTEXT_START = '<!-- morse:handoff-context:start -->';
export const HANDOFF_CONTEXT_END = '<!-- morse:handoff-context:end -->';

const DEFAULT_DIGEST_MAX_CHARS = 6_000;
const HIGH_COST_TOKEN_THRESHOLD = 4_000;

export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

export function isHighCostHandoff(tokens: number): boolean {
  return tokens >= HIGH_COST_TOKEN_THRESHOLD;
}

export function handoffTierLabel(tier: SessionHandoffTier): string {
  switch (tier) {
    case 'existing-compaction':
      return 'Tier 1 · Reused recent compaction';
    case 'handoff-prompt':
      return 'Tier 2 · Compacted by current engine';
    case 'compaction-plus-digest':
      return 'Tier 3 · Last compaction + recent digest';
    case 'transcript-digest':
      return 'Tier 4 · Offline compact digest';
    case 'full-transcript':
      return 'Full transcript';
    case 'none':
      return 'Fresh start (no context)';
  }
}

export function buildHandoffRequestPrompt(
  fromEngine: string,
  toEngine: string,
  instructions?: string,
): string {
  const extra = instructions?.trim()
    ? `\nAdditional user instructions for the handoff: ${instructions.trim()}\n`
    : '';
  return [
    HANDOFF_REQUEST_MARKER,
    `Prepare a concise, high-signal handoff summary so another coding agent (${toEngine}) can seamlessly continue this conversation from ${fromEngine} without bloating its context window.`,
    'Do NOT call any tools, read files, or run commands — summarize strictly from the conversation so far.',
    'Keep the response compact (roughly 250–600 words) using these exact Markdown headings:',
    '## Goal',
    '## Decisions & Findings',
    '## Files Touched',
    '## Current State',
    '## Next Steps & Constraints',
    extra.trim(),
  ]
    .filter(Boolean)
    .join('\n\n');
}

export function wrapPromptWithHandoff(
  enginePromptText: string,
  summary: string,
  fromEngine: string,
): string {
  const cleanSummary = summary.trim();
  if (!cleanSummary) {
    return enginePromptText;
  }
  return [
    HANDOFF_CONTEXT_START,
    `The following handoff context summarizes the earlier part of this conversation (previously handled by ${fromEngine}). Continue seamlessly from this context without repeating the summary unless the user asks:`,
    '',
    cleanSummary,
    HANDOFF_CONTEXT_END,
    '',
    enginePromptText,
  ].join('\n');
}

export function stripHandoffContextBlock(text: string): string {
  if (!text.includes(HANDOFF_CONTEXT_START)) {
    return text;
  }
  const startIdx = text.indexOf(HANDOFF_CONTEXT_START);
  const endIdx = text.indexOf(HANDOFF_CONTEXT_END, startIdx);
  if (endIdx === -1) {
    return text;
  }
  const before = text.slice(0, startIdx).trim();
  const after = text
    .slice(endIdx + HANDOFF_CONTEXT_END.length)
    .replace(/^\s+/, '');
  if (before && after) {
    return `${before}\n\n${after}`;
  }
  return after || before;
}

export function isInternalHandoffRequestMessage(msg: SessionMessage): boolean {
  return (
    msg.role === 'user' && msg.text.trimStart().startsWith(HANDOFF_REQUEST_MARKER)
  );
}

/**
 * Strips internal Morse handoff-generation turns from a segment's disk history
 * and unwraps any lazily injected handoff context block on the first user turn.
 */
export function cleanSegmentDiskMessages(
  messages: readonly SessionMessage[],
): SessionMessage[] {
  const cleaned: SessionMessage[] = [];
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i]!;
    if (isInternalHandoffRequestMessage(msg)) {
      // Skip the synthetic handoff prompt AND its immediate assistant reply.
      const next = messages[i + 1];
      if (next?.role === 'assistant') {
        i += 1;
      }
      continue;
    }
    if (msg.role === 'user' && msg.text.includes(HANDOFF_CONTEXT_START)) {
      cleaned.push({
        ...msg,
        text: stripHandoffContextBlock(msg.text),
      });
    } else {
      cleaned.push(msg);
    }
  }
  return cleaned;
}

export function namespaceSegmentMessageId(
  rawId: string,
  segmentIndex: number,
): string {
  if (segmentIndex <= 0) {
    return rawId;
  }
  const prefix = `seg${segmentIndex}:`;
  return rawId.startsWith(prefix) ? rawId : `${prefix}${rawId}`;
}

export function decorateSegmentMessages(
  messages: readonly SessionMessage[],
  segmentIndex: number,
  engineId: string,
): SessionMessage[] {
  const cleaned = cleanSegmentDiskMessages(messages);
  return cleaned.map((msg) => ({
    ...msg,
    id: namespaceSegmentMessageId(msg.id, segmentIndex),
    engineId: msg.engineId ?? engineId,
    segmentIndex,
  }));
}

export function createHandoffDividerMessage(
  fromSegmentIndex: number,
  fromSegment: SessionSegmentRecord,
  toSegment: SessionSegmentRecord,
): SessionMessage {
  const handoff = fromSegment.handoff;
  const createdAtMs =
    handoff?.createdAt ?? fromSegment.endedAt ?? toSegment.startedAt;
  return {
    id: `handoff:${fromSegmentIndex}:${toSegment.sessionId}`,
    role: 'handoff',
    text: handoff?.summary ?? '',
    engineId: toSegment.engine,
    segmentIndex: fromSegmentIndex,
    handoff: {
      fromEngineId: fromSegment.engine,
      toEngineId: toSegment.engine,
      ...(fromSegment.modelId ? { fromModelId: fromSegment.modelId } : {}),
      ...(toSegment.modelId ? { toModelId: toSegment.modelId } : {}),
      tier: handoff?.tier ?? 'none',
      ...(handoff?.fallbackReason
        ? { fallbackReason: handoff.fallbackReason }
        : {}),
      estimatedTokens: handoff?.estimatedTokens ?? 0,
    },
    createdAt: new Date(createdAtMs).toISOString(),
  };
}

export interface CompactionScanResult {
  latest?: SessionMessage;
  isAtTip: boolean;
  afterLatest: SessionMessage[];
}

export function scanCompactions(
  messages: readonly SessionMessage[],
): CompactionScanResult {
  let latestIdx = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role === 'compaction' && msg.text.trim().length > 0) {
      latestIdx = i;
      break;
    }
  }
  if (latestIdx === -1) {
    return { latest: undefined, isAtTip: false, afterLatest: [...messages] };
  }
  const afterLatest = messages
    .slice(latestIdx + 1)
    .filter((m) => m.role === 'user' || m.role === 'assistant');
  return {
    latest: messages[latestIdx],
    isAtTip: afterLatest.length === 0,
    afterLatest,
  };
}

export function buildCompactDigest(
  messages: readonly SessionMessage[],
  options: {
    title?: string;
    cwd?: string;
    maxChars?: number;
    instructions?: string;
  } = {},
): string {
  const maxChars = options.maxChars ?? DEFAULT_DIGEST_MAX_CHARS;
  const relevant = messages.filter(
    (m) =>
      (m.role === 'user' || m.role === 'assistant' || m.role === 'handoff') &&
      !isInternalHandoffRequestMessage(m),
  );
  if (relevant.length === 0) {
    return '';
  }

  const headerLines: string[] = ['## Session Context Digest'];
  if (options.title?.trim()) {
    headerLines.push(`- **Task:** ${options.title.trim()}`);
  }
  if (options.cwd?.trim()) {
    headerLines.push(`- **Workspace:** \`${options.cwd.trim()}\``);
  }
  if (options.instructions?.trim()) {
    headerLines.push(`- **Handoff Focus:** ${options.instructions.trim()}`);
  }

  const touchedHints = collectToolHints(relevant);
  if (touchedHints.length > 0) {
    headerLines.push(
      `- **Recent Tool Activity:** ${touchedHints.slice(0, 12).join(', ')}`,
    );
  }

  const header = `${headerLines.join('\n')}\n\n## Recent Exchanges\n`;
  const budget = Math.max(800, maxChars - header.length);

  // Prioritize the most recent turns while keeping the very first user goal if possible.
  const entries: string[] = [];
  let used = 0;

  const firstUser = relevant.find((m) => m.role === 'user');
  const firstUserIdx = firstUser ? relevant.indexOf(firstUser) : -1;

  for (let i = relevant.length - 1; i >= 0; i -= 1) {
    const msg = relevant[i]!;
    if (msg.role === 'handoff' && !msg.text.trim()) continue;
    const formatted = formatCompactTurn(msg, i === relevant.length - 1 ? 900 : 480);
    if (!formatted) continue;
    if (used + formatted.length > budget && entries.length > 0) {
      break;
    }
    entries.unshift(formatted);
    used += formatted.length;
  }

  if (
    firstUser &&
    firstUserIdx !== -1 &&
    !entries.some((e) => e.includes(truncateLine(firstUser.text, 60)))
  ) {
    const goalSnippet = `- **Initial Request:** ${condenseText(firstUser.text, 300)}\n`;
    if (header.length + goalSnippet.length + used <= maxChars + 400) {
      return `${header}${goalSnippet}\n${entries.join('\n\n')}`.trim();
    }
  }

  return `${header}${entries.join('\n\n')}`.trim();
}

export function buildCompactionPlusDigest(
  compactionText: string,
  tailMessages: readonly SessionMessage[],
  options: {
    title?: string;
    cwd?: string;
    maxChars?: number;
    instructions?: string;
  } = {},
): string {
  const maxChars = options.maxChars ?? DEFAULT_DIGEST_MAX_CHARS;
  const trimmedCompaction = compactionText.trim();
  const tailDigest = buildCompactDigest(tailMessages, {
    ...options,
    maxChars: Math.max(1_600, Math.floor(maxChars * 0.45)),
  });
  if (!tailDigest) {
    return trimmedCompaction.slice(0, maxChars);
  }
  const compactionBudget = Math.max(1_500, maxChars - tailDigest.length - 64);
  const clippedCompaction =
    trimmedCompaction.length > compactionBudget
      ? `${trimmedCompaction.slice(0, compactionBudget).trimEnd()}\n…(truncated)`
      : trimmedCompaction;
  return [
    '## Earlier Compacted Context',
    clippedCompaction,
    '',
    '## Turns Since Last Compaction',
    tailDigest.replace(/^## Session Context Digest\n+/, ''),
  ].join('\n');
}

export function buildFullTranscriptHandoff(
  messages: readonly SessionMessage[],
  options: {
    title?: string;
    cwd?: string;
    instructions?: string;
  } = {},
): string {
  const relevant = messages.filter(
    (m) =>
      (m.role === 'user' ||
        m.role === 'assistant' ||
        m.role === 'compaction') &&
      !isInternalHandoffRequestMessage(m),
  );
  if (relevant.length === 0) {
    return '';
  }

  const lines: string[] = ['## Full Conversation Transcript'];
  if (options.title?.trim()) {
    lines.push(`- **Task:** ${options.title.trim()}`);
  }
  if (options.cwd?.trim()) {
    lines.push(`- **Workspace:** \`${options.cwd.trim()}\``);
  }
  if (options.instructions?.trim()) {
    lines.push(`- **Handoff Focus:** ${options.instructions.trim()}`);
  }
  lines.push('');

  for (const msg of relevant) {
    if (msg.role === 'compaction') {
      if (msg.text.trim()) {
        lines.push(`### [Compacted Summary]\n${msg.text.trim()}\n`);
      }
      continue;
    }
    const roleLabel =
      msg.role === 'user'
        ? 'User'
        : `Assistant${msg.engineId ? ` (${msg.engineId})` : ''}`;
    const body = msg.text.trim();
    const toolTitles = (msg.steps ?? [])
      .filter((s) => s.kind === 'tool' && s.title.trim())
      .map((s) => s.title.trim());
    const toolNote =
      toolTitles.length > 0
        ? `\n_[Tools used: ${toolTitles.slice(0, 10).join(', ')}${toolTitles.length > 10 ? ` +${toolTitles.length - 10} more` : ''}]_`
        : '';
    if (!body && !toolNote) continue;
    lines.push(`### ${roleLabel}\n${body}${toolNote}\n`);
  }

  return lines.join('\n').trim();
}

function formatCompactTurn(msg: SessionMessage, maxLen: number): string {
  if (msg.role === 'handoff') {
    const condensed = condenseText(msg.text, maxLen);
    return condensed ? `**[Previous Handoff]:** ${condensed}` : '';
  }
  const label =
    msg.role === 'user'
      ? '**User:**'
      : `**Assistant${msg.engineId ? ` (${msg.engineId})` : ''}:**`;
  const condensed = condenseText(msg.text, maxLen);
  const tools = (msg.steps ?? [])
    .filter((s) => s.kind === 'tool' && s.title.trim())
    .map((s) => s.title.trim());
  const toolSuffix =
    tools.length > 0 ? ` _[tools: ${tools.slice(0, 4).join(', ')}]_` : '';
  if (!condensed && !toolSuffix) return '';
  return `${label} ${condensed}${toolSuffix}`.trim();
}

function condenseText(text: string, maxLen: number): string {
  // Collapse huge fenced code blocks in compact digests to save tokens.
  const withoutHugeCode = text.replace(
    /```[\s\S]*?```/g,
    (block) => (block.length > 260 ? '[code block omitted]' : block),
  );
  const normalized = withoutHugeCode.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1).trimEnd()}…`;
}

function truncateLine(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  return normalized.length <= maxLen ? normalized : normalized.slice(0, maxLen);
}

function collectToolHints(messages: readonly SessionMessage[]): string[] {
  const seen = new Set<string>();
  const hints: string[] = [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const steps = messages[i]?.steps;
    if (!steps) continue;
    for (const step of steps) {
      if (step.kind !== 'tool') continue;
      const title = step.title.trim();
      if (!title || seen.has(title)) continue;
      seen.add(title);
      hints.push(title);
      if (hints.length >= 16) return hints;
    }
  }
  return hints;
}
