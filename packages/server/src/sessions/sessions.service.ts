import {
  Inject,
  Injectable,
  Logger,
  Optional,
  type MessageEvent,
  type OnModuleDestroy,
  type OnModuleInit,
} from '@nestjs/common';
import type { SessionStore } from '@morse/core';
import type {
  CreateSessionRequest,
  EditMessageRequest,
  EditMessageResponse,
  EnqueuePromptRequest,
  ForkMessageRequest,
  ForkMessageResponse,
  PrepareSwitchEngineRequest,
  PrepareSwitchEngineResponse,
  ReconcileSessionsResponse,
  RenameSessionRequest,
  ResolveInteractionRequest,
  SendPromptRequest,
  SessionDetail,
  SessionMessage,
  SessionMessagesPage,
  SessionQueueState,
  SessionSummary,
  SetSessionModeRequest,
  SetSessionModelRequest,
  SetSessionThinkingRequest,
  StopBackgroundTaskRequest,
  StopBackgroundTaskResponse,
  StopSessionRequest,
  StopSessionResponse,
  SwitchEngineRequest,
  SwitchEngineResponse,
} from '@morse/protocol';
import {
  SessionsRuntime,
  type EnginesRuntime,
  type ListSessionsFilter,
  type RuntimeEvent,
} from '@morse/runtime';
import { Observable, Subject, finalize, interval, map, merge, takeUntil } from 'rxjs';
import { EnginesService } from '../engines/engines.service.js';
import { wrapRuntimeAsync, wrapRuntimeSync } from '../runtime-errors.js';

export const SESSION_STORE = Symbol('SESSION_STORE');
export const QUEUES_FILE = Symbol('QUEUES_FILE');
export type { ListSessionsFilter };

