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

  it('renders headerless GFM tables with empty header cells (| | |)', () => {
    const md = [
      '| | |',
      '|---|---|',
      '| Dihapus | **647 file zip = 48,93 GiB** |',
      '| Disimpan | **25 file = 1,93 GiB** |',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('<table class="md-table">');
    expect(html).not.toContain('<thead>');
    expect(html).toContain('<td>Dihapus</td><td><strong>647 file zip = 48,93 GiB</strong></td>');
    expect(html).toContain('<td>Disimpan</td><td><strong>25 file = 1,93 GiB</strong></td>');
  });

  it('renders GFM tables with single-dash delimiter cells', () => {
    const md = [
      '| Key | Value |',
      '| - | -: |',
      '| Status | OK |',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('<table class="md-table">');
    expect(html).toContain('<th>Key</th><th style="text-align:right">Value</th>');
    expect(html).toContain('<td>Status</td><td style="text-align:right">OK</td>');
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

  it('renders file:// markdown links as clickable file chips with optional line ranges', () => {
    const md =
      'See [README.md](file:///home/user/repo/README.md) and [`app_main.ts`](file:///home/user/repo/app_main.ts#L10-L25).';
    const html = renderMarkdown(md);
    expect(html).toContain('class="md-file-chip"');
    expect(html).toContain('data-file-path="/home/user/repo/README.md"');
    expect(html).toContain('class="md-file-chip-name">README.md</span>');
    expect(html).toContain('data-file-path="/home/user/repo/app_main.ts"');
    expect(html).toContain('data-file-line="10-25"');
    expect(html).toContain('class="md-file-chip-line">:10-25</span>');
    expect(html).not.toContain('file:///');
  });

  it('renders indented fenced code blocks inside ordered lists and preserves list start number', () => {
    const md = [
      '1. Bump all workspace manifests:',
      '',
      '   ```sh',
      '   npm version 0.35.0 --workspaces',
      '   ```',
      '',
      '2. Update frontend identity.',
      '3. Commit and push:',
      '',
      '   ```sh',
      '   git add -A',
      '     git commit -m "chore(release): v0.35.0"',
      '   ```',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('<span class="md-code-lang">sh</span>');
    expect(html).toContain(
      '<span role="button" tabindex="0" class="md-copy-btn">Copy</span>',
    );
    expect(html).not.toContain('<button');
    expect(html).toContain('class="hljs language-bash"');
    expect(html).toContain('npm version 0.35.0 <span class="hljs-attr">--workspaces</span>');
    expect(html).toContain('  git commit <span class="hljs-attr">-m</span> <span class="hljs-string">&quot;chore(release): v0.35.0&quot;</span>');
    expect(html).toContain('<ol class="md-list md-ol" start="2">');
    expect(html).not.toContain('```sh');
  });

  it('renders fenced code blocks without language, with extra info text, 4+ backticks, or tildes', () => {
    const noLang = renderMarkdown('   ```\nplain line\n   ```');
    expect(noLang).toContain('<span class="md-code-lang">text</span>');
    expect(noLang).toContain('<code>plain line</code>');

    const withInfo = renderMarkdown('```ts title="app.ts"\nconst x = 1;\n```');
    expect(withInfo).toContain('<span class="md-code-lang">ts</span>');
    expect(withInfo).toContain('class="hljs language-typescript"');
    expect(withInfo).toContain('hljs-keyword">const</span>');

    const fourTicks = renderMarkdown('````md\n```sh\necho hi\n```\n````');
    expect(fourTicks).toContain('<span class="md-code-lang">md</span>');
    expect(fourTicks).toContain('echo hi');

    const tildes = renderMarkdown('  ~~~unknownlang\nhello\n  ~~~');
    expect(tildes).toContain('<span class="md-code-lang">unknownlang</span>');
    expect(tildes).toContain('<code>hello</code>');
  });

  it('renders CommonMark multi-backtick inline code spans without corrupting surrounding prose', () => {
    const md =
      'Pilih bahasa (dari kosong ```` ``` ```` → ```` ```ts ````, ganti ```` ```ts ```` → ```` ```py ````) atau **bold** setelah ```` ```typescript ````.';
    const html = renderMarkdown(md);
    expect(html).toContain('<code class="md-inline-code">```</code>');
    expect(html).toContain('<code class="md-inline-code">```ts</code>');
    expect(html).toContain('<code class="md-inline-code">```py</code>');
    expect(html).toContain('<code class="md-inline-code">```typescript</code>');
    expect(html).toContain(' → ');
    expect(html).toContain(', ganti ');
    expect(html).toContain('<strong>bold</strong>');
    expect(html).not.toContain('<code class="md-inline-code">, ganti</code>');
  });

  it('renders mermaid and svg fenced code blocks as interactive diagram canvases', () => {
    const mermaidHtml = renderMarkdown(
      '```mermaid\nflowchart LR\n  A --> B\n```',
    );
    expect(mermaidHtml).toContain('md-diagram-block');
    expect(mermaidHtml).toContain('data-diagram-kind="mermaid"');
    expect(mermaidHtml).toContain('data-diagram-action="zoom-in"');
    expect(mermaidHtml).toContain('data-diagram-action="zoom-out"');
    expect(mermaidHtml).toContain('data-diagram-action="fit"');
    expect(mermaidHtml).toContain('data-diagram-action="toggle-code"');
    expect(mermaidHtml).toContain('data-diagram-action="expand"');
    expect(mermaidHtml).toContain('class="md-copy-btn"');
    expect(mermaidHtml).toContain('md-diagram-source');

    const svgHtml = renderMarkdown(
      '```svg\n<svg viewBox="0 0 100 100"><circle cx="50" cy="50" r="40"/></svg>\n```',
    );
    expect(svgHtml).toContain('data-diagram-kind="svg"');
  });

  it('renders <details> and <summary> blocks with nested markdown content', () => {
    const md = [
      'Intro paragraph.',
      '<details>',
      '<summary>Verification notes</summary>',
      '- Repo metadata via GitHub API (`fork: false`).',
      '- Inferred, not documented.',
      '</details>',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('<p class="md-p">Intro paragraph.</p>');
    expect(html).toContain('<details class="md-details">');
    expect(html).not.toContain('<details class="md-details" open>');
    expect(html).toContain(
      '<summary class="md-details-summary">Verification notes</summary>',
    );
    expect(html).toContain('<div class="md-details-body">');
    expect(html).toContain('<ul class="md-list">');
    expect(html).toContain('<code class="md-inline-code">fork: false</code>');
    expect(html).not.toContain('&lt;details&gt;');
    expect(html).not.toContain('&lt;/details&gt;');
  });

  it('supports <details open>, inline markdown in <summary>, single-line, and fallback summary', () => {
    const opened = renderMarkdown(
      '<details open>\n<summary>Check `app.ts` **now**</summary>\nBody line\n</details>',
    );
    expect(opened).toContain('<details class="md-details" open>');
    expect(opened).toContain(
      '<summary class="md-details-summary">Check <code class="md-inline-code">app.ts</code> <strong>now</strong></summary>',
    );
    expect(opened).toContain('<p class="md-p">Body line</p>');

    const singleLine = renderMarkdown(
      '<details><summary>Quick note</summary>Some **bold** text</details>',
    );
    expect(singleLine).toContain(
      '<details class="md-details"><summary class="md-details-summary">Quick note</summary><div class="md-details-body"><p class="md-p">Some <strong>bold</strong> text</p></div></details>',
    );

    const noSummary = renderMarkdown('<details>\nOnly body\n</details>');
    expect(noSummary).toContain(
      '<summary class="md-details-summary">Details</summary>',
    );
    expect(noSummary).toContain('<p class="md-p">Only body</p>');
  });

  it('handles nested <details>, fenced code blocks, and inline code mentioning </details>', () => {
    const md = [
      '<details>',
      '<summary>Outer</summary>',
      'Inline mention of `</details>` stays safe.',
      '',
      '```html',
      '<details><summary>Code sample</summary></details>',
      '```',
      '',
      '<details>',
      '<summary>Inner</summary>',
      'Inner content',
      '</details>',
      '</details>',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html.match(/<details class="md-details">/g)?.length).toBe(2);
    expect(html).toContain(
      '<summary class="md-details-summary">Outer</summary>',
    );
    expect(html).toContain(
      '<summary class="md-details-summary">Inner</summary>',
    );
    expect(html).toContain('<p class="md-p">Inner content</p>');
    expect(html).toContain('<code class="md-inline-code">&lt;/details&gt;</code>');
    expect(html).toContain('class="md-code-block"');
  });

  it('sanitizes unsafe attributes on <details>/<summary> and ignores unclosed or prose tags', () => {
    const xss = renderMarkdown(
      '<details open ontoggle="alert(1)"><summary onclick="alert(2)">Safe</summary>\nContent\n</details>',
    );
    expect(xss).toContain('<details class="md-details" open>');
    expect(xss).toContain('<summary class="md-details-summary">Safe</summary>');
    expect(xss).not.toContain('ontoggle');
    expect(xss).not.toContain('onclick');
    expect(xss).not.toContain('alert(');

    const unclosed = renderMarkdown('<details>\n<summary>Unclosed</summary>\nBody');
    expect(unclosed).toContain('&lt;details&gt;');

    const prose = renderMarkdown('<details> is an HTML disclosure element.');
    expect(prose).toBe(
      '<p class="md-p">&lt;details&gt; is an HTML disclosure element.</p>',
    );
  });

  it('does not close outer <details> early when same line contains a complete nested <details>', () => {
    const md = [
      '<details>',
      '<summary>Outer</summary><details><summary>Inner</summary>x</details>',
      'After inner',
      '</details>',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html.match(/<details class="md-details">/g)?.length).toBe(2);
    expect(html).toContain('After inner');
  });

  it('renders trailing text appended directly after </details> on the same line', () => {
    const md = [
      '<details>',
      '<summary>Verification notes</summary>',
      '- Live port state from `ss -ltnp`.',
      '</details>💾 Learned: created `agent-tool-overlap-review`.',
    ].join('\n');

    const html = renderMarkdown(md);
    expect(html).toContain('<details class="md-details">');
    expect(html).toContain(
      '<summary class="md-details-summary">Verification notes</summary>',
    );
    expect(html).toContain('<ul class="md-list">');
    expect(html).toContain(
      '</details><p class="md-p">💾 Learned: created <code class="md-inline-code">agent-tool-overlap-review</code>.</p>',
    );
    expect(html).not.toContain('&lt;/details&gt;');

    const sameLineTrailing = renderMarkdown(
      '<details><summary>A</summary>Body</details>Trailing **note**',
    );
    expect(sameLineTrailing).toContain(
      '</details><p class="md-p">Trailing <strong>note</strong></p>',
    );
  });
});
