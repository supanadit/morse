import { highlightCode } from './highlight';

const MARKDOWN_CACHE_LIMIT = 400;
const markdownCache = new Map<string, string>();

/**
 * Lightweight, XSS-safe Markdown-to-HTML renderer for Morse transcripts.
 * Memoized so repeated Angular template checks never re-parse unchanged messages.
 */
export function renderMarkdown(source: string): string {
  if (!source) {
    return '';
  }

  const cached = markdownCache.get(source);
  if (cached !== undefined) {
    return cached;
  }

  const html = renderMarkdownUncached(source);
  if (markdownCache.size >= MARKDOWN_CACHE_LIMIT) {
    const oldestKey = markdownCache.keys().next().value;
    if (oldestKey !== undefined) {
      markdownCache.delete(oldestKey);
    }
  }
  markdownCache.set(source, html);
  return html;
}

function renderMarkdownUncached(source: string): string {

  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // Fenced code block (supports indentation, 3+ backticks or tildes, and info strings)
    const fence = parseFenceOpen(line);
    if (fence) {
      const lang = escapeHtml(fence.lang);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !isFenceClose(lines[i]!, fence)) {
        codeLines.push(stripFenceIndent(lines[i]!, fence.indent));
        i += 1;
      }
      if (i < lines.length) {
        i += 1;
      }
      const rawCode = codeLines.join('\n');
      const langLabel = lang || 'text';
      const highlighted = highlightCode(rawCode, fence.lang);
      const codeClass =
        highlighted.language !== 'text'
          ? ` class="hljs language-${escapeHtml(highlighted.language)}"`
          : '';
      const diagramKind = getDiagramKind(fence.lang);
      if (diagramKind) {
        out.push(
          `<div class="md-code-block md-diagram-block" data-diagram-kind="${diagramKind}"><div class="md-code-head md-diagram-head"><span class="md-code-lang">${langLabel}</span><div class="md-diagram-actions"><span role="button" tabindex="0" class="md-diagram-btn" data-diagram-action="toggle-code" title="Toggle source code">Code</span><span role="button" tabindex="0" class="md-diagram-btn" data-diagram-action="zoom-out" title="Zoom out">−</span><span class="md-diagram-zoom" data-diagram-zoom>100%</span><span role="button" tabindex="0" class="md-diagram-btn" data-diagram-action="zoom-in" title="Zoom in">+</span><span role="button" tabindex="0" class="md-diagram-btn" data-diagram-action="fit" title="Fit diagram to view">Fit</span><span role="button" tabindex="0" class="md-diagram-btn" data-diagram-action="reset" title="Reset zoom (100%)">1:1</span><span role="button" tabindex="0" class="md-diagram-btn" data-diagram-action="expand" title="Expand canvas">Expand</span><span role="button" tabindex="0" class="md-copy-btn">Copy</span></div></div><div class="md-diagram-viewport" data-diagram-viewport><div class="md-diagram-stage" data-diagram-stage></div><div class="md-diagram-status" data-diagram-status>Rendering diagram…</div><div class="md-diagram-hint">Drag to pan · Ctrl+Scroll to zoom · Double-click to fit</div></div><pre class="md-pre md-diagram-source" hidden><code${codeClass}>${highlighted.html}</code></pre></div>`,
        );
      } else {
        out.push(
          `<div class="md-code-block"><div class="md-code-head"><span class="md-code-lang">${langLabel}</span><span role="button" tabindex="0" class="md-copy-btn">Copy</span></div><pre class="md-pre"><code${codeClass}>${highlighted.html}</code></pre></div>`,
        );
      }
      continue;
    }

    // Collapsible <details> / <summary> block
    const details = tryParseDetailsBlock(lines, i);
    if (details) {
      out.push(details.html);
      i = details.nextIndex;
      continue;
    }

    // Blank line
    if (line.trim() === '') {
      i += 1;
      continue;
    }

    // GFM Table: header row followed by delimiter row (`| --- | :---: | ---: |`)
    if (
      i + 1 < lines.length &&
      isTableStart(line, lines[i + 1]!)
    ) {
      const headers = splitTableRow(line);
      const alignments = parseTableAlignments(lines[i + 1]!);
      i += 2;

      const bodyRows: string[][] = [];
      while (
        i < lines.length &&
        lines[i]!.trim() !== '' &&
        isTableRow(lines[i]!)
      ) {
        bodyRows.push(splitTableRow(lines[i]!));
        i += 1;
      }

      const hasHeaderContent = headers.some((cell) => cell.length > 0);
      const theadHtml = hasHeaderContent
        ? `<thead><tr>${headers
            .map((cell, idx) => {
              const align = alignments[idx];
              const attr = align ? ` style="text-align:${align}"` : '';
              return `<th${attr}>${renderInline(cell)}</th>`;
            })
            .join('')}</tr></thead>`
        : '';

      const tbody = bodyRows
        .map((row) => {
          const cells = headers
            .map((_, idx) => {
              const align = alignments[idx];
              const attr = align ? ` style="text-align:${align}"` : '';
              return `<td${attr}>${renderInline(row[idx] ?? '')}</td>`;
            })
            .join('');
          return `<tr>${cells}</tr>`;
        })
        .join('');

      out.push(
        `<div class="md-table-wrap"><table class="md-table">${theadHtml}<tbody>${tbody}</tbody></table></div>`,
      );
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      out.push('<hr class="md-hr" />');
      i += 1;
      continue;
    }

    // Headings
    const headingMatch = /^(#{1,4})\s+(.*)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      out.push(
        `<h${level} class="md-h md-h${level}">${renderInline(headingMatch[2]!)}</h${level}>`,
      );
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        quoteLines.push(renderInline(lines[i]!.replace(/^\s*>\s?/, '')));
        i += 1;
      }
      out.push(
        `<blockquote class="md-quote">${quoteLines.join('<br />')}</blockquote>`,
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i]!)) {
        items.push(
          `<li>${renderInline(lines[i]!.replace(/^\s*[-*+]\s+/, ''))}</li>`,
        );
        i += 1;
      }
      out.push(`<ul class="md-list">${items.join('')}</ul>`);
      continue;
    }

    // Ordered list
    const olStartMatch = /^\s*(\d+)\.\s+/.exec(line);
    if (olStartMatch) {
      const start = Number(olStartMatch[1]);
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i]!)) {
        items.push(
          `<li>${renderInline(lines[i]!.replace(/^\s*\d+\.\s+/, ''))}</li>`,
        );
        i += 1;
      }
      const startAttr = start !== 1 ? ` start="${start}"` : '';
      out.push(`<ol class="md-list md-ol"${startAttr}>${items.join('')}</ol>`);
      continue;
    }

    // Paragraph (consume consecutive non-block lines)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      !parseFenceOpen(lines[i]!) &&
      !(paraLines.length > 0 && parseDetailsOpen(lines[i]!)) &&
      !/^(#{1,4})\s+/.test(lines[i]!) &&
      !/^\s*[-*+]\s+/.test(lines[i]!) &&
      !/^\s*\d+\.\s+/.test(lines[i]!) &&
      !/^\s*>\s?/.test(lines[i]!) &&
      !/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(lines[i]!) &&
      !(i + 1 < lines.length && isTableStart(lines[i]!, lines[i + 1]!))
    ) {
      paraLines.push(renderInline(lines[i]!));
      i += 1;
    }
    out.push(`<p class="md-p">${paraLines.join('<br />')}</p>`);
  }

  return out.join('');
}

