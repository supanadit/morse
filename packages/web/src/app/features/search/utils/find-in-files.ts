import type {
  WorkspaceSearchMatchRange,
  WorkspaceSearchResponse,
} from '@morse/protocol';
import { escapeCodeHtml } from '@shared/utils/highlight';

export type FindScope = 'project' | 'directory' | 'open';

export interface TextSegment {
  readonly text: string;
  readonly hit: boolean;
}

export interface FindMatchOptions {
  readonly matchCase: boolean;
  readonly wholeWord: boolean;
  readonly regex: boolean;
}

export const FIND_FILE_MASKS: readonly string[] = [
  '*.ts',
  '*.ts, *.html',
  '*.css',
  '*.js, *.mjs',
  '*.json',
  '*.md',
  '*.php',
  '*.go',
  '*.py',
  '!*.spec.ts',
];

const WORD_CHAR_RE = /[A-Za-z0-9_]/;

/**
 * Split a plain line into alternating unmatched/matched segments so Angular
 * templates can highlight hits cleanly without `innerHTML`.
 */
export function splitLineSegments(
  text: string,
  ranges: readonly WorkspaceSearchMatchRange[],
): TextSegment[] {
  if (!text || ranges.length === 0) {
    return text ? [{ text, hit: false }] : [];
  }
  const sorted = [...ranges]
    .filter((r) => r.end > r.start && r.start < text.length)
    .sort((a, b) => a.start - b.start || b.end - a.end);

  const out: TextSegment[] = [];
  let cursor = 0;
  for (const range of sorted) {
    const start = Math.max(cursor, range.start);
    const end = Math.min(text.length, range.end);
    if (end <= start) continue;
    if (start > cursor) {
      out.push({ text: text.slice(cursor, start), hit: false });
    }
    out.push({ text: text.slice(start, end), hit: true });
    cursor = end;
  }
  if (cursor < text.length) {
    out.push({ text: text.slice(cursor), hit: false });
  }
  return out;
}

/**
 * Compile a client-side preview matcher matching backend `buildSearchRegExp`.
 * Returns `undefined` when query is empty or regex is invalid.
 */
export function compilePreviewRegExp(
  query: string,
  options: FindMatchOptions,
): RegExp | undefined {
  if (!query) return undefined;
  let source = options.regex
    ? query
    : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (options.wholeWord) {
    if (options.regex) {
      source = `\\b(?:${source})\\b`;
    } else {
      const prefix = WORD_CHAR_RE.test(query[0] ?? '') ? '\\b' : '';
      const suffix = WORD_CHAR_RE.test(query[query.length - 1] ?? '') ? '\\b' : '';
      source = `${prefix}${source}${suffix}`;
    }
  }
  try {
    return new RegExp(source, options.matchCase ? 'g' : 'gi');
  } catch {
    return undefined;
  }
}

export function findPreviewRanges(
  lineText: string,
  matcher: RegExp | undefined,
): WorkspaceSearchMatchRange[] {
  if (!matcher || !lineText) return [];
  matcher.lastIndex = 0;
  const ranges: WorkspaceSearchMatchRange[] = [];
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(lineText)) !== null) {
    const len = match[0].length;
    if (len === 0) {
      matcher.lastIndex += 1;
      if (matcher.lastIndex > lineText.length) break;
      continue;
    }
    ranges.push({ start: match.index, end: match.index + len });
    if (ranges.length >= 64) break;
  }
  return ranges;
}

function decodeHtmlEntity(entity: string): string {
  switch (entity) {
    case '&amp;':
      return '&';
    case '&lt;':
      return '<';
    case '&gt;':
      return '>';
    case '&quot;':
      return '"';
    case '&#39;':
    case '&#x27;':
      return "'";
    default: {
      const dec = /^&#(\d+);$/.exec(entity);
      if (dec) return String.fromCodePoint(Number(dec[1]));
      const hex = /^&#x([0-9a-f]+);$/i.exec(entity);
      if (hex) return String.fromCodePoint(parseInt(hex[1]!, 16));
      return entity;
    }
  }
}

/**
 * Wrap plain-text character ranges inside highlight.js HTML output with
 * `<mark class="fif-match">...</mark>` without breaking any HTML tags or
 * entities. Closes and reopens `<mark>` across tag boundaries.
 */
export function injectMarksIntoHighlightedHtml(
  html: string,
  ranges: readonly WorkspaceSearchMatchRange[],
  markClass = 'fif-match',
): string {
  if (!html || ranges.length === 0) return html;
  const merged: WorkspaceSearchMatchRange[] = [];
  for (const r of [...ranges].sort((a, b) => a.start - b.start)) {
    if (r.end <= r.start) continue;
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end) {
      prev.end = Math.max(prev.end, r.end);
    } else {
      merged.push({ start: r.start, end: r.end });
    }
  }
  if (merged.length === 0) return html;

  let out = '';
  let i = 0;
  let visible = 0;
  let rIdx = 0;
  let inMark = false;

  const openMark = () => {
    if (!inMark) {
      out += `<mark class="${markClass}">`;
      inMark = true;
    }
  };
  const closeMark = () => {
    if (inMark) {
      out += '</mark>';
      inMark = false;
    }
  };

  while (i < html.length) {
    if (html[i] === '<') {
      const close = html.indexOf('>', i);
      if (close === -1) {
        out += html.slice(i);
        break;
      }
      // Close before any tag; the next visible character reopens `<mark>` if still in range.
      closeMark();
      out += html.slice(i, close + 1);
      i = close + 1;
      continue;
    }

    let rawToken = html[i]!;
    let decoded = rawToken;
    if (rawToken === '&') {
      const semi = html.indexOf(';', i);
      if (semi !== -1 && semi - i <= 10) {
        rawToken = html.slice(i, semi + 1);
        decoded = decodeHtmlEntity(rawToken);
      }
    }

    const tokenLen = decoded.length;
    while (rIdx < merged.length && merged[rIdx]!.end <= visible) {
      rIdx += 1;
    }
    const cur = merged[rIdx];
    const shouldMark =
      cur !== undefined && visible >= cur.start && visible < cur.end;

    if (shouldMark) {
      openMark();
    } else {
      closeMark();
    }

    out += rawToken === decoded ? escapeCodeHtml(decoded) : rawToken;
    visible += tokenLen;
    i += rawToken.length;

    if (inMark && cur && visible >= cur.end) {
      closeMark();
      rIdx += 1;
    }
  }

  closeMark();
  return out;
}

/** Format OpenIDEA-style header summary, e.g. `42 matches in 8 files`. */
export function formatSearchSummary(
  response: Pick<
    WorkspaceSearchResponse,
    'totalMatches' | 'matchedFiles' | 'truncated'
  >,
): string {
  const matchCount = `${response.totalMatches.toLocaleString()}${response.truncated ? '+' : ''}`;
  const matchWord = response.totalMatches === 1 && !response.truncated ? 'match' : 'matches';
  const fileCount = `${response.matchedFiles.toLocaleString()}${response.truncated ? '+' : ''}`;
  const fileWord = response.matchedFiles === 1 && !response.truncated ? 'file' : 'files';
  return `${matchCount} ${matchWord} in ${fileCount} ${fileWord}`;
}