@Injectable()
export class SessionsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SessionsService.name);
  readonly runtime: SessionsRuntime;

  constructor(
    enginesService: EnginesService,
    @Optional() @Inject(SESSION_STORE) store?: SessionStore,
    @Optional() @Inject(QUEUES_FILE) queuesFile?: string,
  ) {
    const enginesRuntime =
      enginesService.runtime ?? (enginesService as unknown as EnginesRuntime);
    this.runtime = new SessionsRuntime(enginesRuntime, {
      store,
      queuesFile,
      logger: {
        log: (msg) => this.logger.log(msg),
        warn: (msg) => this.logger.warn(msg),
        error: (msg) => this.logger.error(msg),
        debug: (msg) => this.logger.debug(msg),
      },
    });
  }

  onModuleInit(): void {
    this.runtime.init();
  }

  listSessions(filter: ListSessionsFilter = {}): Promise<SessionSummary[]> {
    return wrapRuntimeAsync(() => this.runtime.listSessions(filter));
  }

  reconcileAllSessions(): Promise<ReconcileSessionsResponse> {
    return wrapRuntimeAsync(() => this.runtime.reconcileAllSessions());
  }

  createSession(dto: CreateSessionRequest): Promise<SessionDetail> {
    return wrapRuntimeAsync(() => this.runtime.createSession(dto));
  }

  getSession(
    id: string,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): Promise<SessionDetail> {
    return wrapRuntimeAsync(() => this.runtime.getSession(id, options));
  }

  getSessionMessages(
    id: string,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): Promise<SessionMessagesPage> {
    return wrapRuntimeAsync(() => this.runtime.getSessionMessages(id, options));
  }

  renameSession(
    id: string,
    dto: RenameSessionRequest,
  ): Promise<SessionSummary> {
    return wrapRuntimeAsync(() => this.runtime.renameSession(id, dto));
  }

  forkMessage(
    id: string,
    dto: ForkMessageRequest,
  ): Promise<ForkMessageResponse> {
    return wrapRuntimeAsync(() => this.runtime.forkMessage(id, dto));
  }

  editMessage(
    id: string,
    dto: EditMessageRequest,
  ): Promise<EditMessageResponse> {
    return wrapRuntimeAsync(() => this.runtime.editMessage(id, dto));
  }

  setModel(id: string, dto: SetSessionModelRequest): Promise<SessionDetail> {
    return wrapRuntimeAsync(() => this.runtime.setModel(id, dto));
  }

  setMode(id: string, dto: SetSessionModeRequest): Promise<SessionDetail> {
    return wrapRuntimeAsync(() => this.runtime.setMode(id, dto));
  }

  setThinkingLevel(
    id: string,
    dto: SetSessionThinkingRequest,
  ): Promise<SessionDetail> {
    return wrapRuntimeAsync(() => this.runtime.setThinkingLevel(id, dto));
  }

  sendPrompt(id: string, dto: SendPromptRequest): Promise<SessionMessage> {
    return wrapRuntimeAsync(() => this.runtime.sendPrompt(id, dto));
  }

  compactSession(
    id: string,
    instructions?: string,
  ): Promise<{ started: boolean }> {
    return wrapRuntimeAsync(() =>
      this.runtime.compactSession(id, instructions),
    );
  }

  prepareSwitchEngine(
    id: string,
    dto: PrepareSwitchEngineRequest,
  ): Promise<PrepareSwitchEngineResponse> {
    return wrapRuntimeAsync(() =>
      this.runtime.prepareSwitchEngine(id, dto),
    );
  }

  switchEngine(
    id: string,
    dto: SwitchEngineRequest,
  ): Promise<SwitchEngineResponse> {
    return wrapRuntimeAsync(() => this.runtime.switchEngine(id, dto));
  }

  getQueueState(id: string): SessionQueueState {
    return wrapRuntimeSync(() => this.runtime.getQueueState(id));
  }

  enqueuePrompt(
    id: string,
    dto: EnqueuePromptRequest,
  ): Promise<SessionQueueState> {
    return wrapRuntimeAsync(() => this.runtime.enqueuePrompt(id, dto));
  }

  removeQueuedPrompt(id: string, itemId: string): SessionQueueState {
    return wrapRuntimeSync(() => this.runtime.removeQueuedPrompt(id, itemId));
  }

  reorderQueue(
    id: string,
    itemId: string,
    targetId: string,
  ): SessionQueueState {
    return wrapRuntimeSync(() =>
      this.runtime.reorderQueue(id, itemId, targetId),
    );
  }

  sendQueuedNow(id: string, itemId: string): Promise<SessionQueueState> {
    return wrapRuntimeAsync(() => this.runtime.sendQueuedNow(id, itemId));
  }

  continueQueue(id: string): Promise<SessionQueueState> {
    return wrapRuntimeAsync(() => this.runtime.continueQueue(id));
  }

  continueInterruptedAnswer(id: string): Promise<SessionQueueState> {
    return wrapRuntimeAsync(() => this.runtime.continueInterruptedAnswer(id));
  }

  resumeQueue(id: string): SessionQueueState {
    return wrapRuntimeSync(() => this.runtime.resumeQueue(id));
  }

  abortSession(
    id: string,
    dto?: StopSessionRequest,
  ): Promise<StopSessionResponse> {
    return wrapRuntimeAsync(() => this.runtime.abortSession(id, dto));
  }

  stopBackgroundTask(
    id: string,
    taskId: string,
    dto?: StopBackgroundTaskRequest,
  ): Promise<StopBackgroundTaskResponse> {
    return wrapRuntimeAsync(() =>
      this.runtime.stopBackgroundTask(id, taskId, dto),
    );
  }

  resolveInteraction(
    sessionId: string,
    interactionId: string,
    resolution: ResolveInteractionRequest,
  ): { ok: true } {
    return wrapRuntimeSync(() =>
      this.runtime.resolveInteraction(sessionId, interactionId, resolution),
    );
  }

  deleteSession(id: string): Promise<void> {
    return wrapRuntimeAsync(() => this.runtime.deleteSession(id));
  }

  deleteProject(
    cwd: string,
  ): Promise<{ deletedCount: number; deletedIds: string[] }> {
    return wrapRuntimeAsync(() => this.runtime.deleteProject(cwd));
  }

  streamGlobalEvents(): Observable<MessageEvent> {
    return this.withHeartbeat(
      this.fromRuntimeSubscription((listener) =>
        this.runtime.subscribeGlobalEvents(listener),
      ),
    );
  }

  streamEvents(id: string): Observable<MessageEvent> {
    if (this.runtime.hasHotSession(id)) {
      return this.withHeartbeat(
        this.fromRuntimeSubscription((listener) =>
          this.runtime.subscribeSessionEvents(id, listener),
        ),
      );
    }

    const stream$ = new Observable<MessageEvent>((subscriber) => {
      let disposed = false;
      let unsubscribe: (() => void) | undefined;

      void wrapRuntimeAsync(() => this.runtime.warmSession(id))
        .then(() => {
          if (disposed) return;
          unsubscribe = this.runtime.subscribeSessionEvents(id, (event) => {
            subscriber.next({
              type: event.type,
              data: event.data as string | object,
            });
          });
        })
        .catch((error: unknown) => {
          if (!disposed) {
            subscriber.error(error);
          }
        });

      return () => {
        disposed = true;
        unsubscribe?.();
      };
    });

    return this.withHeartbeat(stream$);
  }

  onModuleDestroy(): Promise<void> {
    return this.runtime.dispose();
  }

  private fromRuntimeSubscription(
    subscribe: (listener: (event: RuntimeEvent) => void) => () => void,
  ): Observable<MessageEvent> {
    return new Observable<MessageEvent>((subscriber) => {
      const unsubscribe = subscribe((event) => {
        subscriber.next({
          type: event.type,
          data: event.data as string | object,
        });
      });
      return () => unsubscribe();
    });
  }

  private withHeartbeat(
    stream$: Observable<MessageEvent>,
  ): Observable<MessageEvent> {
    const done$ = new Subject<void>();
    return merge(
      stream$.pipe(
        finalize(() => {
          done$.next();
          done$.complete();
        }),
      ),
      interval(15_000).pipe(
        takeUntil(done$),
        map(() => ({ type: 'ping', data: '' }) as MessageEvent),
      ),
    );
  }
}
