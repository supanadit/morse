/**
 * Framework-free command palette model: prefixes, query parsing, ranking,
 * grouping, and section navigation.
 *
 * Unlike a string-keyed switch dispatcher, every `PaletteItem` carries its own
 * `run` callback so an entry and its action can never drift apart.
 */

export type PaletteKind =
  | 'command'
  | 'tab'
  | 'file'
  | 'session'
  | 'project'
  | 'model'
  | 'mode'
  | 'thinking';

export interface PaletteItem {
  readonly id: string;
  readonly kind: PaletteKind;
  readonly label: string;
  readonly description?: string;
  readonly badge?: string;
  readonly icon?: string;
  readonly shortcut?: string;
  readonly keywords?: string;
  readonly active?: boolean;
  readonly run: () => void;
}

export interface PalettePrefixSpec {
  readonly prefix: string;
  readonly kind: PaletteKind;
  readonly label: string;
}

export const PALETTE_PREFIXES: readonly PalettePrefixSpec[] = [
  { prefix: '>', kind: 'command', label: 'commands' },
  { prefix: '@', kind: 'file', label: 'files' },
  { prefix: '#', kind: 'session', label: 'sessions' },
  { prefix: ':', kind: 'project', label: 'projects' },
];

export const PALETTE_KIND_ORDER: readonly PaletteKind[] = [
  'command',
  'tab',
  'file',
  'session',
  'project',
  'model',
  'mode',
  'thinking',
];

export const PALETTE_KIND_TITLES: Record<PaletteKind, string> = {
  command: 'Commands',
  tab: 'Open tabs',
  file: 'Files',
  session: 'Sessions',
  project: 'Projects',
  model: 'Models',
  mode: 'Modes',
  thinking: 'Thinking',
};

export interface PaletteQuery {
  readonly kind?: PaletteKind;
  readonly prefix?: string;
  readonly filter: string;
}

export interface PaletteGroup {
  readonly kind: PaletteKind;
  readonly title: string;
  readonly items: readonly PaletteItem[];
}

export interface PaletteGroupOptions {
  readonly limitPerGroup?: number;
  readonly emptyLimit?: number;
}

/** Splits `> mod` into its locked source prefix and remaining filter text. */
export function parsePaletteQuery(raw: string): PaletteQuery {
  const hit = PALETTE_PREFIXES.find((candidate) => raw.startsWith(candidate.prefix));
  if (!hit) {
    return { filter: raw.trim() };
  }
  return {
    kind: hit.kind,
    prefix: hit.prefix,
    filter: raw.slice(hit.prefix.length).trim(),
  };
}

/**
 * Toggles a leading source prefix on the raw query while preserving any filter
 * text typed after an existing prefix.
 */
export function togglePalettePrefix(raw: string, prefix: string): string {
  const parsed = parsePaletteQuery(raw);
  if (parsed.prefix === prefix) {
    return parsed.filter;
  }
  return parsed.filter ? `${prefix} ${parsed.filter}` : prefix;
}

/**
 * Lower score ranks first:
 * 0 = label prefix, 1 = word boundary, 2 = substring,
 * 3 + span = ordered subsequence, 1000 = metadata hit, Infinity = no match.
 */
export function scorePaletteItem(item: PaletteItem, needle: string): number {
  if (!needle) {
    return 0;
  }
  const label = item.label.toLowerCase();
  if (label.startsWith(needle)) {
    return 0;
  }
  if (label.includes(` ${needle}`) || label.includes(`-${needle}`) || label.includes(`/${needle}`)) {
    return 1;
  }
  if (label.includes(needle)) {
    return 2;
  }
  const span = subsequenceSpan(needle, label);
  if (span !== undefined) {
    return 3 + span;
  }
  const haystack = `${item.description ?? ''} ${item.badge ?? ''} ${item.shortcut ?? ''} ${item.keywords ?? ''}`.toLowerCase();
  if (haystack.includes(needle)) {
    return 1_000;
  }
  return Number.POSITIVE_INFINITY;
}

function subsequenceSpan(needle: string, haystack: string): number | undefined {
  let cursor = -1;
  let first = -1;
  for (const char of needle) {
    const next = haystack.indexOf(char, cursor + 1);
    if (next === -1) {
      return undefined;
    }
    if (first === -1) {
      first = next;
    }
    cursor = next;
  }
  return cursor - first;
}

/**
 * Groups items into fixed sections.
 *
 * When the query is empty and unlocked, each section preserves caller order
 * (e.g. sessions stay most-recent-first) and caps at `emptyLimit`. Typing a
 * query or locking a prefix lifts the cap and ranks matches by score.
 */
export function groupPaletteItems(
  items: readonly PaletteItem[],
  rawQuery: string,
  options: PaletteGroupOptions = {},
): PaletteGroup[] {
  const limitPerGroup = options.limitPerGroup ?? 50;
  const emptyLimit = options.emptyLimit ?? 6;
  const { kind, filter } = parsePaletteQuery(rawQuery);
  const needle = filter.toLowerCase();
  const isFlatEmpty = !needle && kind === undefined;
  const cap = isFlatEmpty ? emptyLimit : limitPerGroup;

  const groups: PaletteGroup[] = [];
  for (const candidate of PALETTE_KIND_ORDER) {
    if (kind !== undefined && kind !== candidate) {
      continue;
    }
    const matching = items.filter((item) => item.kind === candidate);
    if (matching.length === 0) {
      continue;
    }

    let ordered: PaletteItem[];
    if (!needle) {
      ordered = matching.slice(0, cap);
    } else {
      ordered = matching
        .map((item) => ({ item, score: scorePaletteItem(item, needle) }))
        .filter((row) => Number.isFinite(row.score))
        .sort(
          (left, right) =>
            left.score - right.score ||
            left.item.label.length - right.item.label.length ||
            left.item.label.localeCompare(right.item.label),
        )
        .slice(0, cap)
        .map((row) => row.item);
    }

    if (ordered.length > 0) {
      groups.push({
        kind: candidate,
        title: PALETTE_KIND_TITLES[candidate],
        items: ordered,
      });
    }
  }
  return groups;
}

/** Returns the flat index of the first item in the next or previous group. */
export function nextGroupStartIndex(
  groups: readonly PaletteGroup[],
  currentIndex: number,
  step: 1 | -1,
): number {
  if (groups.length === 0) {
    return 0;
  }
  const starts: number[] = [];
  let total = 0;
  for (const group of groups) {
    starts.push(total);
    total += group.items.length;
  }
  const currentGroup = starts.findIndex((start, idx) => {
    const end = idx + 1 < starts.length ? starts[idx + 1]! : total;
    return currentIndex >= start && currentIndex < end;
  });
  const from = currentGroup === -1 ? 0 : currentGroup;
  const target = (from + step + starts.length) % starts.length;
  return starts[target]!;
}

/** Formats a token count compactly for model context metadata. */
export function formatCompactTokenCount(value: number): string {
  if (!value || value <= 0) return '0';
  if (value >= 1_000_000) {
    return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (value >= 1_000) {
    return value >= 100_000
      ? `${Math.round(value / 1_000)}k`
      : `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  }
  return String(Math.round(value));
}
