import { open, stat } from 'node:fs/promises';
import { relative } from 'node:path';
import type {
  WorkspaceSearchMatchRange,
  WorkspaceSearchRequest,
  WorkspaceSearchResponse,
  WorkspaceSearchResult,
} from '@morse/protocol';
import { BadRequestError } from './errors.js';
import {
  ensureWorkspaceRoot,
  listWorkspaceFiles,
  resolveWithin,
  toPosixPath,
} from './workspace-files.js';

/** Maximum single file size inspected during workspace text search (1 MB). */
export const MAX_SEARCH_FILE_BYTES = 1024 * 1024;

/** Default number of matching lines returned when `maxMatches` is omitted. */
export const DEFAULT_MAX_SEARCH_MATCHES = 500;

/** Hard upper bound on matching lines returned by a single search request. */
export const HARD_MAX_SEARCH_MATCHES = 2_000;

/** Leading bytes checked for NUL to skip binary files. */
const SNIFF_BYTES = 8 * 1024;

/** Maximum concurrent file reads while scanning a workspace. */
const SEARCH_CONCURRENCY = 16;

/** Line length threshold above which displayed `lineText` is windowed. */
const LONG_LINE_LIMIT = 600;

const WORD_CHAR_RE = /[A-Za-z0-9_]/;

interface CompiledFileMask {
  include: RegExp[];
  exclude: RegExp[];
  /** Parallel flag indicating whether each include pattern matches full path. */
  includeFullPath: boolean[];
  excludeFullPath: boolean[];
}

function escapeRegexLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function globToRegExp(glob: string): RegExp {
  let out = '^';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i]!;
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (glob[i + 1] === '/') {
          out += '?';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else {
      out += escapeRegexLiteral(ch);
    }
  }
  out += '$';
  return new RegExp(out, 'i');
}

/**
 * Parse a JetBrains-style file mask (e.g. `*.ts, *.html, !*.spec.ts`) into
 * include and exclude regex matchers.
 */
