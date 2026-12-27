import type { Text } from '@codemirror/state';

export const MAX_VIEWER_SEARCH_MATCHES = 10_000;

export interface ViewerSearchOptions {
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly regex: boolean;
}

export interface ViewerSearchMatch {
  readonly pane: 'main' | 'left';
  readonly from: number;
  readonly to: number;
  readonly line: number;
}

export interface ViewerSearchResult {
  readonly matches: readonly ViewerSearchMatch[];
  readonly capped: boolean;
  readonly error: string | null;
}

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isWordBoundary(text: string, from: number, to: number): boolean {
  if (from >= to) return false;
  const firstChar = text[from] ?? '';
  const lastChar = text[to - 1] ?? '';
  if (WORD_CHAR_RE.test(firstChar) && from > 0) {
    const prev = text[from - 1] ?? '';
    if (WORD_CHAR_RE.test(prev)) return false;
  }
  if (WORD_CHAR_RE.test(lastChar) && to < text.length) {
    const next = text[to] ?? '';
    if (WORD_CHAR_RE.test(next)) return false;
  }
  return true;
}

export function compileSearchPattern(
  options: ViewerSearchOptions,
): { regex: RegExp | null; error: string | null } {
  const query = options.query;
  if (!query) {
    return { regex: null, error: null };
  }
  const source = options.regex ? query : escapeRegExp(query);
  const flags = options.caseSensitive ? 'g' : 'gi';
  try {
    return { regex: new RegExp(source, flags), error: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Invalid regular expression';
    return { regex: null, error: msg };
  }
}

export function findDocumentMatches(
  doc: Text,
  pane: 'main' | 'left',
  options: ViewerSearchOptions,
  maxMatches = MAX_VIEWER_SEARCH_MATCHES,
): ViewerSearchResult {
  if (!options.query || doc.length === 0) {
    return { matches: [], capped: false, error: null };
  }
  const { regex, error } = compileSearchPattern(options);
  if (error || !regex) {
    return { matches: [], capped: false, error };
  }

  const text = doc.toString();
  const matches: ViewerSearchMatch[] = [];
  let capped = false;
  let execMatch: RegExpExecArray | null;

  while ((execMatch = regex.exec(text)) !== null) {
    const matched = execMatch[0];
    const from = execMatch.index;
    const to = from + matched.length;
    if (matched.length === 0) {
      regex.lastIndex += 1;
      if (regex.lastIndex > text.length) break;
      continue;
    }
    if (options.wholeWord && !isWordBoundary(text, from, to)) {
      continue;
    }
    if (matches.length >= maxMatches) {
      capped = true;
      break;
    }
    const line = doc.lineAt(from).number;
    matches.push({ pane, from, to, line });
  }

  return { matches, capped, error: null };
}

/**
 * Interleave split-diff matches in top-to-bottom reading order (by line, then
 * left pane before right pane on the same line, then offset).
 */
export function mergeSplitMatches(
  leftMatches: readonly ViewerSearchMatch[],
  mainMatches: readonly ViewerSearchMatch[],
): ViewerSearchMatch[] {
  if (leftMatches.length === 0) return [...mainMatches];
  if (mainMatches.length === 0) return [...leftMatches];
  const merged = [...leftMatches, ...mainMatches];
  merged.sort((a, b) => {
    if (a.line !== b.line) return a.line - b.line;
    if (a.pane !== b.pane) return a.pane === 'left' ? -1 : 1;
    return a.from - b.from;
  });
  return merged;
}

/**
 * Pick the index of the first match at or after `(anchorPane, anchorPos)`,
 * falling back to `0` when all matches precede the anchor.
 */
export function pickNearestMatchIndex(
  matches: readonly ViewerSearchMatch[],
  anchorPane: 'main' | 'left',
  anchorPos: number,
  anchorLine?: number,
): number {
  if (matches.length === 0) return -1;
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i]!;
    if (m.pane === anchorPane && m.from >= anchorPos) {
      return i;
    }
    if (anchorLine !== undefined && m.line > anchorLine) {
      return i;
    }
  }
  return 0;
}
