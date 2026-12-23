import { describe, expect, it } from 'vitest';
import {
  fenceInfoWithLanguage,
  findCodeBlockAtOffset,
  parseComposerCodeBlocks,
  replaceComposerCodeBlock,
} from './composer-code-blocks';
import { highlightComposerMarkdown } from './composer-markdown';

describe('composer-code-blocks', () => {
  it('parses closed triple-backtick blocks and ignores unclosed fences', () => {
    const source = [
      'Tolong review fungsi ini:',
      '```ts',
      'function hello(name: string) {',
      '  return name;',
      '}',
      '```',
      'Dan ini belum ditutup:',
      '```py',
      'def draft():',
      '  pass',
    ].join('\n');

    const blocks = parseComposerCodeBlocks(source);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      index: 0,
      fence: '```',
      indent: '',
      language: 'ts',
      info: 'ts',
      code: 'function hello(name: string) {\n  return name;\n}',
      openLineIndex: 1,
      closeLineIndex: 5,
      lineCount: 3,
    });
    expect(source.slice(blocks[0]!.startOffset, blocks[0]!.endOffset)).toBe(
      '```ts\nfunction hello(name: string) {\n  return name;\n}\n```',
    );
  });

  it('parses multiple blocks, empty blocks, and nested 4-backtick fences', () => {
    const source = [
      '````md',
      '```ts',
      'const a = 1;',
      '```',
      '````',
      '',
      '```json',
      '```',
    ].join('\n');

    const blocks = parseComposerCodeBlocks(source);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toMatchObject({
      index: 0,
      fence: '````',
      language: 'md',
      code: '```ts\nconst a = 1;\n```',
      lineCount: 3,
    });
    expect(blocks[1]).toMatchObject({
      index: 1,
      fence: '```',
      language: 'json',
      code: '',
      lineCount: 0,
    });
  });

  it('replaces a specific block cleanly while preserving surrounding prose and widening fences if needed', () => {
    const source = [
      'Before',
      '```ts title="demo.ts"',
      'const x = 1;',
      '```',
      'After',
    ].join('\n');

    const [block] = parseComposerCodeBlocks(source);
    expect(block).toBeDefined();

    const updated = replaceComposerCodeBlock(
      source,
      block!,
      'const y = 2;\n  console.log(y);',
      'js',
    );
    expect(updated).toBe(
      [
        'Before',
        '```js title="demo.ts"',
        'const y = 2;',
        '  console.log(y);',
        '```',
        'After',
      ].join('\n'),
    );

    const nested = replaceComposerCodeBlock(
      source,
      block!,
      '```nested\nhello\n```',
      'md',
    );
    expect(nested).toBe(
      [
        'Before',
        '````md title="demo.ts"',
        '```nested',
        'hello',
        '```',
        '````',
        'After',
      ].join('\n'),
    );
  });

  it('finds the block containing a caret offset and updates fence info language tokens', () => {
    const source = 'Intro\n```go\nfunc main() {}\n```\nOutro';
    const blocks = parseComposerCodeBlocks(source);
    expect(findCodeBlockAtOffset(blocks, 0)).toBeUndefined();
    expect(findCodeBlockAtOffset(blocks, source.indexOf('func'))).toBe(blocks[0]);
    expect(findCodeBlockAtOffset(blocks, source.length)).toBeUndefined();

    expect(fenceInfoWithLanguage('ts title="a.ts"', 'py')).toBe(
      'py title="a.ts"',
    );
    expect(fenceInfoWithLanguage('', 'rust')).toBe('rust');
    expect(fenceInfoWithLanguage('ts', '')).toBe('');
  });

  it('tags closed opening fences in highlightComposerMarkdown without altering text length', () => {
    const source = 'Hi\n```ts\nconst x = 1;\n```\nBye';
    const html = highlightComposerMarkdown(source);
    expect(html).toContain('data-code-block-index="0"');
    expect(html).toContain('data-code-block-close="0"');

    const div = document.createElement('div');
    div.innerHTML = html;
    expect(div.textContent).toBe(source);
  });
});
