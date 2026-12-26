export interface ParsedPromptMention {
  /** Raw token as written in the prompt (e.g. `@src/index.ts:10-20`). */
  raw: string;
  /** Normalized workspace-relative POSIX path without leading `@` or trailing `/`. */
  path: string;
  /** True when the user wrote a trailing `/` (e.g. `@packages/core/`). */
  trailingSlash: boolean;
  /** Optional 1-based inclusive start line. */
  startLine?: number;
  /** Optional 1-based inclusive end line. */
  endLine?: number;
}

const MENTION_TOKEN_RE =
  /(^|[\s(\[{,:;])@(?:"([^"\n]+)"|([A-Za-z0-9_./~-]+(?:\\ [A-Za-z0-9_./~-]+)*)(?::(\d+)(?:-(\d+))?)?)/g;

/**
 * Extracts deduplicated `@path`, `@dir/`, `@path:line`, `@path:start-end`, and
 * `@"path with spaces"` references from prompt prose while ignoring fenced
 * code blocks, inline code spans, and email-like tokens (`user@host`).
 */
export function extractPromptMentions(text: string): ParsedPromptMention[] {
  if (!text || !text.includes('@')) {
    return [];
  }

  const prose = stripCodeBlocksAndSpans(text);
  const results: ParsedPromptMention[] = [];
  const seen = new Set<string>();

  for (const match of prose.matchAll(MENTION_TOKEN_RE)) {
    const quoted = match[2];
    const unquoted = match[3];
    const rawTarget = quoted ?? unquoted;
    if (!rawTarget) continue;

    // Trim trailing sentence punctuation on unquoted tokens (e.g. "@README.md.")
    const cleaned = quoted
      ? rawTarget.trim()
      : rawTarget.replace(/\\ /g, ' ').replace(/[.,;:!?)]+$/, '');
    if (!cleaned) continue;

    const trailingSlash = cleaned.endsWith('/') || cleaned.endsWith('\\');
    const normalized = normalizeMentionPath(cleaned);
    if (!normalized) continue;

    const startLine = match[4] ? Number.parseInt(match[4], 10) : undefined;
    const endLine = match[5]
      ? Number.parseInt(match[5], 10)
      : startLine;

    const key = `${normalized}\u0000${startLine ?? ''}\u0000${endLine ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);

    results.push({
      raw: `@${quoted ? `"${quoted}"` : unquoted ?? ''}${
        match[4] ? `:${match[4]}${match[5] ? `-${match[5]}` : ''}` : ''
      }`,
      path: normalized,
      trailingSlash,
      ...(startLine !== undefined && Number.isFinite(startLine) && startLine > 0
        ? {
            startLine,
            ...(endLine !== undefined &&
            Number.isFinite(endLine) &&
            endLine >= startLine
              ? { endLine }
              : { endLine: startLine }),
          }
        : {}),
    });
  }

  return results;
}

function normalizeMentionPath(raw: string): string {
  return raw
    .trim()
    .split('\\')
    .join('/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
}

/**
 * Replaces fenced code blocks and inline code spans with spaces of equal
 * length so mentions inside code literals are ignored without shifting lines.
 */
function stripCodeBlocksAndSpans(source: string): string {
  const lines = source.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar: '`' | '~' = '`';
  let fenceLen = 0;

  for (const line of lines) {
    const fence = /^[ \t]*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      const ticks = fence[1]!;
      const rest = fence[2] ?? '';
      const ch = ticks[0] as '`' | '~';
      if (!inFence) {
        if (ch !== '`' || !rest.includes('`')) {
          inFence = true;
          fenceChar = ch;
          fenceLen = ticks.length;
          out.push('');
          continue;
        }
      } else if (
        ch === fenceChar &&
        ticks.length >= fenceLen &&
        rest.trim().length === 0
      ) {
        inFence = false;
        fenceLen = 0;
        out.push('');
        continue;
      }
    }

    if (inFence) {
      out.push('');
      continue;
    }

    out.push(line.replace(/`[^`\n]+`/g, ' '));
  }

  return out.join('\n');
}