interface FenceOpen {
  indent: string;
  char: '`' | '~';
  length: number;
  lang: string;
}

function parseFenceOpen(line: string): FenceOpen | null {
  const match = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line);
  if (!match) {
    return null;
  }
  const indent = match[1]!;
  const marker = match[2]!;
  const info = match[3]!;
  const char = marker[0] as '`' | '~';
  // Per CommonMark, backtick fence info strings cannot contain backticks.
  if (char === '`' && info.includes('`')) {
    return null;
  }
  const lang = info.trim().split(/\s+/)[0] ?? '';
  return { indent, char, length: marker.length, lang };
}

function isFenceClose(line: string, fence: FenceOpen): boolean {
  const trimmed = line.trim();
  if (trimmed.length < fence.length) {
    return false;
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== fence.char) {
      return false;
    }
  }
  return true;
}

function stripFenceIndent(line: string, indent: string): string {
  if (!indent) {
    return line;
  }
  if (line.startsWith(indent)) {
    return line.slice(indent.length);
  }
  let removed = 0;
  while (removed < indent.length && line[removed] === ' ') {
    removed += 1;
  }
  return line.slice(removed);
}

function isTableRow(line: string): boolean {
  return line.trim().includes('|');
}

function isTableDelimiter(line: string): boolean {
  if (!line.trim().includes('|')) {
    return false;
  }
  const cells = splitTableRow(line);
  return (
    cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell.trim()))
  );
}

