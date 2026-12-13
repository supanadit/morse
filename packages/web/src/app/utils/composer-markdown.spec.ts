import { highlightComposerMarkdown } from './composer-markdown';

function stripTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replaceAll('&#8203;', '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

describe('highlightComposerMarkdown', () => {
  it('preserves exact source characters across fences, headings, and inline markdown', () => {
    const src = [
      '```bash',
      'echo "hello" # comment',
      '```',
      '## Heading text',
      '- item with `inline` and **bold** and @src/app.ts',
    ].join('\n');

    const html = highlightComposerMarkdown(src);
    expect(stripTags(html)).toBe(src);
    expect(html).toContain('cm-fence-open');
    expect(html).toContain('cm-tok-keyword');
    expect(html).toContain('cm-heading');
    expect(html).toContain('cm-inline-code');
    expect(html).toContain('cm-bold');
    expect(html).toContain('cm-mention');
  });

  it('highlights unclosed code fences to the end of the draft', () => {
    const src = '```ts\nconst x = 42;';
    const html = highlightComposerMarkdown(src);
    expect(stripTags(html)).toBe(src);
    expect(html).toContain('cm-code-line');
    expect(html).toContain('cm-tok-keyword');
    expect(html).toContain('cm-tok-number');
  });

  it('escapes HTML tags to prevent XSS', () => {
    const src = '<script>alert(1)</script>';
    const html = highlightComposerMarkdown(src);
    expect(html).not.toContain('<script>');
    expect(stripTags(html)).toBe(src);
  });
});
