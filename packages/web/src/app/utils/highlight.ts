import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import php from 'highlight.js/lib/languages/php';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

const LANGUAGES = {
  bash,
  css,
  diff,
  go,
  java,
  javascript,
  json,
  markdown,
  php,
  python,
  rust,
  sql,
  typescript,
  xml,
  yaml,
} as const;

for (const [name, grammar] of Object.entries(LANGUAGES)) {
  hljs.registerLanguage(name, grammar);
}

const ALIASES: Readonly<Record<string, string>> = {
  sh: 'bash',
  shell: 'bash',
  zsh: 'bash',
  console: 'bash',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
  md: 'markdown',
  yml: 'yaml',
  py: 'python',
  rs: 'rust',
  kt: 'java',
  patch: 'diff',
};

export interface HighlightedCode {
  readonly html: string;
  readonly language: string;
}

const CACHE_LIMIT = 256;
const CACHE_CHAR_LIMIT = 512 * 1024;
const memo = new Map<string, HighlightedCode>();
let memoChars = 0;

function remember(key: string, value: HighlightedCode): HighlightedCode {
  memo.set(key, value);
  memoChars += key.length + value.html.length;
  while (memo.size > CACHE_LIMIT || memoChars > CACHE_CHAR_LIMIT) {
    const oldest = memo.keys().next().value;
    if (oldest === undefined) break;
    const evicted = memo.get(oldest);
    memo.delete(oldest);
    memoChars -= oldest.length + (evicted?.html.length ?? 0);
  }
  return value;
}

/**
 * Highlight a code block using highlight.js core. Results are bounded-LRU
 * memoized so streaming transcript re-renders only highlight the trailing block.
 */
export function highlightCode(text: string, lang?: string): HighlightedCode {
  const requested = (lang ?? '').trim().toLowerCase();
  const language = ALIASES[requested] ?? requested;
  const key = `${language}\u0000${text}`;
  const cached = memo.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const known = language.length > 0 && hljs.getLanguage(language) !== undefined;
  return remember(
    key,
    known
      ? {
          html: hljs.highlight(text, { language, ignoreIllegals: true }).value,
          language,
        }
      : { html: escapeCodeHtml(text), language: 'text' },
  );
}

export function escapeCodeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