export function parseFileMask(raw?: string): CompiledFileMask | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;

  const tokens = trimmed
    .split(/[,;\s]+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return undefined;

  const include: RegExp[] = [];
  const exclude: RegExp[] = [];
  const includeFullPath: boolean[] = [];
  const excludeFullPath: boolean[] = [];

  for (const token of tokens) {
    const isExclude = token.startsWith('!');
    const pattern = toPosixPath(isExclude ? token.slice(1).trim() : token);
    if (!pattern) continue;
    const matchFull = pattern.includes('/');
    const re = globToRegExp(pattern.replace(/^\.\//, ''));
    if (isExclude) {
      exclude.push(re);
      excludeFullPath.push(matchFull);
    } else {
      include.push(re);
      includeFullPath.push(matchFull);
    }
  }

  if (include.length === 0 && exclude.length === 0) return undefined;
  return { include, exclude, includeFullPath, excludeFullPath };
}

export function matchesFileMask(
  relPath: string,
  mask: CompiledFileMask | undefined,
): boolean {
  if (!mask) return true;
  const slash = relPath.lastIndexOf('/');
  const baseName = slash >= 0 ? relPath.slice(slash + 1) : relPath;

  for (let i = 0; i < mask.exclude.length; i += 1) {
    const target = mask.excludeFullPath[i] ? relPath : baseName;
    if (mask.exclude[i]!.test(target)) {
      return false;
    }
  }

  if (mask.include.length === 0) return true;

  for (let i = 0; i < mask.include.length; i += 1) {
    const target = mask.includeFullPath[i] ? relPath : baseName;
    if (mask.include[i]!.test(target)) {
      return true;
    }
  }
  return false;
}

/**
 * Compile a global search `RegExp` honoring literal/regex, case, and
 * whole-word options.
 */
export function buildSearchRegExp(options: {
  query: string;
  matchCase?: boolean;
  wholeWord?: boolean;
  regex?: boolean;
}): RegExp {
  const { query, matchCase = false, wholeWord = false, regex = false } = options;
  let source = regex ? query : escapeRegexLiteral(query);
  if (wholeWord) {
    if (regex) {
      source = `\\b(?:${source})\\b`;
    } else {
      const prefix = WORD_CHAR_RE.test(query[0] ?? '') ? '\\b' : '';
      const suffix = WORD_CHAR_RE.test(query[query.length - 1] ?? '') ? '\\b' : '';
      source = `${prefix}${source}${suffix}`;
    }
  }
  const flags = matchCase ? 'g' : 'gi';
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw new BadRequestError(
      `Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function windowLongLine(
  rawLine: string,
  ranges: WorkspaceSearchMatchRange[],
): { lineText: string; matches: WorkspaceSearchMatchRange[] } {
  if (rawLine.length <= LONG_LINE_LIMIT || ranges.length === 0) {
    return { lineText: rawLine, matches: ranges };
  }
  const firstStart = ranges[0]!.start;
  const sliceStart = Math.max(0, firstStart - 120);
  const sliceEnd = Math.min(rawLine.length, sliceStart + LONG_LINE_LIMIT);
  const prefix = sliceStart > 0 ? '…' : '';
  const suffix = sliceEnd < rawLine.length ? '…' : '';
  const shift = sliceStart - prefix.length;

  const adjusted: WorkspaceSearchMatchRange[] = [];
  for (const range of ranges) {
    if (range.end <= sliceStart || range.start >= sliceEnd) continue;
    const start = Math.max(sliceStart, range.start) - shift;
    const end = Math.min(sliceEnd, range.end) - shift;
    if (end > start) {
      adjusted.push({ start, end });
    }
  }
  return {
    lineText: `${prefix}${rawLine.slice(sliceStart, sliceEnd)}${suffix}`,
    matches: adjusted,
  };
}

function findRangesInLine(
  line: string,
  matcher: RegExp,
): WorkspaceSearchMatchRange[] {
  matcher.lastIndex = 0;
  const ranges: WorkspaceSearchMatchRange[] = [];
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(line)) !== null) {
    const length = match[0].length;
    if (length === 0) {
      matcher.lastIndex += 1;
      if (matcher.lastIndex > line.length) break;
      continue;
    }
    ranges.push({ start: match.index, end: match.index + length });
    if (ranges.length >= 64) break;
  }
  return ranges;
}

function findMultilineResults(
  relPath: string,
  content: string,
  matcher: RegExp,
  limit: number,
): WorkspaceSearchResult[] {
  const lineStarts: number[] = [0];
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) {
      lineStarts.push(i + 1);
    }
  }

  const findLineIndex = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineStarts[mid]! <= offset) {
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return Math.max(0, hi);
  };

  matcher.lastIndex = 0;
  const byLine = new Map<number, WorkspaceSearchMatchRange[]>();
  let totalLines = 0;
  let match: RegExpExecArray | null;
  while ((match = matcher.exec(content)) !== null) {
    const length = match[0].length;
    if (length === 0) {
      matcher.lastIndex += 1;
      if (matcher.lastIndex > content.length) break;
      continue;
    }
    const lineIdx = findLineIndex(match.index);
    const lineStart = lineStarts[lineIdx]!;
    const rawLineEnd =
      lineIdx + 1 < lineStarts.length
        ? lineStarts[lineIdx + 1]! - 1
        : content.length;
    const lineEnd =
      rawLineEnd > lineStart && content.charCodeAt(rawLineEnd - 1) === 13
        ? rawLineEnd - 1
        : rawLineEnd;
    const start = match.index - lineStart;
    const end = Math.min(lineEnd - lineStart, start + length);
    if (!byLine.has(lineIdx)) {
      if (totalLines >= limit) break;
      byLine.set(lineIdx, []);
      totalLines += 1;
    }
    const ranges = byLine.get(lineIdx)!;
    if (ranges.length < 64 && end > start) {
      ranges.push({ start, end });
    }
  }

  const out: WorkspaceSearchResult[] = [];
  for (const [lineIdx, ranges] of byLine) {
    const lineStart = lineStarts[lineIdx]!;
    const rawLineEnd =
      lineIdx + 1 < lineStarts.length
        ? lineStarts[lineIdx + 1]! - 1
        : content.length;
    const lineEnd =
      rawLineEnd > lineStart && content.charCodeAt(rawLineEnd - 1) === 13
        ? rawLineEnd - 1
        : rawLineEnd;
    const rawLine = content.slice(lineStart, lineEnd);
    const windowed = windowLongLine(rawLine, ranges);
    out.push({
      path: relPath,
      line: lineIdx + 1,
      column: (ranges[0]?.start ?? 0) + 1,
      lineText: windowed.lineText,
      matches: windowed.matches,
    });
  }
  return out;
}

async function readTextIfSearchable(
  fullPath: string,
): Promise<string | undefined> {
  const info = await stat(fullPath).catch(() => undefined);
  if (!info || !info.isFile() || info.size === 0 || info.size > MAX_SEARCH_FILE_BYTES) {
    return undefined;
  }
  const handle = await open(fullPath, 'r').catch(() => undefined);
  if (!handle) return undefined;
  try {
    const buffer = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(buffer, 0, info.size, 0);
    const slice = buffer.subarray(0, bytesRead);
    if (slice.subarray(0, Math.min(bytesRead, SNIFF_BYTES)).includes(0)) {
      return undefined;
    }
    return slice.toString('utf8');
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/**
 * Search text across files in a workspace root, honoring case, whole-word,
 * regex, file-mask glob, directory, and explicit file-list scopes.
 */
export async function searchWorkspaceText(
  request: WorkspaceSearchRequest,
): Promise<WorkspaceSearchResponse> {
  const root = await ensureWorkspaceRoot(request.cwd);
  const query = request.query ?? '';
  if (query.length === 0) {
    return {
      cwd: root,
      query,
      results: [],
      totalMatches: 0,
      matchedFiles: 0,
      scannedFiles: 0,
      truncated: false,
    };
  }

  const maxMatches = Math.min(
    HARD_MAX_SEARCH_MATCHES,
    Math.max(1, Math.floor(request.maxMatches ?? DEFAULT_MAX_SEARCH_MATCHES)),
  );
  const matcher = buildSearchRegExp({
    query,
    matchCase: request.matchCase,
    wholeWord: request.wholeWord,
    regex: request.regex,
  });
  const multiline =
    query.includes('\n') || (Boolean(request.regex) && /\\n|\\r/.test(query));
  const mask = parseFileMask(request.fileMask);

  let dirPrefix: string | undefined;
  if (request.directory && request.directory.trim()) {
    const resolvedDir = resolveWithin(root, request.directory, {
      allowRoot: true,
    });
    const rel = toPosixPath(relative(root, resolvedDir)).replace(/\/+$/, '');
    if (rel.length > 0) {
      dirPrefix = `${rel}/`;
    }
  }

  let candidatePaths: string[];
  if (Array.isArray(request.paths)) {
    const seen = new Set<string>();
    candidatePaths = [];
    for (const raw of request.paths) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const target = resolveWithin(root, raw);
      const rel = toPosixPath(relative(root, target));
      if (!seen.has(rel)) {
        seen.add(rel);
        candidatePaths.push(rel);
      }
    }
  } else {
    const listing = await listWorkspaceFiles(root);
    candidatePaths = listing.files;
  }

  const filtered = candidatePaths.filter((relPath) => {
    if (dirPrefix && !relPath.startsWith(dirPrefix)) {
      return false;
    }
    return matchesFileMask(relPath, mask);
  });

  const resultsByFile: Array<WorkspaceSearchResult[] | undefined> = new Array(
    filtered.length,
  );
  let nextIndex = 0;
  let collectedLines = 0;
  let scannedFiles = 0;
  let truncated = false;

  const worker = async (): Promise<void> => {
    while (true) {
      if (collectedLines >= maxMatches) {
        truncated = true;
        return;
      }
      const idx = nextIndex;
      if (idx >= filtered.length) return;
      nextIndex += 1;

      const relPath = filtered[idx]!;
      const fullPath = resolveWithin(root, relPath);
      const content = await readTextIfSearchable(fullPath);
      if (content === undefined) continue;
      scannedFiles += 1;

      const remaining = maxMatches - collectedLines;
      if (remaining <= 0) {
        truncated = true;
        return;
      }

      const fileMatches: WorkspaceSearchResult[] = [];
      if (multiline) {
        const localMatcher = new RegExp(matcher.source, matcher.flags);
        const found = findMultilineResults(
          relPath,
          content,
          localMatcher,
          remaining + 1,
        );
        if (found.length > remaining) {
          truncated = true;
          fileMatches.push(...found.slice(0, remaining));
        } else {
          fileMatches.push(...found);
        }
      } else {
        const localMatcher = new RegExp(matcher.source, matcher.flags);
        const lines = content.split('\n');
        for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
          const raw = lines[lineIdx]!;
          const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
          const ranges = findRangesInLine(line, localMatcher);
          if (ranges.length === 0) continue;
          if (fileMatches.length >= remaining) {
            truncated = true;
            break;
          }
          const windowed = windowLongLine(line, ranges);
          fileMatches.push({
            path: relPath,
            line: lineIdx + 1,
            column: ranges[0]!.start + 1,
            lineText: windowed.lineText,
            matches: windowed.matches,
          });
        }
      }

      if (fileMatches.length > 0) {
        resultsByFile[idx] = fileMatches;
        collectedLines += fileMatches.length;
      }
    }
  };

  const workerCount = Math.min(SEARCH_CONCURRENCY, filtered.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  const results: WorkspaceSearchResult[] = [];
  let totalMatches = 0;
  let matchedFiles = 0;
  for (const group of resultsByFile) {
    if (!group || group.length === 0) continue;
    let added = 0;
    for (const item of group) {
      if (results.length >= maxMatches) {
        truncated = true;
        break;
      }
      results.push(item);
      totalMatches += item.matches.length;
      added += 1;
    }
    if (added > 0) {
      matchedFiles += 1;
    }
  }

  return {
    cwd: root,
    query,
    results,
    totalMatches,
    matchedFiles,
    scannedFiles,
    truncated,
  };
}
