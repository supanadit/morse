import type { WorkspaceFilesListing } from '@morse/protocol';

export interface MentionEntry {
  /** Workspace-relative POSIX path without trailing slash (e.g. `packages/core`). */
  readonly path: string;
  readonly kind: 'dir' | 'file';
  /** Basename displayed prominently (with trailing `/` for directories). */
  readonly label: string;
  /** Parent directory path (or full path for directories), shown muted beside label. */
  readonly detail: string;
}

export interface MentionTrigger {
  /** Index of `@` in the draft string. */
  readonly start: number;
  /** Caret offset (end of active query). */
  readonly end: number;
  /** Text typed after `@` up to the caret. */
  readonly query: string;
}

export interface MentionSelectionResult {
  readonly text: string;
  readonly caret: number;
}

export interface HighlightSegment {
  readonly text: string;
  readonly match: boolean;
}

/**
 * Converts a {@link WorkspaceFilesListing} into normalized file and directory
 * candidates for the `@` mention picker.
 */
export function buildMentionEntries(
  listing: WorkspaceFilesListing | null | undefined,
): MentionEntry[] {
  if (!listing) return [];

  const entries: MentionEntry[] = [];
  const seenDirs = new Set<string>();

  const dirs = listing.directories ?? deriveDirectories(listing.files);
  for (const rawDir of dirs) {
    const clean = rawDir.replace(/\/+$/, '');
    if (!clean || seenDirs.has(clean)) continue;
    seenDirs.add(clean);
    const slash = clean.lastIndexOf('/');
    const base = slash === -1 ? clean : clean.slice(slash + 1);
    entries.push({
      path: clean,
      kind: 'dir',
      label: `${base}/`,
      detail: clean,
    });
  }

  for (const filePath of listing.files) {
    const clean = filePath.replace(/\/+$/, '');
    if (!clean) continue;
    const slash = clean.lastIndexOf('/');
    const base = slash === -1 ? clean : clean.slice(slash + 1);
    const dir = slash === -1 ? '' : clean.slice(0, slash);
    entries.push({
      path: clean,
      kind: 'file',
      label: base,
      detail: dir || clean,
    });
  }

  return entries;
}

/**
 * Detects an active `@query` mention trigger immediately preceding `caret`.
 * Ignores email-like tokens (`foo@bar`) and whitespace inside the query.
 */
