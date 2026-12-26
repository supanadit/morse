import { fileExtension } from '@shared/utils/file-tree';

/**
 * Unified model for code ranges highlighted/pinned from the code viewer or diff
 * view, along with optional Markdown annotation notes.
 */

export type PinTargetKind = 'code' | 'file' | 'dir';

export interface CodePin {
  readonly id: string;
  readonly sessionId: string;
  readonly cwd: string;
  /** Project-relative POSIX file or directory path. */
  readonly path: string;
  /** Target kind; omitted or `'code'` means a pinned line/column range. */
  readonly kind?: PinTargetKind;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly text?: string;
  readonly note?: string;
}

export interface CodeRangePin extends CodePin {
  readonly startLine: number;
}

export function isCodeRangePin(pin: CodePin): pin is CodeRangePin {
  return (
    (pin.kind === undefined || pin.kind === 'code') &&
    typeof pin.startLine === 'number'
  );
}

export function isPathPin(pin: Pick<CodePin, 'kind' | 'startLine'>): boolean {
  return pin.kind === 'file' || pin.kind === 'dir' || pin.startLine === undefined;
}

export interface PinRangeRequest {
  readonly startLine: number;
  readonly endLine?: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly characters?: number;
  readonly text?: string;
}

export function pinRangeLabel(
  pin: Pick<CodePin, 'startLine' | 'endLine' | 'startColumn' | 'endColumn'>,
): string {
  if (pin.startLine === undefined) {
    return '';
  }
  const endLine = pin.endLine ?? pin.startLine;
  const sc = pin.startColumn;
  const ec = pin.endColumn;
  if (endLine !== pin.startLine) {
    if (sc !== undefined && ec !== undefined) {
      return `L${pin.startLine}:${sc}-L${endLine}:${ec}`;
    }
    return `L${pin.startLine}-${endLine}`;
  }
  if (sc !== undefined && ec !== undefined) {
    return `L${pin.startLine}:${sc}-${ec}`;
  }
  return `L${pin.startLine}`;
}

export function noteFirstLineLabel(note: string | undefined): string {
  const firstLine = (note ?? '')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return 'Notes';
  }
  const plain = firstLine
    .replace(/^#+\s*/, '')
    .replace(/^[-*>]\s*/, '')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain || 'Notes';
}

export function formatPinBlock(pin: CodePin): string {
  const pathPin = isPathPin(pin);
  const label = pathPin ? '' : pinRangeLabel(pin);
  const attrList = [`path="${escapeXmlAttr(pin.path)}"`];
  if (pathPin) {
    attrList.push(`kind="${pin.kind === 'dir' ? 'dir' : 'file'}"`);
  } else if (label) {
    attrList.push(`range="${escapeXmlAttr(label)}"`);
  }
  const attrs = attrList.join(' ');
  const parts: string[] = [];
  if (pin.text && pin.text.trim().length > 0) {
    const body = pin.text.trimEnd();
    const fence = safeBacktickFence(body);
    const lang = fileExtension(pin.path);
    parts.push(`${fence}${lang}\n${body}\n${fence}`);
  }
  if (pin.note && pin.note.trim().length > 0) {
    const note = pin.note.trim();
    const startsBlock =
      note.includes('\n') ||
      /^(?:`{3,}|~{3,}|#{1,6}\s|>\s?|[-*+]\s|\d+\.\s|\|)/.test(note);
    parts.push(startsBlock ? `Note:\n${note}` : `Note: ${note}`);
  }
  if (parts.length === 0) {
    return `<attached_pin ${attrs} />`;
  }
  return `<attached_pin ${attrs}>\n${parts.join('\n')}\n</attached_pin>`;
}

export function safeBacktickFence(text: string): string {
  let maxRun = 0;
  const re = /`{3,}/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match[0].length > maxRun) {
      maxRun = match[0].length;
    }
  }
  return '`'.repeat(Math.max(3, maxRun + 1));
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function sortPins<T extends CodePin>(pins: readonly T[]): T[] {
  return [...pins].sort(
    (a, b) =>
      (a.startLine ?? 0) - (b.startLine ?? 0) ||
      a.id.localeCompare(b.id, undefined, { numeric: true }),
  );
}

export interface LineRange {
  readonly startLine: number;
  readonly endLine?: number;
}

/**
 * Parse a `line` or `start-end` fragment (e.g. `42`, `L10`, `1429-1436`,
 * `L10-L25`, `L120:1-275`, or `L10:2-L26:45`) into a line range.
 */
export function parseLineRangeFragment(
  fragment: string | undefined,
): LineRange | undefined {
  if (!fragment) return undefined;
  const trimmed = fragment.trim();
  const fullMatch = /^L?(\d+):\d+\s*-\s*L?(\d+):\d+$/i.exec(trimmed);
  if (fullMatch) {
    const start = Number(fullMatch[1]);
    const end = Number(fullMatch[2]);
    if (!Number.isFinite(start) || start < 1) return undefined;
    if (!Number.isFinite(end) || end < 1) return { startLine: start };
    const low = Math.min(start, end);
    const high = Math.max(start, end);
    return high === low ? { startLine: low } : { startLine: low, endLine: high };
  }
  const colMatch = /^L?(\d+):\d+-\d+$/i.exec(trimmed);
  if (colMatch) {
    const start = Number(colMatch[1]);
    return Number.isFinite(start) && start >= 1
      ? { startLine: start }
      : undefined;
  }
  const match = /^L?(\d+)(?:\s*-\s*L?(\d+))?$/i.exec(trimmed);
  if (!match) return undefined;
  const start = Number(match[1]);
  if (!Number.isFinite(start) || start < 1) return undefined;
  if (!match[2]) {
    return { startLine: start };
  }
  const end = Number(match[2]);
  if (!Number.isFinite(end) || end < 1) {
    return { startLine: start };
  }
  const low = Math.min(start, end);
  const high = Math.max(start, end);
  return high === low ? { startLine: low } : { startLine: low, endLine: high };
}

/**
 * Parse a `line` / `lineStart-lineEnd` fragment from a markdown `file://` chip.
 */
export function parseLineFragment(
  fragment: string | undefined,
): number | undefined {
  return parseLineRangeFragment(fragment)?.startLine;
}