function isTableStart(headerLine: string, delimiterLine: string): boolean {
  if (!isTableRow(headerLine) || !isTableDelimiter(delimiterLine)) {
    return false;
  }
  return splitTableRow(headerLine).length === splitTableRow(delimiterLine).length;
}

function splitTableRow(line: string): string[] {
  let trimmed = line.trim();
  if (trimmed.startsWith('|')) {
    trimmed = trimmed.slice(1);
  }
  if (trimmed.endsWith('|')) {
    trimmed = trimmed.slice(0, -1);
  }
  const cells: string[] = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '`') {
      inCode = !inCode;
      current += ch;
    } else if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
    } else if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function parseTableAlignments(
  line: string,
): Array<'left' | 'center' | 'right' | undefined> {
  return splitTableRow(line).map((cell) => {
    const t = cell.trim();
    const left = t.startsWith(':');
    const right = t.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return undefined;
  });
}

function renderInline(raw: string): string {
  const placeholders: string[] = [];
  const stash = (html: string): string => {
    const idx = placeholders.length;
    placeholders.push(html);
    return `\u0000TOK${idx}\u0000`;
  };

  // 1. File links: [label](file:///path/to/file#L10-L20) -> interactive file chip
  let work = raw.replace(
    /\[([^\]]+)\]\((file:\/\/[^\s)]+)\)/g,
    (_match, rawLabel: string, rawUri: string) =>
      stash(renderFileChip(rawLabel, rawUri)),
  );

  // 2. Inline code spans (CommonMark: matches equal-length backtick runs, e.g. `x`, `` `x` ``, ```` ```ts ````)
  work = replaceInlineCodeSpans(work, (code) =>
    stash(`<code class="md-inline-code">${escapeHtml(code)}</code>`),
  );

  let text = escapeHtml(work);

  // 3. Web links: [label](https://...)
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a class="md-link" href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
  );
  // Bold **text**
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  // Italic *text*
  text = text.replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
  // Strikethrough ~~text~~
  text = text.replace(/~~([^~]+)~~/g, '<del>$1</del>');

  // Restore stashed chips & inline code pills
  return text.replace(
    /\u0000TOK(\d+)\u0000/g,
    (_match, idx: string) => placeholders[Number(idx)] ?? '',
  );
}

function renderFileChip(rawLabel: string, rawUri: string): string {
  const cleanLabel = rawLabel.replace(/^`+|`+$/g, '').trim();
  const withoutScheme = rawUri.replace(/^file:\/\//, '');
  const hashIdx = withoutScheme.indexOf('#');
  const rawPath = hashIdx >= 0 ? withoutScheme.slice(0, hashIdx) : withoutScheme;
  const fragment = hashIdx >= 0 ? withoutScheme.slice(hashIdx + 1) : '';

  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    // Keep raw path if URI decoding fails
  }

  const lineMatch = /^L?(\d+(?:-L?\d+)?)$/i.exec(fragment);
  const lineLabel = lineMatch ? lineMatch[1]!.replace(/L/gi, '') : '';
  const displayName = cleanLabel || decodedPath.split('/').pop() || decodedPath;
  const tooltip = lineLabel ? `${decodedPath}:${lineLabel}` : decodedPath;
  const lineAttr = lineLabel ? ` data-file-line="${escapeHtml(lineLabel)}"` : '';
  const lineBadge = lineLabel
    ? `<span class="md-file-chip-line">:${escapeHtml(lineLabel)}</span>`
    : '';

  return (
    `<span role="button" tabindex="0" class="md-file-chip" data-file-path="${escapeHtml(decodedPath)}"${lineAttr} title="${escapeHtml(tooltip)}">` +
    `<span class="md-file-chip-icon" aria-hidden="true"></span>` +
    `<span class="md-file-chip-name">${escapeHtml(displayName)}</span>` +
    lineBadge +
    `</span>`
  );
}

