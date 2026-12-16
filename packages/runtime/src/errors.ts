export type RuntimeErrorCode =
  | 'BAD_REQUEST'
  | 'NOT_FOUND'
  | 'UNAUTHORIZED'
  | 'BAD_GATEWAY';

export class RuntimeError extends Error {
  readonly code: RuntimeErrorCode;

  constructor(code: RuntimeErrorCode, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}

export class BadRequestError extends RuntimeError {
  constructor(message: string) {
    super('BAD_REQUEST', message);
  }
}

export class NotFoundError extends RuntimeError {
  constructor(message: string) {
    super('NOT_FOUND', message);
  }
}

export class UnauthorizedError extends RuntimeError {
  constructor(message: string) {
    super('UNAUTHORIZED', message);
  }
}

export class BadGatewayError extends RuntimeError {
  constructor(message: string) {
    super('BAD_GATEWAY', message);
  }
}

export interface RuntimeLogger {
  log?(message: string): void;
  warn(message: string): void;
  error?(message: string): void;
  debug?(message: string): void;
}

export const defaultRuntimeLogger: RuntimeLogger = {
  log: (message) => console.log(`[morse] ${message}`),
  warn: (message) => console.warn(`[morse] ${message}`),
  error: (message) => console.error(`[morse] ${message}`),
  debug: (message) => console.debug(`[morse] ${message}`),
};

export interface RuntimeEvent<T = unknown> {
  type: string;
  data: T;
}

export class EventChannel<T = RuntimeEvent> {
  private readonly listeners = new Set<(event: T) => void>();

  next(event: T): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  subscribe(listener: (event: T) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  complete(): void {
    this.listeners.clear();
  }
}
