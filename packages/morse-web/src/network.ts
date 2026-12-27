import { createServer } from 'node:net';
import { networkInterfaces } from 'node:os';
import { DEFAULT_PORT } from './args.js';

export const HEALTH_PATH = '/api/health';
export const SHUTDOWN_PATH = '/api/internal/shutdown';

export function probeHostFor(host: string): string {
  if (host === '0.0.0.0' || host === '::' || host === '') {
    return '127.0.0.1';
  }
  return host;
}

export function formatUrl(host: string, port: number): string {
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
  return `http://${displayHost}:${port}`;
}

export function listLanUrls(port: number): string[] {
  const nets = networkInterfaces();
  const urls: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        urls.push(`http://${entry.address}:${port}`);
      }
    }
  }
  return urls;
}

export async function isPortFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

export async function resolvePort(
  host: string,
  requestedPort: number | undefined,
  envPort: number | undefined,
  defaultPort = DEFAULT_PORT,
): Promise<number> {
  if (requestedPort !== undefined) {
    if (!(await isPortFree(host, requestedPort))) {
      throw new Error(`Port ${requestedPort} on ${host} is already in use.`);
    }
    return requestedPort;
  }
  if (envPort !== undefined) {
    if (!(await isPortFree(host, envPort))) {
      throw new Error(`Port ${envPort} (MORSE_PORT) on ${host} is already in use.`);
    }
    return envPort;
  }
  for (let candidate = defaultPort; candidate < defaultPort + 50; candidate += 1) {
    if (await isPortFree(host, candidate)) {
      return candidate;
    }
  }
  throw new Error(`Could not find a free port starting at ${defaultPort}.`);
}

export async function probeHealth(
  host: string,
  port: number,
  expectedInstance?: string,
): Promise<boolean> {
  const url = `http://${probeHostFor(host)}:${port}${HEALTH_PATH}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: boolean; instance?: string };
    if (body.ok !== true) return false;
    if (expectedInstance && body.instance !== expectedInstance) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function requestShutdown(
  host: string,
  port: number,
  instance?: string,
): Promise<boolean> {
  if (!instance) return false;
  const url = `http://${probeHostFor(host)}:${port}${SHUTDOWN_PATH}`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'x-morse-instance': instance },
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