function replaceInlineCodeSpans(
  input: string,
  renderCode: (code: string) => string,
): string {
  if (!input.includes('`')) {
    return input;
  }
  let out = '';
  let i = 0;
  while (i < input.length) {
    if (input[i] !== '`') {
      out += input[i]!;
      i += 1;
      continue;
    }

    let openEnd = i;
    while (openEnd < input.length && input[openEnd] === '`') {
      openEnd += 1;
    }
    const tickCount = openEnd - i;

    // Scan forward for a matching backtick run of exact length `tickCount`.
    let closeStart = -1;
    let j = openEnd;
    while (j < input.length) {
      if (input[j] !== '`') {
        j += 1;
        continue;
      }
      let runEnd = j;
      while (runEnd < input.length && input[runEnd] === '`') {
        runEnd += 1;
      }
      if (runEnd - j === tickCount) {
        closeStart = j;
        break;
      }
      j = runEnd;
    }

    if (closeStart === -1) {
      out += input.slice(i, openEnd);
      i = openEnd;
      continue;
    }

    let content = input.slice(openEnd, closeStart);
    // CommonMark §6.1: strip one single leading & trailing space if both exist
    // and content is not entirely spaces.
    if (
      content.length >= 2 &&
      content.startsWith(' ') &&
      content.endsWith(' ') &&
      /[^ ]/.test(content)
    ) {
      content = content.slice(1, -1);
    }

    out += renderCode(content);
    i = closeStart + tickCount;
  }
  return out;
}

function getDiagramKind(lang: string): 'mermaid' | 'svg' | undefined {
  const normalized = lang.trim().toLowerCase();
  if (normalized === 'mermaid' || normalized === 'mmd') {
    return 'mermaid';
  }
  if (normalized === 'svg') {
    return 'svg';
  }
  return undefined;
}

interface DetailsOpen {
  isOpen: boolean;
  rest: string;
}

