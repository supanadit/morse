import { connect, createServer, type Server, type Socket } from 'node:net';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ControlRequest, ControlResponse } from '@morse/protocol';

/**
 * Request line in, response line out, then EOF. Handlers answer with the
 * post-command status snapshot so callers never need a second query.
 */
export interface ControlHandlers {
  status(): ControlResponse;
  park(): Promise<ControlResponse>;
  resume(request: { host?: string; port?: number }): Promise<ControlResponse>;
  shutdown(options?: { force?: boolean }): Promise<ControlResponse>;
}

export interface ControlServer {
  path: string;
  close(): Promise<void>;
}

export interface ControlServerLogger {
  log(message: string): void;
  error(message: string): void;
}

const MAX_REQUEST_BYTES = 64 * 1024;
const CONNECTION_TIMEOUT_MS = 10_000;
const PROBE_TIMEOUT_MS = 500;

/**
 * Binds the daemon's control socket. Binding is the daemon's single-instance
 * lock: a live socket means a daemon already owns this data dir.
 */
export async function startControlServer(options: {
  path: string;
  handlers: ControlHandlers;
  logger: ControlServerLogger;
}): Promise<ControlServer> {
  const { path, handlers, logger } = options;
  const sockets = new Set<Socket>();

  const server = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    handleConnection(socket, handlers, logger);
  });

  await bindWithRecovery(server, path);
  if (process.platform !== 'win32') {
    try {
      chmodSync(path, 0o600);
    } catch {
      logger.error(`Could not restrict permissions on ${path}.`);
    }
  }

  return {
    path,
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) {
          socket.destroy();
        }
        sockets.clear();
        server.close(() => {
          if (process.platform !== 'win32') {
            rmSync(path, { force: true });
          }
          resolve();
        });
      }),
  };
}

async function bindWithRecovery(server: Server, path: string): Promise<void> {
  try {
    await listen(server, path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EADDRINUSE') {
      throw error;
    }
    // A leftover socket file from a crashed daemon is reclaimed; a live one is
    // another daemon, and that is a startup condition, not a failure to retry.
    if (await probeControlSocket(path)) {
      throw new Error(`Another Morse daemon already owns ${path}.`);
    }
    rmSync(path, { force: true });
    await listen(server, path);
  }
}

function listen(server: Server, path: string): Promise<void> {
  if (process.platform !== 'win32') {
    // Directory permissions, not a post-bind `chmod`, are what keep other local
    // users out of the socket: this channel can abort live agent turns.
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Best-effort on filesystems without POSIX modes.
    }
  }
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(path);
  });
}

async function probeControlSocket(path: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const socket = connect(path);
    const finish = (alive: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function handleConnection(
  socket: Socket,
  handlers: ControlHandlers,
  logger: ControlServerLogger,
): void {
  let buffer = '';
  let settled = false;

  const finish = (response: ControlResponse | null) => {
    if (settled) return;
    settled = true;
    if (response) {
      socket.end(`${JSON.stringify(response)}\n`);
      return;
    }
    socket.destroy();
  };

  socket.setEncoding('utf8');
  socket.setTimeout(CONNECTION_TIMEOUT_MS, () => finish(null));
  socket.on('error', () => finish(null));
  socket.on('data', (chunk: string) => {
    if (settled) return;
    buffer += chunk;
    const lineEnd = buffer.indexOf('\n');
    if (lineEnd === -1) {
      if (buffer.length > MAX_REQUEST_BYTES) {
        finish(failure(handlers, 'bad-request', 'Control request too large.'));
      }
      return;
    }
    if (lineEnd > MAX_REQUEST_BYTES) {
      finish(failure(handlers, 'bad-request', 'Control request too large.'));
      return;
    }
    const request = parseRequest(buffer.slice(0, lineEnd));
    if (!request) {
      finish(failure(handlers, 'bad-request', 'Malformed control request.'));
      return;
    }
    dispatch(request, handlers).then(finish, (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      logger.error(`Control command "${request.cmd}" failed: ${message}`);
      finish(failure(handlers, 'bad-request', message));
    });
  });
}

function dispatch(
  request: ControlRequest,
  handlers: ControlHandlers,
): Promise<ControlResponse> {
  switch (request.cmd) {
    case 'status':
      return Promise.resolve(handlers.status());
    case 'park':
      return handlers.park();
    case 'resume':
      return handlers.resume({ host: request.host, port: request.port });
    case 'shutdown':
      return handlers.shutdown({ force: request.force });
  }
}

function parseRequest(line: string): ControlRequest | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  switch (record['cmd']) {
    case 'status':
    case 'park':
      return { cmd: record['cmd'] };
    case 'resume': {
      const host = record['host'];
      const port = record['port'];
      if (host !== undefined && typeof host !== 'string') return null;
      if (port !== undefined && (typeof port !== 'number' || !Number.isInteger(port))) {
        return null;
      }
      return {
        cmd: 'resume',
        ...(host === undefined ? {} : { host }),
        ...(port === undefined ? {} : { port }),
      };
    }
    case 'shutdown':
      return record['force'] === true
        ? { cmd: 'shutdown', force: true }
        : { cmd: 'shutdown' };
    default:
      return null;
  }
}

function failure(
  handlers: ControlHandlers,
  code: NonNullable<ControlResponse['code']>,
  message: string,
): ControlResponse {
  return { ok: false, code, message, status: handlers.status().status };
}
