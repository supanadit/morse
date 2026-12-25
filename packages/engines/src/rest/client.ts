import type { RestClientOptions, RestSseEvent } from './types.js';

const DEFAULT_TIMEOUT_MS = 60_000;

export class RestRequestError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
    message: string,
    readonly body?: unknown,
  ) {
    super(message);
    this.name = 'RestRequestError';
  }
}

/**
 * Lightweight HTTP JSON + Server-Sent Events (SSE) client for REST-backed
 * engines (such as `opencode serve`).
 */
export class RestClient {
  private readonly baseUrl: string;
  private readonly apiPrefix: string;
  private readonly headers: Record<string, string>;
  private readonly timeoutMs: number;
  private streamAbort?: AbortController;

  constructor(options: RestClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiPrefix = (options.apiPrefix ?? '').replace(/\/+$/, '');
    this.headers = { ...(options.headers ?? {}) };
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async get<T>(
    path: string,
    query?: Record<string, string | undefined>,
  ): Promise<T> {
    const raw = await this.raw('GET', path, query);
    return unwrapEnvelope<T>(raw);
  }

  async post<T>(
    path: string,
    body?: unknown,
    query?: Record<string, string | undefined>,
  ): Promise<T | undefined> {
    const raw = await this.raw('POST', path, query, body ?? {});
    if (raw === undefined || raw === null) {
      return undefined;
    }
    return unwrapEnvelope<T>(raw);
  }

  async delete(
    path: string,
    query?: Record<string, string | undefined>,
    body?: unknown,
  ): Promise<void> {
    await this.raw('DELETE', path, query, body);
  }

  async raw(
    method: 'GET' | 'POST' | 'DELETE',
    path: string,
    query?: Record<string, string | undefined>,
    body?: unknown,
  ): Promise<unknown> {
    const url = this.buildUrl(path, query);
    let response: Response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          ...this.headers,
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error: unknown) {
      throw new RestRequestError(
        0,
        path,
        `REST request ${method} ${path} failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    const text = await response.text().catch(() => '');
    const parsed = parseJson(text);
    if (!response.ok) {
      throw new RestRequestError(
        response.status,
        path,
        describeError(method, path, response.status, parsed),
        parsed,
      );
    }
    return parsed;
  }

  /**
   * Opens an SSE subscription at `path` and dispatches parsed JSON events
   * until `closeEventStream()` is called.
   */
  async connectEventStream(
    path: string,
    onEvent: (event: RestSseEvent) => void,
    onError?: (error: Error) => void,
  ): Promise<void> {
    this.closeEventStream();
    const controller = new AbortController();
    this.streamAbort = controller;

    const response = await fetch(this.buildUrl(path), {
      method: 'GET',
      headers: {
        ...this.headers,
        Accept: 'text/event-stream',
      },
      signal: controller.signal,
    });

    if (!response.ok || !response.body) {
      throw new RestRequestError(
        response.status,
        path,
        `SSE stream ${path} failed with HTTP ${response.status}`,
      );
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    void (async () => {
      let buffer = '';
      let dataLines: string[] = [];
      let eventName: string | undefined;

      const flushFrame = (): void => {
        if (dataLines.length === 0) {
          eventName = undefined;
          return;
        }
        const rawData = dataLines.join('\n').trim();
        const currentEvent = eventName;
        dataLines = [];
        eventName = undefined;
        if (!rawData) return;

        const parsed = parseJson(rawData);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return;
        }
        const rec = parsed as Record<string, unknown>;
        const type =
          typeof rec['type'] === 'string'
            ? rec['type']
            : currentEvent ?? 'message';
        const payload =
          (isRecord(rec['data']) ? rec['data'] : undefined) ??
          (isRecord(rec['properties']) ? rec['properties'] : undefined) ??
          rec;
        onEvent({ type, data: payload });
      };

      try {
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let idx = buffer.indexOf('\n');
          while (idx !== -1) {
            const line = buffer.slice(0, idx).replace(/\r$/, '');
            buffer = buffer.slice(idx + 1);
            idx = buffer.indexOf('\n');

            if (line === '') {
              flushFrame();
              continue;
            }
            if (line.startsWith(':')) {
              continue;
            }
            if (line.startsWith('event:')) {
              eventName = line.slice('event:'.length).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice('data:'.length).trimStart());
            }
          }
        }
        flushFrame();
      } catch (error: unknown) {
        if (!controller.signal.aborted) {
          onError?.(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
      } finally {
        reader.releaseLock();
      }
    })();
  }

  closeEventStream(): void {
    this.streamAbort?.abort();
    this.streamAbort = undefined;
  }

  private buildUrl(
    path: string,
    query?: Record<string, string | undefined>,
  ): string {
    const normalizedPath = path.startsWith('/') ? path : `/${path}`;
    const url = new URL(`${this.baseUrl}${this.apiPrefix}${normalizedPath}`);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) {
          url.searchParams.set(k, v);
        }
      }
    }
    return url.toString();
  }
}

function unwrapEnvelope<T>(raw: unknown): T {
  if (isRecord(raw) && 'data' in raw) {
    return raw['data'] as T;
  }
  return raw as T;
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return trimmed;
  }
}

function describeError(
  method: string,
  path: string,
  status: number,
  body: unknown,
): string {
  if (isRecord(body)) {
    const msg =
      (typeof body['error'] === 'string' && body['error']) ||
      (typeof body['message'] === 'string' && body['message']) ||
      (isRecord(body['error']) &&
        typeof body['error']['message'] === 'string' &&
        body['error']['message']);
    if (msg) {
      return `${method} ${path} (${status}): ${msg}`;
    }
  }
  if (typeof body === 'string' && body.trim()) {
    return `${method} ${path} (${status}): ${body.trim()}`;
  }
  return `${method} ${path} failed with HTTP ${status}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