function parseDetailsOpen(line: string): DetailsOpen | null {
  const match = /^[ \t]*<details(?:\s+([^>]*))?>[ \t]*(.*)$/i.exec(line);
  if (!match) {
    return null;
  }
  const attrs = match[1] ?? '';
  const rest = match[2] ?? '';
  // Only match standalone <details>, <details><summary>..., or <details></details>
  // so prose starting with "<details> is..." stays a normal paragraph.
  if (
    rest !== '' &&
    !/^<summary(?:\s|>)/i.test(rest) &&
    !/^<\/details[ \t]*>/i.test(rest)
  ) {
    return null;
  }
  const isOpen =
    /(?:^|\s)open(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?(?=\s|$)/i.test(attrs);
  return { isOpen, rest };
}

interface DetailsTagToken {
  kind: 'open' | 'close';
  start: number;
  end: number;
}

function scanDetailsTagsInLine(line: string): DetailsTagToken[] {
  const tokens: DetailsTagToken[] = [];
  let i = 0;
  while (i < line.length) {
    // Skip CommonMark inline code spans so `<details>` / `</details>` in backticks are ignored.
    if (line[i] === '`') {
      let openEnd = i;
      while (openEnd < line.length && line[openEnd] === '`') {
        openEnd += 1;
      }
      const tickCount = openEnd - i;
      let closeStart = -1;
      let j = openEnd;
      while (j < line.length) {
        if (line[j] !== '`') {
          j += 1;
          continue;
        }
        let runEnd = j;
        while (runEnd < line.length && line[runEnd] === '`') {
          runEnd += 1;
        }
        if (runEnd - j === tickCount) {
          closeStart = j;
          break;
        }
        j = runEnd;
      }
      i = closeStart === -1 ? openEnd : closeStart + tickCount;
      continue;
    }

    if (line[i] === '<') {
      const slice = line.slice(i);
      const closeMatch = /^<\/details[ \t]*>/i.exec(slice);
      if (closeMatch) {
        tokens.push({
          kind: 'close',
          start: i,
          end: i + closeMatch[0].length,
        });
        i += closeMatch[0].length;
        continue;
      }
      const openMatch = /^<details(?:\s+[^>]*)?>/i.exec(slice);
      if (openMatch) {
        const after = line.slice(i + openMatch[0].length);
        if (
          after.trim() === '' ||
          /^\s*<(?:summary|\/details)(?:\s|>)/i.test(after)
        ) {
          tokens.push({
            kind: 'open',
            start: i,
            end: i + openMatch[0].length,
          });
        }
        i += openMatch[0].length;
        continue;
      }
    }

    i += 1;
  }
  return tokens;
}

function tryParseDetailsBlock(
  lines: string[],
  startIndex: number,
): { html: string; nextIndex: number } | null {
  const open = parseDetailsOpen(lines[startIndex]!);
  if (!open) {
    return null;
  }

  let depth = 1;
  let innerSource: string | null = null;
  let nextIndex = startIndex + 1;

  if (open.rest !== '') {
    for (const token of scanDetailsTagsInLine(open.rest)) {
      depth += token.kind === 'open' ? 1 : -1;
      if (depth === 0) {
        innerSource = open.rest.slice(0, token.start);
        const trailing = open.rest.slice(token.end).trimStart();
        if (trailing.length > 0) {
          lines[startIndex] = trailing;
          nextIndex = startIndex;
        }
        break;
      }
    }
  }

  if (innerSource === null) {
    const innerLines: string[] = open.rest !== '' ? [open.rest] : [];
    let activeFence: FenceOpen | null = null;
    let closeIndex = -1;

    for (let j = startIndex + 1; j < lines.length; j += 1) {
      const line = lines[j]!;
      if (activeFence) {
        if (isFenceClose(line, activeFence)) {
          activeFence = null;
        }
        innerLines.push(line);
        continue;
      }
      const fence = parseFenceOpen(line);
      if (fence) {
        activeFence = fence;
        innerLines.push(line);
        continue;
      }

      let closed = false;
      for (const token of scanDetailsTagsInLine(line)) {
        depth += token.kind === 'open' ? 1 : -1;
        if (depth === 0) {
          const before = line.slice(0, token.start);
          if (before.length > 0) {
            innerLines.push(before);
          }
          const trailing = line.slice(token.end).trimStart();
          if (trailing.length > 0) {
            lines[j] = trailing;
            nextIndex = j;
          } else {
            nextIndex = j + 1;
          }
          closeIndex = j;
          closed = true;
          break;
        }
      }
      if (closed) {
        break;
      }

      innerLines.push(line);
    }

    if (closeIndex === -1) {
      return null;
    }
    innerSource = innerLines.join('\n');
  }

  let summaryText = 'Details';
  let bodySource = innerSource;
  const summaryMatch =
    /^\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>[ \t]*\n?/i.exec(
      innerSource,
    );
  if (summaryMatch) {
    const extracted = summaryMatch[1]!.trim().replace(/\s*\n\s*/g, ' ');
    if (extracted) {
      summaryText = extracted;
    }
    bodySource = innerSource.slice(summaryMatch[0].length);
  }

  const openAttr = open.isOpen ? ' open' : '';
  const summaryHtml = renderInline(summaryText);
  const bodyHtml = bodySource.trim() ? renderMarkdownUncached(bodySource) : '';
  const bodySection = bodyHtml
    ? `<div class="md-details-body">${bodyHtml}</div>`
    : '';
  return {
    html: `<details class="md-details"${openAttr}><summary class="md-details-summary">${summaryHtml}</summary>${bodySection}</details>`,
    nextIndex,
  };
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
