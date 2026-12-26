import { describe, expect, it } from 'vitest';
import { extractPromptMentions } from './mentions.js';

describe('extractPromptMentions', () => {
  it('extracts file, directory, line-range, and quoted path mentions', () => {
    const text =
      'Compare @src/index.ts:10-25 with @packages/core/ and @"docs/my file.md".';
    expect(extractPromptMentions(text)).toEqual([
      {
        raw: '@src/index.ts:10-25',
        path: 'src/index.ts',
        trailingSlash: false,
        startLine: 10,
        endLine: 25,
      },
      {
        raw: '@packages/core/',
        path: 'packages/core',
        trailingSlash: true,
      },
      {
        raw: '@"docs/my file.md"',
        path: 'docs/my file.md',
        trailingSlash: false,
      },
    ]);
  });

  it('ignores emails, inline code, and fenced code blocks while deduplicating', () => {
    const text = [
      'Ping user@example.com about @README.md, `@ignored.ts`, and @./README.md!',
      '```ts',
      'import { Engine } from "@morse/core";',
      '// @not-a-mention.ts',
      '```',
      'Also check @src/app.ts:42.',
    ].join('\n');

    expect(extractPromptMentions(text)).toEqual([
      {
        raw: '@README.md',
        path: 'README.md',
        trailingSlash: false,
      },
      {
        raw: '@src/app.ts:42',
        path: 'src/app.ts',
        trailingSlash: false,
        startLine: 42,
        endLine: 42,
      },
    ]);
  });
});
