import type { DomSanitizer, SafeHtml } from '@angular/platform-browser';
import type {
  WorkspaceFilePreview,
  WorkspaceSearchResult,
} from '@morse/protocol';
import { languageLabelForPath } from '@shared/utils/file-tree';
import {
  compilePreviewRegExp,
  findPreviewRanges,
  injectMarksIntoHighlightedHtml,
} from '@features/search/utils/find-in-files';
import { highlightCode } from '@shared/utils/highlight';

export interface PreviewLine {
  lineNumber: number;
  html: SafeHtml;
  isActive: boolean;
  hasMatch: boolean;
}

export interface SearchPreviewMeta {
  lines: PreviewLine[];
  startLine: number;
  truncatedNotice: boolean;
}

export interface PreviewQueryFlags {
  matchCase: boolean;
  wholeWord: boolean;
  regex: boolean;
}

/**
 * Builds syntax-highlighted, match-marked preview lines centered around the
 * active search hit while keeping large files bounded.
 */
export function buildSearchPreviewMeta(
  file: WorkspaceFilePreview | null,
  active: WorkspaceSearchResult | undefined,
  query: string,
  flags: PreviewQueryFlags,
  sanitizer: DomSanitizer,
  maxPreviewLines: number,
  previewRadius: number,
): SearchPreviewMeta {
  if (!file || !active || file.binary) {
    return { lines: [], startLine: 1, truncatedNotice: false };
  }
  const allLines = file.content.split('\n');
  const total = allLines.length;
  const focusIdx = Math.max(0, Math.min(total - 1, active.line - 1));
  let startIdx = 0;
  let endIdx = total;
  let truncatedNotice = file.truncated;
  if (total > maxPreviewLines) {
    startIdx = Math.max(0, focusIdx - previewRadius);
    endIdx = Math.min(total, startIdx + maxPreviewLines);
    startIdx = Math.max(0, endIdx - maxPreviewLines);
    truncatedNotice = true;
  }

  const slice = allLines
    .slice(startIdx, endIdx)
    .map((raw) => (raw.endsWith('\r') ? raw.slice(0, -1) : raw));
  const lang = languageLabelForPath(file.path);
  const highlighted = highlightCode(slice.join('\n'), lang).html;
  const htmlLines = splitHighlightedLines(highlighted);

  const matcher = compilePreviewRegExp(query, flags);

  const lines: PreviewLine[] = slice.map((rawText, offset) => {
    const lineNumber = startIdx + offset + 1;
    const lineHtml = htmlLines[offset] ?? '';
    const ranges = findPreviewRanges(rawText, matcher);
    const decorated =
      ranges.length > 0
        ? injectMarksIntoHighlightedHtml(lineHtml, ranges, 'fif-match')
        : lineHtml;
    return {
      lineNumber,
      html: sanitizer.bypassSecurityTrustHtml(decorated || ' '),
      isActive: lineNumber === active.line,
      hasMatch: ranges.length > 0,
    };
  });

  return { lines, startLine: startIdx + 1, truncatedNotice };
}

/**
 * Split highlight.js HTML across newlines while closing and reopening any
 * open `<span>` tags so each line is self-contained valid HTML.
 */
export function splitHighlightedLines(html: string): string[] {
  const lines: string[] = [];
  const openTags: string[] = [];
  let current = '';
  let i = 0;

  while (i < html.length) {
    const ch = html[i]!;
    if (ch === '\n') {
      current += openTags
        .slice()
        .reverse()
        .map(() => '</span>')
        .join('');
      lines.push(current);
      current = openTags.join('');
      i += 1;
      continue;
    }
    if (ch === '<') {
      const close = html.indexOf('>', i);
      if (close === -1) {
        current += html.slice(i);
        break;
      }
      const tag = html.slice(i, close + 1);
      if (tag.startsWith('</span')) {
        openTags.pop();
      } else if (tag.startsWith('<span')) {
        openTags.push(tag);
      }
      current += tag;
      i = close + 1;
      continue;
    }
    current += ch;
    i += 1;
  }

  current += openTags
    .slice()
    .reverse()
    .map(() => '</span>')
    .join('');
  lines.push(current);
  return lines;
}
