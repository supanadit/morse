import { Injectable, type MessageEvent, type OnModuleDestroy } from '@nestjs/common';
import type {
  CreateTerminalRequest,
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

  create(request: CreateTerminalRequest): TerminalSessionInfo {
    return wrapRuntimeSync(() => this.runtime.create(request));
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
