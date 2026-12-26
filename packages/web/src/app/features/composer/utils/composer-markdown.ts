import { parseComposerCodeBlocks } from './composer-code-blocks';

/**
 * Metric-preserving live Markdown syntax highlighter for the composer textarea mirror.
 *
 * CRITICAL INVARIANT: Every source character must remain intact in the rendered text
 * (no characters added/removed, no font-size/padding changes) so the transparent
 * <textarea> caret and selection stay pixel-aligned with the highlighted mirror.
 */

const SHELL_KEYWORDS = new Set([
  'echo',
  'cd',
  'ls',
  'cat',
  'grep',
  'awk',
  'sed',
  'find',
  'curl',
  'wget',
  'git',
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'node',
  'python',
  'python3',
  'docker',
  'kubectl',
  'ssh',
  'scp',
  'export',
  'source',
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'for',
  'in',
  'do',
  'done',
  'while',
  'case',
  'esac',
  'function',
  'return',
  'exit',
  'sudo',
  'rm',
  'cp',
  'mv',
  'mkdir',
  'chmod',
  'chown',
  'tar',
  'jq',
]);

const CODE_KEYWORDS = new Set([
  'const',
  'let',
  'var',
  'function',
  'return',
  'if',
  'else',
  'for',
  'while',
  'switch',
  'case',
  'break',
  'continue',
  'default',
  'import',
  'export',
  'from',
  'as',
  'type',
  'interface',
  'class',
  'extends',
  'implements',
  'new',
  'async',
  'await',
  'try',
  'catch',
  'finally',
  'throw',
  'true',
  'false',
  'null',
  'undefined',
  'def',
  'elif',
  'pass',
  'None',
  'True',
  'False',
  'func',
  'package',
  'struct',
  'defer',
  'go',
  'select',
  'SELECT',
  'FROM',
  'WHERE',
  'INSERT',
  'UPDATE',
  'DELETE',
  'JOIN',
  'ORDER',
  'GROUP',
  'BY',
]);

export function highlightComposerMarkdown(source: string): string {
  if (!source) {
    return '';
  }

  const closedByOpenLine = new Map<number, number>();
  const closedByCloseLine = new Map<number, number>();
  for (const block of parseComposerCodeBlocks(source)) {
    closedByOpenLine.set(block.openLineIndex, block.index);
    closedByCloseLine.set(block.closeLineIndex, block.index);
  }

  const lines = source.split('\n');
  const out: string[] = [];
  let inFence = false;
  let fenceChar: '`' | '~' = '`';
  let fenceLen = 0;
  let fenceLang = '';

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line);

    if (fenceMatch) {
      const indent = escapeHtml(fenceMatch[1] ?? '');
      const rawTicks = fenceMatch[2] ?? '';
      const rawInfo = fenceMatch[3] ?? '';
      const ticks = escapeHtml(rawTicks);
      const info = escapeHtml(rawInfo);
      const ch = rawTicks[0] as '`' | '~';
      if (!inFence) {
        if (ch !== '`' || !rawInfo.includes('`')) {
          inFence = true;
          fenceChar = ch;
          fenceLen = rawTicks.length;
          fenceLang = rawInfo.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
          const blockIdx = closedByOpenLine.get(i);
          const idxAttr =
            blockIdx !== undefined ? ` data-code-block-index="${blockIdx}"` : '';
          out.push(
            `<span class="cm-fence-line cm-fence-open"${idxAttr}>${indent}<span class="cm-fence-mark">${ticks}</span><span class="cm-fence-lang">${info}</span></span>`,
          );
          continue;
        }
      } else if (
        ch === fenceChar &&
        rawTicks.length >= fenceLen &&
        rawInfo.trim().length === 0
      ) {
        inFence = false;
        fenceLen = 0;
        fenceLang = '';
        const closeIdx = closedByCloseLine.get(i);
        const closeAttr =
          closeIdx !== undefined ? ` data-code-block-close="${closeIdx}"` : '';
        out.push(
          `<span class="cm-fence-line cm-fence-close"${closeAttr}>${indent}<span class="cm-fence-mark">${ticks}</span>${info}</span>`,
        );
        continue;
      }
    }

    if (inFence) {
      out.push(
        `<span class="cm-code-line">${highlightCodeLine(line, fenceLang)}</span>`,
      );
      continue;
    }

    out.push(highlightProseLine(line, i === 0));
  }

  // A trailing newline in a textarea creates a visible blank line; mirror it.
  if (source.endsWith('\n')) {
    out[out.length - 1] = `${out[out.length - 1] ?? ''}&#8203;`;
  }

  return out.join('\n');
}

