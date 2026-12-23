export interface ComposerCodeBlock {
  /** 0-based index among closed fenced code blocks in the draft. */
  readonly index: number;
  /** Opening fence characters (e.g. "```" or "~~~"). */
  readonly fence: string;
  /** Leading horizontal whitespace before the opening fence. */
  readonly indent: string;
  /** Primary language identifier (first whitespace-delimited token of `info`). */
  readonly language: string;
  /** Trimmed fence info string after the opening fence markers. */
  readonly info: string;
  /** Raw code content inside the block (normalized to `\n` line endings). */
  readonly code: string;
  /** Character offset in the source where the opening fence line begins. */
  readonly startOffset: number;
  /** Character offset in the source right after the closing fence line ends. */
  readonly endOffset: number;
  /** 0-based line index of the opening fence line. */
  readonly openLineIndex: number;
  /** 0-based line index of the closing fence line. */
  readonly closeLineIndex: number;
  /** Number of content lines inside the block (0 for an empty block). */
  readonly lineCount: number;
}

interface SourceLine {
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

const OPEN_FENCE_RE = /^([ \t]*)(`{3,}|~{3,})(.*)$/;

/**
 * Parses closed Markdown fenced code blocks (triple-or-more backticks or tildes)
 * from a composer draft string. Unclosed fences are ignored until closed.
 */
export function parseComposerCodeBlocks(source: string): ComposerCodeBlock[] {
  if (!source) return [];

  const lines = splitLinesWithOffsets(source);
  const blocks: ComposerCodeBlock[] = [];

  let open:
    | {
        fence: string;
        fenceChar: '`' | '~';
        indent: string;
        info: string;
        language: string;
        startOffset: number;
        openLineIndex: number;
      }
    | undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!open) {
      const match = OPEN_FENCE_RE.exec(line.text);
      if (!match) continue;
      const indent = match[1] ?? '';
      const fence = match[2] ?? '';
      const rawInfo = match[3] ?? '';
      const fenceChar = fence[0] as '`' | '~';
      // Per CommonMark, backtick fence info strings cannot contain backticks.
      if (fenceChar === '`' && rawInfo.includes('`')) continue;
      const info = rawInfo.trim();
      const language = (info.split(/\s+/)[0] ?? '').toLowerCase();
      open = {
        fence,
        fenceChar,
        indent,
        info,
        language,
        startOffset: line.start,
        openLineIndex: i,
      };
      continue;
    }

    if (isClosingFence(line.text, open.fenceChar, open.fence.length)) {
      const codeLines = lines
        .slice(open.openLineIndex + 1, i)
        .map((item) => item.text);
      const code = codeLines.join('\n');
      blocks.push({
        index: blocks.length,
        fence: open.fence,
        indent: open.indent,
        language: open.language,
        info: open.info,
        code,
        startOffset: open.startOffset,
        endOffset: line.end,
        openLineIndex: open.openLineIndex,
        closeLineIndex: i,
        lineCount: codeLines.length,
      });
      open = undefined;
    }
  }

  return blocks;
}

/**
 * Returns the closed code block containing `offset` (inclusive of opening and
 * closing fence lines), or `undefined` if outside any closed code block.
 */
export function findCodeBlockAtOffset(
  blocks: readonly ComposerCodeBlock[],
  offset: number,
): ComposerCodeBlock | undefined {
  return blocks.find(
    (block) => offset >= block.startOffset && offset <= block.endOffset,
  );
}

/**
 * Updates only the leading language token of a fence info string while
 * preserving any trailing attributes (e.g. `ts title="a.ts"` -> `js title="a.ts"`).
 */
export function fenceInfoWithLanguage(
  currentInfo: string,
  nextLanguage: string,
): string {
  const cleanLang = nextLanguage.trim();
  const trimmedInfo = currentInfo.trim();
  if (!trimmedInfo) return cleanLang;
  const restMatch = /^\S+([\s\S]*)$/.exec(trimmedInfo);
  const trailing = restMatch?.[1] ?? '';
  if (!cleanLang) {
    return trailing.trim();
  }
  return `${cleanLang}${trailing}`;
}

/**
 * Replaces `block` in `source` with `nextCode` (and optional `nextLanguage`),
 * automatically widening the fence marker if `nextCode` contains a matching
 * fence run so the resulting Markdown always stays valid.
 */
export function replaceComposerCodeBlock(
  source: string,
  block: ComposerCodeBlock,
  nextCode: string,
  nextLanguage?: string,
): string {
  const normalizedCode = nextCode.replace(/\r\n/g, '\n');
  const fenceChar = block.fence[0] as '`' | '~';
  const safeFence = computeSafeFence(fenceChar, block.fence.length, normalizedCode);
  const info =
    nextLanguage !== undefined
      ? fenceInfoWithLanguage(block.info, nextLanguage)
      : block.info;

  const openLine = `${block.indent}${safeFence}${info}`;
  const closeLine = `${block.indent}${safeFence}`;
  const replacement =
    normalizedCode.length === 0
      ? `${openLine}\n${closeLine}`
      : `${openLine}\n${normalizedCode}\n${closeLine}`;

  return (
    source.slice(0, block.startOffset) +
    replacement +
    source.slice(block.endOffset)
  );
}

function splitLinesWithOffsets(source: string): SourceLine[] {
  const lines: SourceLine[] = [];
  let start = 0;
  for (let i = 0; i <= source.length; i += 1) {
    if (i === source.length || source[i] === '\n') {
      const hasCr = i > start && source[i - 1] === '\r';
      const end = hasCr ? i - 1 : i;
      lines.push({
        text: source.slice(start, end),
        start,
        end,
      });
      start = i + 1;
    }
  }
  return lines;
}

function isClosingFence(
  line: string,
  fenceChar: '`' | '~',
  minLength: number,
): boolean {
  const match = /^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
  if (!match) return false;
  const run = match[1] ?? '';
  return run[0] === fenceChar && run.length >= minLength;
}

function computeSafeFence(
  fenceChar: '`' | '~',
  minLength: number,
  code: string,
): string {
  let maxRun = 0;
  const escaped = fenceChar === '`' ? '`' : '~';
  const re = new RegExp(`^[ \\t]*(${escaped}{3,})`, 'gm');
  let match: RegExpExecArray | null;
  while ((match = re.exec(code)) !== null) {
    const len = match[1]?.length ?? 0;
    if (len > maxRun) maxRun = len;
  }
  const length = Math.max(minLength, maxRun + 1);
  return fenceChar.repeat(length);
}
