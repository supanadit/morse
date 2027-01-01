import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';

export function tailLog(logFile: string, lines = 25): string {
  try {
    if (!existsSync(logFile)) return '';
    const content = readFileSync(logFile, 'utf8');
    return content.split('\n').slice(-lines).join('\n').trim();
  } catch {
    return '';
  }
}

export interface AppendedChunk {
  /** UTF-8 decoded bytes appended since the previous offset. */
  chunk: string;
  /** New byte offset after reading. */
  nextOffset: number;
}

/**
 * Reads only the newly appended byte range from a log file, avoiding both
 * full-file re-reads and UTF-16 character vs. UTF-8 byte offset drift.
 * Automatically resets to offset 0 if the file was truncated or rotated.
 */
export function readAppendedBytes(
  logFile: string,
  previousOffset: number,
): AppendedChunk {
  const size = statSync(logFile).size;
  const start = size < previousOffset ? 0 : previousOffset;
  if (size <= start) {
    return { chunk: '', nextOffset: size };
  }

  const length = size - start;
  const buffer = Buffer.allocUnsafe(length);
  const fd = openSync(logFile, 'r');
  try {
    const bytesRead = readSync(fd, buffer, 0, length, start);
    return {
      chunk: buffer.subarray(0, bytesRead).toString('utf8'),
      nextOffset: start + bytesRead,
    };
  } finally {
    closeSync(fd);
  }
}
