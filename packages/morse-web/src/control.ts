import { connect } from 'node:net';
import type { ControlRequest, ControlResponse } from '@morse/protocol';

const DEFAULT_TIMEOUT_MS = 2_500;

/**
 * One request line, one response line, EOF. Returns `null` when the daemon is
 * gone, parked without a listener, or too slow to answer — every caller treats
 * that as "no daemon" and falls back to the state file or a cold start.
 */
export function askDaemon(
  controlPath: string,
  request: ControlRequest,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ControlResponse | null> {
  return new Promise<ControlResponse | null>((resolve) => {
    let settled = false;
    let buffer = '';
    const socket = connect(controlPath);

    const finish = (response: ControlResponse | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(response);
    };

    socket.setEncoding('utf8');
    socket.setTimeout(timeoutMs, () => finish(null));
    socket.once('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const lineEnd = buffer.indexOf('\n');
      if (lineEnd === -1) return;
      try {
        finish(JSON.parse(buffer.slice(0, lineEnd)) as ControlResponse);
      } catch {
        finish(null);
      }
    });
    socket.once('error', () => finish(null));
    socket.once('end', () => finish(null));
  });
}
