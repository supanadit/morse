import {
  formatCompactTokenCount,
  groupPaletteItems,
  nextGroupStartIndex,
  parsePaletteQuery,
  scorePaletteItem,
  togglePalettePrefix,
  type PaletteItem,
} from './command-palette';

const noop = () => {};

function item(
  overrides: Partial<PaletteItem> & Pick<PaletteItem, 'id' | 'kind' | 'label'>,
): PaletteItem {
  return { run: noop, ...overrides };
}

describe('command-palette model', () => {
  describe('parsePaletteQuery', () => {
    it('returns unlocked filter text when no prefix is present', () => {
      expect(parsePaletteQuery('  compact  ')).toEqual({ filter: 'compact' });
    });

    it('parses >, #, and : source prefixes', () => {
      expect(parsePaletteQuery('> new')).toEqual({
        kind: 'command',
        prefix: '>',
        filter: 'new',
      });
      expect(parsePaletteQuery('#auth')).toEqual({
        kind: 'session',
        prefix: '#',
        filter: 'auth',
      });
      expect(parsePaletteQuery(': morse')).toEqual({
        kind: 'project',
        prefix: ':',
        filter: 'morse',
      });
    });
  });

  describe('togglePalettePrefix', () => {
    it('adds, swaps, and removes prefixes while preserving the filter text', () => {
      expect(togglePalettePrefix('foo', '>')).toBe('> foo');
      expect(togglePalettePrefix('> foo', '#')).toBe('# foo');
      expect(togglePalettePrefix('# foo', '#')).toBe('foo');
      expect(togglePalettePrefix('', '>')).toBe('>');
      expect(togglePalettePrefix('>', '>')).toBe('');
    });
  });

  describe('scorePaletteItem', () => {
    it('ranks prefix > word boundary > substring > subsequence > metadata', () => {
      const prefix = scorePaletteItem(item({ id: '1', kind: 'command', label: 'Model picker' }), 'mod');
      const word = scorePaletteItem(item({ id: '2', kind: 'command', label: 'Change model' }), 'mod');
      const sub = scorePaletteItem(item({ id: '3', kind: 'command', label: 'Unmodified view' }), 'mod');
      const seq = scorePaletteItem(item({ id: '4', kind: 'command', label: 'Mark old drafts' }), 'mod');
      const meta = scorePaletteItem(
        item({ id: '5', kind: 'command', label: 'Something else', keywords: 'model' }),
        'mod',
      );
      const miss = scorePaletteItem(item({ id: '6', kind: 'command', label: 'Alpha beta' }), 'zzz');

      expect(prefix).toBeLessThan(word);
      expect(word).toBeLessThan(sub);
      expect(sub).toBeLessThan(seq);
      expect(seq).toBeLessThan(meta);
      expect(miss).toBe(Number.POSITIVE_INFINITY);
    });
  });

  describe('groupPaletteItems', () => {
    const fixtures: PaletteItem[] = [
      item({ id: 'c1', kind: 'command', label: 'New session' }),
      item({ id: 'c2', kind: 'command', label: 'Toggle sidebar' }),
      item({ id: 's1', kind: 'session', label: 'Zebra latest' }),
      item({ id: 's2', kind: 'session', label: 'Alpha older' }),
      item({ id: 's3', kind: 'session', label: 'Middle oldest' }),
      item({ id: 'p1', kind: 'project', label: 'morse', description: '/work/morse' }),
      item({ id: 'm1', kind: 'model', label: 'Claude Opus' }),
    ];

    it('preserves caller order and applies emptyLimit when query is empty', () => {
      const groups = groupPaletteItems(fixtures, '', { emptyLimit: 2 });
      const sessions = groups.find((g) => g.kind === 'session');
      expect(sessions?.items.map((i) => i.id)).toEqual(['s1', 's2']);
    });

    it('locks to a single section and lifts the empty cap when prefixed', () => {
      const groups = groupPaletteItems(fixtures, '#', { emptyLimit: 1, limitPerGroup: 10 });
      expect(groups).toHaveLength(1);
      expect(groups[0]?.kind).toBe('session');
      expect(groups[0]?.items.map((i) => i.id)).toEqual(['s1', 's2', 's3']);
    });

    it('ranks and filters across sections on a flat query', () => {
      const groups = groupPaletteItems(fixtures, 'morse');
      expect(groups.map((g) => g.kind)).toEqual(['project']);
      expect(groups[0]?.items[0]?.id).toBe('p1');
    });
  });

  describe('nextGroupStartIndex', () => {
    it('jumps forward and wraps backward across groups', () => {
      const groups = groupPaletteItems(
        [
          item({ id: 'c1', kind: 'command', label: 'A' }),
          item({ id: 'c2', kind: 'command', label: 'B' }),
          item({ id: 's1', kind: 'session', label: 'C' }),
          item({ id: 'p1', kind: 'project', label: 'D' }),
        ],
        '',
      );
      expect(nextGroupStartIndex(groups, 0, 1)).toBe(2);
      expect(nextGroupStartIndex(groups, 2, 1)).toBe(3);
      expect(nextGroupStartIndex(groups, 3, 1)).toBe(0);
      expect(nextGroupStartIndex(groups, 0, -1)).toBe(3);
      expect(nextGroupStartIndex([], 0, 1)).toBe(0);
    });
  });

  describe('formatCompactTokenCount', () => {
    it('formats thousands and millions cleanly', () => {
      expect(formatCompactTokenCount(500)).toBe('500');
      expect(formatCompactTokenCount(32_000)).toBe('32k');
      expect(formatCompactTokenCount(128_000)).toBe('128k');
      expect(formatCompactTokenCount(1_000_000)).toBe('1M');
      expect(formatCompactTokenCount(1_500_000)).toBe('1.5M');
    });
  });
});
