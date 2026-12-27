import { Injectable, type MessageEvent, type OnModuleDestroy } from '@nestjs/common';
import type {
  CreateTerminalRequest,
  TerminalCapabilities,
  TerminalKind,
  TerminalSessionInfo,
} from '@morse/protocol';
import { TerminalsRuntime } from '@morse/runtime';
import { Observable } from 'rxjs';
import { EnginesService } from '../engines/engines.service.js';
import { wrapRuntimeSync } from '../runtime-errors.js';

@Injectable()
export class TerminalsService implements OnModuleDestroy {
  readonly runtime: TerminalsRuntime;

  constructor(enginesService: EnginesService) {
    this.runtime = new TerminalsRuntime({
      engines: enginesService.runtime,
    });
  }

  capabilities(): TerminalCapabilities {
    return this.runtime.capabilities();
  }

  list(kind: TerminalKind = 'shell'): TerminalSessionInfo[] {
    return this.runtime.list(kind);
  }

  create(request: CreateTerminalRequest): TerminalSessionInfo {
    return wrapRuntimeSync(() => this.runtime.create(request));
  }

  rename(id: string, title: string): TerminalSessionInfo {
    return wrapRuntimeSync(() => this.runtime.rename(id, title));
  }

  restart(id: string): TerminalSessionInfo {
    return wrapRuntimeSync(() => this.runtime.restart(id));
  }

  clear(id: string): void {
    wrapRuntimeSync(() => this.runtime.clear(id));
  }

  write(id: string, data: string): void {
    wrapRuntimeSync(() => this.runtime.write(id, data));
  }

  resize(id: string, cols: number, rows: number): void {
    wrapRuntimeSync(() => this.runtime.resize(id, cols, rows));
  }

  close(id: string): void {
    this.runtime.close(id);
  }

  stream(id: string): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      try {
        const unsubscribe = this.runtime.subscribe(id, (event) => {
          subscriber.next({
            type: event.type,
            data: event,
          });
          if (event.type === 'exit') {
            subscriber.complete();
          }
        });
        return () => {
          unsubscribe();
        };
      } catch (error) {
        subscriber.error(error);
        return undefined;
      }
    });
  }

  onModuleDestroy(): void {
    this.runtime.dispose();
  }
}
