import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import {
  type MorseLogger,
  silentLogger,
  AgentProtocolError,
  AgentUnavailableError,
} from '@morse/system';

export type Payload = Record<string, unknown>;
export function object(value: unknown): Payload {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AgentProtocolError('Invalid Codex object');
  return value as Payload;
}
export class Frames {
  private decoder = new StringDecoder('utf8');
  private tail = '';
  push(chunk: Buffer): Payload[] {
    const lines = (this.tail + this.decoder.write(chunk)).split('\n');
    this.tail = lines.pop() ?? '';
    if (this.tail.length > 32 * 1024 * 1024 || lines.some((line) => line.length > 32 * 1024 * 1024))
      throw new AgentProtocolError('Oversized Codex frame');
    return lines.filter(Boolean).map((line) => object(JSON.parse(line.replace(/\r$/, ''))));
  }
}
type Pending = (result: Payload, error?: Error) => void;
type Peer = ChildProcessWithoutNullStreams;
export type Handler = (method: string, params: Payload, reply?: (result: Payload) => void) => void;

export class CodexRpc {
  supportsFork = false;
  private seq = 0;
  private errors = 0;
  private pending = new Map<number, Pending>();
  private ready?: Promise<Peer>;
  private child?: Peer;
  private terminating?: Peer;
  private closing?: Promise<void>;
  private closed: Promise<void> = Promise.resolve();
  readonly listeners = new Map<string, Handler>();
  constructor(
    private readonly spawn: () => Peer,
    private readonly timeout = 30000,
    private readonly logger: MorseLogger = silentLogger,
    private readonly graceMs = 3000,
  ) {}
  async call(method: string, params: Payload = {}) {
    if (this.closing) throw new AgentUnavailableError('Codex stopped');
    const peer = await (this.ready ??= this.start().catch((error) => {
      this.ready = undefined;
      throw error;
    }));
    return this.request(peer, method, params);
  }
  private async start() {
    const started = Date.now();
    const peer = this.spawn();
    this.errors = 0;
    const initialSeq = this.seq;
    this.logger.debug('Codex spawn', { engine: 'codex', activeChildren: 1 });
    this.child = peer;
    const frames = new Frames();
    peer.stderr.resume();
    this.closed = new Promise<void>((resolve) => {
      // A descendant can hold inherited pipes after the owned peer exits.
      // Drain normal output, but never wait indefinitely for a foreign writer.
      let drain: NodeJS.Timeout | undefined;
      const release = () => {
        peer.stdin.destroy();
        peer.stdout.destroy();
        peer.stderr.destroy();
      };
      peer.once('exit', () => {
        if (peer.killed) release();
        else drain = setTimeout(release, this.graceMs);
      });
      peer.once('close', () => {
        clearTimeout(drain);
        resolve();
        if (peer !== this.child) return;
        this.supportsFork = false;
        this.child = undefined;
        this.terminating = undefined;
        this.ready = undefined;
        this.fail(new AgentUnavailableError('Codex app-server exited'));
        this.logger.debug('Codex exit', {
          engine: 'codex',
          activeChildren: 0,
          requests: this.seq - initialSeq,
          errors: this.errors,
        });
        for (const notify of this.listeners.values()) notify('disconnected', {});
        this.listeners.clear();
      });
    });
    const broken = () => {
      if (peer === this.child) {
        this.fail(new AgentUnavailableError('Codex transport failed'));
        void this.terminate(peer);
      }
    };
    peer.on('error', broken);
    peer.stdin.on('error', broken);
    peer.stdout.on('error', broken);
    peer.stdout.on('data', (chunk: Buffer) => {
      if (peer !== this.child) return;
      try {
        for (const frame of frames.push(chunk)) this.receive(peer, frame);
      } catch {
        broken();
      }
    });
    try {
      const initialized = await this.request(peer, 'initialize', {
        clientInfo: { name: 'morse', version: '1.0.0' },
      });
      // Only advertise the schema whose prefix and tip semantics have been exercised.
      this.supportsFork =
        String(initialized.userAgent).split(' ')[0]?.endsWith('/0.178.0') === true;
      this.send(peer, { method: 'initialized' });
      this.logger.debug('Codex initialized', { engine: 'codex', durationMs: Date.now() - started });
      return peer;
    } catch (error) {
      await this.terminate(peer);
      throw error;
    }
  }
  private fail(error: Error) {
    for (const finish of this.pending.values()) finish({}, error);
  }
  private request(peer: Peer, method: string, params: Payload) {
    const id = ++this.seq;
    return new Promise<Payload>((resolve, reject) => {
      const finish: Pending = (result, error) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) {
          this.errors++;
          reject(error);
          return;
        }
        if (
          method === 'thread/start' ||
          method === 'thread/resume' ||
          method === 'turn/interrupt'
        ) {
          const sessionId = (result.thread as Payload | undefined)?.id ?? params.threadId;
          this.logger.debug(method, {
            engine: 'codex',
            sessionId: typeof sessionId === 'string' ? sessionId : undefined,
          });
        }
        resolve(result);
      };
      const timer = setTimeout(
        () => finish({}, new AgentUnavailableError('Codex timeout: ' + method)),
        this.timeout,
      );
      this.pending.set(id, finish);
      if (!this.send(peer, { id, method, params }))
        finish({}, new AgentUnavailableError('Codex offline'));
    });
  }
  private send(peer: Peer, frame: Payload) {
    if (this.child !== peer || this.terminating === peer || !peer.stdin.writable || this.closing)
      return false;
    peer.stdin.write(JSON.stringify(frame) + '\n');
    return true;
  }
  private receive(peer: Peer, frame: Payload) {
    const { method, id } = frame;
    if (typeof method === 'string') {
      const params = object(frame.params ?? {});
      const handler =
        typeof params.threadId === 'string' ? this.listeners.get(params.threadId) : undefined;
      if (id === undefined) {
        if (method === 'turn/completed' && handler)
          this.logger.debug(method, { engine: 'codex', sessionId: params.threadId });
        handler?.(method, params);
        return;
      }
      if (typeof id !== 'number' && typeof id !== 'string')
        throw new AgentProtocolError('Invalid request ID');
      if (!handler) {
        this.send(peer, { id, error: { code: -32601, message: 'Unknown thread' } });
        return;
      }
      let done = false;
      handler(method, params, (result) => {
        if (!done && this.send(peer, { id, result }))
          this.logger.debug('Codex interaction resolved', {
            engine: 'codex',
            sessionId: params.threadId,
          });
        done = true;
      });
      return;
    }
    if (typeof id !== 'number' || Boolean('result' in frame) === Boolean('error' in frame))
      throw new AgentProtocolError('Invalid response');
    const finish = this.pending.get(id);
    if ('error' in frame)
      finish?.(
        {},
        new AgentProtocolError('Codex rejected request: ' + String(object(frame.error).code)),
      );
    else finish?.(object(frame.result ?? {}));
  }
  private terminate(peer: Peer) {
    if (peer !== this.child) return Promise.resolve();
    if (this.terminating !== peer) {
      this.terminating = peer;
      const timer = setTimeout(() => {
        if (peer.exitCode === null && peer.signalCode === null) peer.kill('SIGKILL');
      }, this.graceMs);
      void this.closed.then(() => clearTimeout(timer));
      peer.stdin.end();
    }
    return this.closed;
  }
  dispose() {
    return (this.closing ??= this.child ? this.terminate(this.child) : this.closed);
  }
}