function highlightCodeLine(line: string, lang: string): string {
  if (!line) return '';
  const isShell =
    lang === 'sh' ||
    lang === 'bash' ||
    lang === 'zsh' ||
    lang === 'shell' ||
    lang === 'console';
  const keywords = isShell ? SHELL_KEYWORDS : CODE_KEYWORDS;

  // Tokenize comments, strings, numbers, identifiers, and other text while keeping 100% chars.
  const tokenRegex =
    /(\/\/.*$|#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Za-z_][A-Za-z0-9_-]*\b)/g;

  let result = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let isFirstWord = true;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      result += escapeHtml(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    const escaped = escapeHtml(token);

    if (token.startsWith('//') || (isShell && token.startsWith('#'))) {
      result += `<span class="cm-tok-comment">${escaped}</span>`;
    } else if (
      token.startsWith('"') ||
      token.startsWith("'") ||
      token.startsWith('`')
    ) {
      result += `<span class="cm-tok-string">${escaped}</span>`;
    } else if (/^\d/.test(token)) {
      result += `<span class="cm-tok-number">${escaped}</span>`;
    } else if (keywords.has(token) || (isShell && isFirstWord && !token.startsWith('-'))) {
      result += `<span class="cm-tok-keyword">${escaped}</span>`;
    } else {
      result += escaped;
    }

    isFirstWord = false;
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    result += escapeHtml(line.slice(lastIndex));
  }
  return result;
}

function highlightProseLine(line: string, isFirstLine: boolean): string {
  if (!line) return '';

  // Leading slash command on first line (e.g., /compact)
  if (isFirstLine) {
    const cmdMatch = /^(\/[a-zA-Z0-9_-]+)(.*)$/.exec(line);
    if (cmdMatch) {
      return `<span class="cm-command">${escapeHtml(cmdMatch[1]!)}</span>${highlightInline(cmdMatch[2] ?? '')}`;
    }
  }

  // Heading: # Title
  const headingMatch = /^(\s*)(#{1,6})(\s+)(.*)$/.exec(line);
  if (headingMatch) {
    const indent = escapeHtml(headingMatch[1] ?? '');
    const hashes = escapeHtml(headingMatch[2] ?? '');
    const space = escapeHtml(headingMatch[3] ?? '');
    const rest = highlightInline(headingMatch[4] ?? '');
    return `${indent}<span class="cm-heading"><span class="cm-punct">${hashes}</span>${space}${rest}</span>`;
  }

  // Blockquote: > text
  const quoteMatch = /^(\s*)(>+)(\s?)(.*)$/.exec(line);
  if (quoteMatch) {
    const indent = escapeHtml(quoteMatch[1] ?? '');
    const marker = escapeHtml(quoteMatch[2] ?? '');
    const space = escapeHtml(quoteMatch[3] ?? '');
    const rest = highlightInline(quoteMatch[4] ?? '');
    return `${indent}<span class="cm-quote"><span class="cm-punct">${marker}</span>${space}${rest}</span>`;
  }

  // Unordered or ordered list item
  const listMatch = /^(\s*)([-*+]|\d+\.)(\s+)(.*)$/.exec(line);
  if (listMatch) {
    const indent = escapeHtml(listMatch[1] ?? '');
    const marker = escapeHtml(listMatch[2] ?? '');
    const space = escapeHtml(listMatch[3] ?? '');
    const rest = highlightInline(listMatch[4] ?? '');
    return `${indent}<span class="cm-list-marker">${marker}</span>${space}${rest}`;
  }

  return highlightInline(line);
}

function highlightInline(text: string): string {
  if (!text) return '';

  // Single-pass tokenizer for inline code, bold, italic, strike, links, and @mentions.
  const regex =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\n]+\)|(?<![A-Za-z0-9_])@(?:"[^"\n]+"|[A-Za-z0-9_./~-]+(?::\d+(?:-\d+)?)?))/g;

  let result = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      result += escapeHtml(text.slice(lastIndex, match.index));
    }
    const token = match[0];

    if (token.startsWith('`') && token.endsWith('`')) {
      const inner = escapeHtml(token.slice(1, -1));
      result += `<span class="cm-inline-code"><span class="cm-punct">\`</span>${inner}<span class="cm-punct">\`</span></span>`;
    } else if (token.startsWith('**') && token.endsWith('**')) {
      const inner = escapeHtml(token.slice(2, -2));
      result += `<span class="cm-bold"><span class="cm-punct">**</span>${inner}<span class="cm-punct">**</span></span>`;
    } else if (token.startsWith('~~') && token.endsWith('~~')) {
      const inner = escapeHtml(token.slice(2, -2));
      result += `<span class="cm-strike"><span class="cm-punct">~~</span>${inner}<span class="cm-punct">~~</span></span>`;
    } else if (token.startsWith('*') && token.endsWith('*')) {
      const inner = escapeHtml(token.slice(1, -1));
      result += `<span class="cm-italic"><span class="cm-punct">*</span>${inner}<span class="cm-punct">*</span></span>`;
    } else if (token.startsWith('[')) {
      result += `<span class="cm-link">${escapeHtml(token)}</span>`;
    } else if (token.startsWith('@')) {
      result += `<span class="cm-mention">${escapeHtml(token)}</span>`;
    } else {
      result += escapeHtml(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    result += escapeHtml(text.slice(lastIndex));
  }
  return result;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
