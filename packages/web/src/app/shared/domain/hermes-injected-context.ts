const PRIOR_CONTEXT_START =
  '[PRIOR CONTEXT — for reference only; not a new message]';
const PRIOR_CONTEXT_END =
  '[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]';
const SUMMARY_START = '[CONTEXT COMPACTION — REFERENCE ONLY]';
const SUMMARY_END =
  '--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---';

export type HermesContextPart =
  | { kind: 'text'; text: string }
  | { kind: 'context'; priorContext?: string; summary?: string };

interface Fence {
  char: '`' | '~';
  length: number;
}

interface ParsedBlock {
  priorContext?: string;
  summary?: string;
  end: number;
}

/**
 * Splits an assistant text body into regular markdown and the context blocks
 * Hermes injects into its transcript when it compacts a session (the prior
 * assistant reply plus a compaction summary). Markers only match on their own
 * line outside fenced code blocks so prose that merely quotes them is left
 * untouched.
 */
export function parseHermesInjectedContext(text: string): HermesContextPart[] {
  if (!text) return [];
  if (!text.includes(PRIOR_CONTEXT_START) && !text.includes(SUMMARY_START)) {
    return [{ kind: 'text', text }];
  }

  const source = text.replace(/\r\n?/g, '\n');
  const lines = source.split('\n');
  const offsets: number[] = new Array(lines.length);
  let offset = 0;
  for (let i = 0; i < lines.length; i += 1) {
    offsets[i] = offset;
    offset += lines[i]!.length + 1;
  }

  const parts: HermesContextPart[] = [];
  const pushText = (chunk: string): void => {
    const trimmed = chunk.replace(/^\n+|\n+$/g, '');
    if (trimmed.trim().length > 0) {
      parts.push({ kind: 'text', text: trimmed });
    }
  };

  let textStart = 0;
  let fence: Fence | null = null;
  let lineIndex = 0;
  while (lineIndex < lines.length) {
    const line = lines[lineIndex]!;
    if (fence) {
      if (isFenceClose(line, fence)) {
        fence = null;
      }
      lineIndex += 1;
      continue;
    }
    const opened = parseFenceOpen(line);
    if (opened) {
      fence = opened;
      lineIndex += 1;
      continue;
    }

    const isPrior = line.startsWith(PRIOR_CONTEXT_START);
    const isSummary = line.startsWith(SUMMARY_START);
    if (!isPrior && !isSummary) {
      lineIndex += 1;
      continue;
    }

    const blockStart = offsets[lineIndex]!;
    pushText(source.slice(textStart, blockStart));
    const parsed = parseContextBlockAt(source, blockStart, isPrior);
    parts.push({
      kind: 'context',
      ...(parsed.priorContext ? { priorContext: parsed.priorContext } : {}),
      ...(parsed.summary ? { summary: parsed.summary } : {}),
    });
    textStart = parsed.end;
    while (lineIndex < lines.length && offsets[lineIndex]! < parsed.end) {
      lineIndex += 1;
    }
  }

  pushText(source.slice(textStart));
  return parts.length > 0 ? parts : [{ kind: 'text', text }];
}

function parseContextBlockAt(
  source: string,
  start: number,
  isPrior: boolean,
): ParsedBlock {
  let pos = start;
  let priorContext: string | undefined;
  let summary: string | undefined;

  if (isPrior) {
    const bodyStart = pos + PRIOR_CONTEXT_START.length;
    const endAt = source.indexOf(PRIOR_CONTEXT_END, bodyStart);
    if (endAt === -1) {
      priorContext = source.slice(bodyStart).trim();
      return { priorContext, end: source.length };
    }
    priorContext = source.slice(bodyStart, endAt).trim();
    pos = endAt + PRIOR_CONTEXT_END.length;
    const next = skipWhitespace(source, pos);
    if (
      next < source.length &&
      isLineStart(source, next) &&
      source.startsWith(SUMMARY_START, next)
    ) {
      pos = next;
    } else {
      return { priorContext, end: advancePastNewlines(source, pos) };
    }
  }

  if (
    pos < source.length &&
    isLineStart(source, pos) &&
    source.startsWith(SUMMARY_START, pos)
  ) {
    const bodyStart = pos + SUMMARY_START.length;
    const endAt = source.indexOf(SUMMARY_END, bodyStart);
    const bodyEnd = endAt === -1 ? source.length : endAt;
    summary = extractSummaryBody(source.slice(bodyStart, bodyEnd));
    return {
      priorContext,
      summary,
      end:
        endAt === -1
          ? source.length
          : advancePastNewlines(source, endAt + SUMMARY_END.length),
    };
  }

  return { priorContext, end: advancePastNewlines(source, pos) };
}

function extractSummaryBody(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const lines = trimmed.split('\n');
  const headingIdx = lines.findIndex((line) => /^#{1,4}\s/.test(line));
  if (headingIdx > 0) {
    return lines.slice(headingIdx).join('\n').trim();
  }
  return trimmed;
}

function parseFenceOpen(line: string): Fence | null {
  const match = /^\s*(`{3,}|~{3,})/.exec(line);
  if (!match) return null;
  const marker = match[1]!;
  return { char: marker[0] as '`' | '~', length: marker.length };
}

function isFenceClose(line: string, fence: Fence): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.length) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fence.char) return false;
  }
  return true;
}

function skipWhitespace(source: string, from: number): number {
  let i = from;
  while (i < source.length && /\s/.test(source[i]!)) {
    i += 1;
  }
  return i;
}

function advancePastNewlines(source: string, from: number): number {
  let i = from;
  while (i < source.length && source[i] === '\n') {
    i += 1;
  }
  return i;
}

function isLineStart(source: string, idx: number): boolean {
  return idx === 0 || source[idx - 1] === '\n';
}