export function detectMentionTrigger(
  text: string,
  caret: number,
): MentionTrigger | null {
  if (!text || caret <= 0) return null;
  const clamped = Math.min(caret, text.length);
  const before = text.slice(0, clamped);

  let at = -1;
  for (let i = before.length - 1; i >= 0; i -= 1) {
    const ch = before[i]!;
    if (ch === '@') {
      at = i;
      break;
    }
    if (/\s/.test(ch)) {
      return null;
    }
  }

  if (at === -1) return null;
  if (at > 0 && !/[\s(\[{,:;]/.test(before[at - 1]!)) {
    return null;
  }

  const query = before.slice(at + 1);
  if (query.includes('"') || query.includes('`')) {
    return null;
  }

  return { start: at, end: clamped, query };
}

/**
 * Ranks file and directory candidates for an active `@query`, combining prefix,
 * substring, and subsequence fuzzy matching. Directories sort before files on
 * equal relevance scores so folders are always one keypress away.
 */
export function rankMentionCandidates(
  entries: readonly MentionEntry[],
  query: string,
  limit = 40,
): MentionEntry[] {
  const needle = query.trim().replace(/\\/g, '/').toLowerCase();
  if (!needle) {
    const sorted = [...entries].sort(
      (a, b) =>
        depthOf(a.path) - depthOf(b.path) ||
        kindRank(a.kind) - kindRank(b.kind) ||
        a.path.localeCompare(b.path, undefined, { sensitivity: 'base' }),
    );
    return sorted.slice(0, limit);
  }

  const scored: Array<{ entry: MentionEntry; score: number }> = [];
  for (const entry of entries) {
    const score = scoreMentionEntry(entry, needle);
    if (score < Number.POSITIVE_INFINITY) {
      scored.push({ entry, score });
    }
  }

  scored.sort(
    (a, b) =>
      a.score - b.score ||
      kindRank(a.entry.kind) - kindRank(b.entry.kind) ||
      a.entry.path.length - b.entry.path.length ||
      a.entry.path.localeCompare(b.entry.path, undefined, {
        sensitivity: 'base',
      }),
  );

  return scored.slice(0, limit).map((item) => item.entry);
}

/**
 * Replaces the active `@query` trigger with the chosen file or directory mention.
 * When `drill` is true for a directory, inserts `@dir/` without a trailing space
 * so the picker stays open to browse inside that folder.
 */
export function applyMentionSelection(
  text: string,
  trigger: MentionTrigger,
  entry: MentionEntry,
  options?: { drill?: boolean },
): MentionSelectionResult {
  const rawPath = entry.kind === 'dir' ? `${entry.path}/` : entry.path;
  const needsQuotes = /\s/.test(rawPath);
  const token = needsQuotes ? `@"${rawPath}"` : `@${rawPath}`;
  const drill = Boolean(options?.drill && entry.kind === 'dir');

  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const needsTrailingSpace =
    !drill && (after.length === 0 || !/^\s/.test(after));
  const inserted = `${token}${needsTrailingSpace ? ' ' : ''}`;
  const next = before + inserted + after;

  return {
    text: next,
    caret: before.length + inserted.length,
  };
}

/**
 * Splits `text` into highlighted segments for substring match rendering.
 */
export function highlightMentionText(
  text: string,
  query: string,
): HighlightSegment[] {
  const clean = query.trim().replace(/^.*\//, '');
  if (!clean) {
    return [{ text, match: false }];
  }
  const idx = text.toLowerCase().indexOf(clean.toLowerCase());
  if (idx === -1) {
    return [{ text, match: false }];
  }
  const parts: HighlightSegment[] = [];
  if (idx > 0) {
    parts.push({ text: text.slice(0, idx), match: false });
  }
  parts.push({ text: text.slice(idx, idx + clean.length), match: true });
  if (idx + clean.length < text.length) {
    parts.push({ text: text.slice(idx + clean.length), match: false });
  }
  return parts;
}

function scoreMentionEntry(entry: MentionEntry, needle: string): number {
  const pathLower = entry.path.toLowerCase();
  const pathWithSlash = entry.kind === 'dir' ? `${pathLower}/` : pathLower;
  const slash = pathLower.lastIndexOf('/');
  const baseLower = slash === -1 ? pathLower : pathLower.slice(slash + 1);

  if (needle.includes('/')) {
    if (pathWithSlash.startsWith(needle)) return 0;
    if (pathWithSlash.includes(needle)) return 2;
    if (isSubsequence(pathWithSlash, needle)) return 5;
    return Number.POSITIVE_INFINITY;
  }

  if (baseLower === needle) return 0;
  if (baseLower.startsWith(needle)) return 1;
  if (baseLower.includes(needle)) return 2;
  if (pathLower.startsWith(needle)) return 3;
  if (pathLower.includes(needle)) return 4;
  if (isSubsequence(baseLower, needle)) return 5;
  if (isSubsequence(pathLower, needle)) return 6;
  return Number.POSITIVE_INFINITY;
}

function isSubsequence(haystack: string, needle: string): boolean {
  let ni = 0;
  for (let hi = 0; hi < haystack.length && ni < needle.length; hi += 1) {
    if (haystack[hi] === needle[ni]) {
      ni += 1;
    }
  }
  return ni === needle.length;
}

function kindRank(kind: 'dir' | 'file'): number {
  return kind === 'dir' ? 0 : 1;
}

function depthOf(path: string): number {
  let depth = 0;
  for (let i = 0; i < path.length; i += 1) {
    if (path[i] === '/') depth += 1;
  }
  return depth;
}

function deriveDirectories(files: readonly string[]): string[] {
  const dirs = new Set<string>();
  for (const file of files) {
    let idx = file.indexOf('/');
    while (idx !== -1) {
      const dir = file.slice(0, idx);
      if (dir) dirs.add(dir);
      idx = file.indexOf('/', idx + 1);
    }
  }
  return [...dirs];
}
