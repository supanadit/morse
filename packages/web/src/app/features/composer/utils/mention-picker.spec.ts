import { describe, expect, it } from 'vitest';
import {
  applyMentionSelection,
  buildMentionEntries,
  detectMentionTrigger,
  rankMentionCandidates,
} from './mention-picker';

describe('mention-picker utils', () => {
  it('detects active @query at start or after whitespace and ignores emails', () => {
    expect(detectMentionTrigger('@src/in', 7)).toEqual({
      start: 0,
      end: 7,
      query: 'src/in',
    });
    expect(detectMentionTrigger('check @pkg/core', 15)).toEqual({
      start: 6,
      end: 15,
      query: 'pkg/core',
    });
    expect(detectMentionTrigger('email user@example.com', 22)).toBeNull();
    expect(detectMentionTrigger('check @src/a.ts next', 20)).toBeNull();
  });

  it('ranks directories and prefix/fuzzy file matches cleanly', () => {
    const entries = buildMentionEntries({
      cwd: '/work',
      files: [
        'README.md',
        'packages/core/src/index.ts',
        'packages/web/src/chat-composer.ts',
      ],
      directories: ['packages', 'packages/core', 'packages/web'],
      truncated: false,
    });

    const dirHits = rankMentionCandidates(entries, 'core');
    expect(dirHits[0]?.path).toBe('packages/core');
    expect(dirHits[0]?.kind).toBe('dir');

    const fuzzyHits = rankMentionCandidates(entries, 'chcmp');
    expect(fuzzyHits[0]?.path).toBe('packages/web/src/chat-composer.ts');

    const drillHits = rankMentionCandidates(entries, 'packages/core/');
    expect(drillHits.map((e) => e.path)).toEqual([
      'packages/core',
      'packages/core/src/index.ts',
    ]);
  });

  it('replaces @query with file, directory, drilled directory, and quoted paths', () => {
    const trigger = { start: 6, end: 10, query: 'src' };

    expect(
      applyMentionSelection('check @src now', trigger, {
        path: 'src/index.ts',
        kind: 'file',
        label: 'index.ts',
        detail: 'src',
      }),
    ).toEqual({ text: 'check @src/index.ts now', caret: 19 });

    expect(
      applyMentionSelection('check @src', trigger, {
        path: 'packages/core',
        kind: 'dir',
        label: 'core/',
        detail: 'packages/core',
      }, { drill: true }),
    ).toEqual({ text: 'check @packages/core/', caret: 21 });

    expect(
      applyMentionSelection('check @src', trigger, {
        path: 'docs/my file.md',
        kind: 'file',
        label: 'my file.md',
        detail: 'docs',
      }),
    ).toEqual({ text: 'check @"docs/my file.md" ', caret: 25 });
  });
});
