import { fileExtension } from './file-tree';

/**
 * Unified model for code ranges highlighted/pinned from the code viewer or diff
 * view, along with optional Markdown annotation notes.
 */

export interface CodePin {
  readonly id: string;
  readonly sessionId: string;
  readonly cwd: string;
  /** Project-relative POSIX file path. */
  readonly path: string;
  readonly startLine: number;
  readonly endLine?: number;
  readonly startColumn?: number;
  readonly endColumn?: number;
  readonly text?: string;
  readonly note?: string;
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
  const endLine = pin.endLine ?? pin.startLine;
  if (endLine !== pin.startLine) {
    return `L${pin.startLine}-${endLine}`;
  }
  if (pin.startColumn !== undefined && pin.endColumn !== undefined) {
    return `L${pin.startLine}:${pin.startColumn}-${pin.endColumn}`;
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
  const label = pinRangeLabel(pin);
  const header = `@${pin.path} (${label})`;
  const parts: string[] = [header];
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
  return parts.join('\n');
}

function safeBacktickFence(text: string): string {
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

export function sortPins(pins: readonly CodePin[]): CodePin[] {
  return [...pins].sort(
    (a, b) => a.startLine - b.startLine || a.id.localeCompare(b.id),
  );
}

export interface LineRange {
  readonly startLine: number;
  readonly endLine?: number;
}

/**
 * Parse a `line` or `start-end` fragment (e.g. `42`, `L10`, `1429-1436`,
 * `L10-L25`) from a markdown `file://` chip.
 */
export function parseLineRangeFragment(
  fragment: string | undefined,
): LineRange | undefined {
  if (!fragment) return undefined;
  const match = /^L?(\d+)(?:\s*-\s*L?(\d+))?$/i.exec(fragment.trim());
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
