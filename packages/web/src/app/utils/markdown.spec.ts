import { describe, expect, it } from 'vitest';
import { renderMarkdown } from './markdown';

describe('renderMarkdown', () => {
  it('renders GFM tables with inline code and bold wrapping code spans', () => {
    const md = [
      '| Item | Nilai |',
      '|---|---|',
      '| Namespace | `vault` (378 hari) |',
      '| Storage | **access_key hardcoded di `values.yaml` di Gitea** |',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('<table class="md-table">');
    expect(html).toContain('<th>Item</th><th>Nilai</th>');
    expect(html).toContain('<code class="md-inline-code">vault</code>');
    expect(html).toContain(
      '<strong>access_key hardcoded di <code class="md-inline-code">values.yaml</code> di Gitea</strong>',
    );
    expect(html).not.toContain('&lt;br /&gt;');
  });

  it('renders line breaks inside paragraphs without escaping <br />', () => {
    const html = renderMarkdown('Line one\nLine two');
    expect(html).toBe('<p class="md-p">Line one<br />Line two</p>');
  });

  it('escapes raw HTML to prevent XSS', () => {
    const html = renderMarkdown('<script>alert(1)</script>');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&lt;script&gt;');
  });
});
