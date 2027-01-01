import { HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type {
  CreateSessionRequest,
  EditMessageRequest,
  EditMessageResponse,
  EnqueuePromptRequest,
  ForkMessageRequest,
  ForkMessageResponse,
  HostConfirmRequest,
  PendingInteraction,
  PrepareSwitchEngineRequest,
  PrepareSwitchEngineResponse,
  ReconcileSessionsResponse,
  RenameSessionRequest,
  ReorderQueueRequest,
  ResolveInteractionRequest,
  SendPromptRequest,
  SessionActivity,
  SessionDetail,
  SessionMessage,
  SessionMessageDelta,
  SessionMessagesPage,
  SessionQueueState,
  SessionSummary,
  SessionUsage,
  SetSessionModeRequest,
  SetSessionModelRequest,
  SetSessionThinkingRequest,
  SlashCommandOption,
  StopBackgroundTaskRequest,
  StopBackgroundTaskResponse,
  StopSessionRequest,
  StopSessionResponse,
  SwitchEngineRequest,
  SwitchEngineResponse,
  WorkspaceChangedEvent,
} from '@morse/protocol';
import { HostDialogService } from '@core/host/host-dialog.service';
import { HostTransportService, safeParseSse } from '@core/host/host-transport.service';
import { VsCodeBridgeService } from '@core/host/vscode-bridge.service';

export type SessionStreamEvent =
  | { type: 'session/snapshot'; detail: SessionDetail }
  | { type: 'session/message'; message: SessionMessage }
  | { type: 'session/message-delta'; delta: SessionMessageDelta }
  | { type: 'session/sync' }
  | { type: 'session/activity'; activity: SessionActivity }
  | { type: 'session/usage'; usage: SessionUsage }
  | { type: 'session/queue'; state: SessionQueueState }
  | { type: 'commands'; commands: SlashCommandOption[] }
  | { type: 'interaction/requested'; interaction: PendingInteraction }
  | { type: 'interaction/resolved'; interactionId: string }
  | { type: 'turn/done' }
  | { type: 'turn/error'; message: string };

export type GlobalSessionEvent =
  | { type: 'session/upsert'; session: SessionSummary }
  | { type: 'session/deleted'; id: string }
  | { type: 'session/queue'; state: SessionQueueState }
  | { type: 'sessions/reconciled' }
  | { type: 'interaction/requested'; interaction: PendingInteraction }
  | { type: 'interaction/resolved'; sessionId: string; interactionId: string }
  | { type: 'turn/done'; sessionId: string }
  | { type: 'turn/error'; sessionId: string; message: string }
  | { type: 'workspace/changed'; change: WorkspaceChangedEvent };

@Injectable({ providedIn: 'root' })
export class SessionApiService {
  private readonly vscode = inject(VsCodeBridgeService);
  private readonly transport = inject(HostTransportService);
  private readonly dialog = inject(HostDialogService);

  listSessions(filter?: {
    q?: string;
    cwd?: string;
    engine?: string;
    includeSubagents?: boolean;
  }): Promise<SessionSummary[]> {
    let params = new HttpParams();
    if (filter?.q) params = params.set('q', filter.q);
    if (filter?.cwd) params = params.set('cwd', filter.cwd);
    if (filter?.engine) params = params.set('engine', filter.engine);
    if (filter?.includeSubagents) {
      params = params.set('includeSubagents', 'true');
    }
    return this.transport.get<SessionSummary[]>(
      '/api/sessions',
      'sessions/list',
      filter ?? {},
      params,
    );
  }

  reconcileSessions(): Promise<ReconcileSessionsResponse> {
    return this.transport.post<ReconcileSessionsResponse>(
      '/api/sessions/reconcile',
      {},
      'sessions/reconcile',
    );
  }

  renameSession(
    id: string,
    payload: RenameSessionRequest,
  ): Promise<SessionSummary> {
    return this.transport.patch<SessionSummary>(
      `/api/sessions/${id}`,
      payload,
      'sessions/rename',
      { id, payload },
    );
  }

  getSession(
    id: string,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): Promise<SessionDetail> {
    let params = new HttpParams();
    if (options?.limit !== undefined) {
      params = params.set('limit', String(options.limit));
    }
    if (options?.before !== undefined) {
      params = params.set('before', String(options.before));
    }
    if (options?.beforeId) {
      params = params.set('beforeId', options.beforeId);
    }
    return this.transport.get<SessionDetail>(
      `/api/sessions/${id}`,
      'sessions/get',
      { id, options },
      params,
    );
  }

  getSessionMessages(
    id: string,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): Promise<SessionMessagesPage> {
    let params = new HttpParams();
    if (options?.limit !== undefined) {
      params = params.set('limit', String(options.limit));
    }
    if (options?.before !== undefined) {
      params = params.set('before', String(options.before));
    }
    if (options?.beforeId) {
      params = params.set('beforeId', options.beforeId);
    }
    return this.transport.get<SessionMessagesPage>(
      `/api/sessions/${id}/messages`,
      'sessions/messages',
      { id, options },
      params,
    );
  }

  createSession(payload: CreateSessionRequest): Promise<SessionDetail> {
    return this.transport.post<SessionDetail>(
      '/api/sessions',
      payload,
      'sessions/create',
      payload,
    );
  }

  sendPrompt(id: string, payload: SendPromptRequest): Promise<SessionMessage> {
    return this.transport.post<SessionMessage>(
      `/api/sessions/${id}/prompt`,
      payload,
      'sessions/prompt',
      { id, payload },
    );
  }

  forkSessionMessage(
    id: string,
    payload: ForkMessageRequest,
  ): Promise<ForkMessageResponse> {
    return this.transport.post<ForkMessageResponse>(
      `/api/sessions/${id}/fork`,
      payload,
      'sessions/fork',
      { id, payload },
    );
  }

  editSessionMessage(
    id: string,
    payload: EditMessageRequest,
  ): Promise<EditMessageResponse> {
    return this.transport.post<EditMessageResponse>(
      `/api/sessions/${id}/edit`,
      payload,
      'sessions/edit',
      { id, payload },
    );
  }

  compactSession(
    id: string,
    instructions?: string,
  ): Promise<{ started: boolean }> {
    return this.transport.post<{ started: boolean }>(
      `/api/sessions/${id}/compact`,
      { ...(instructions ? { instructions } : {}) },
      'sessions/compact',
      { id, instructions },
    );
  }

  prepareSwitchEngine(
    id: string,
    payload: PrepareSwitchEngineRequest,
  ): Promise<PrepareSwitchEngineResponse> {
    return this.transport.post<PrepareSwitchEngineResponse>(
      `/api/sessions/${id}/switch-engine/prepare`,
      payload,
      'sessions/switch-engine/prepare',
      { id, payload },
    );
  }

  switchEngine(
    id: string,
    payload: SwitchEngineRequest,
  ): Promise<SwitchEngineResponse> {
    return this.transport.post<SwitchEngineResponse>(
      `/api/sessions/${id}/switch-engine`,
      payload,
      'sessions/switch-engine',
      { id, payload },
    );
  }

  enqueuePrompt(
    id: string,
    payload: EnqueuePromptRequest,
  ): Promise<SessionQueueState> {
    return this.transport.post<SessionQueueState>(
      `/api/sessions/${id}/queue`,
      payload,
      'sessions/queue/enqueue',
      { id, payload },
    );
  }

  removeQueuedPrompt(id: string, itemId: string): Promise<SessionQueueState> {
    return this.transport.delete<SessionQueueState>(
      `/api/sessions/${id}/queue/${itemId}`,
      'sessions/queue/remove',
      { id, itemId },
    );
  }

  reorderQueue(
    id: string,
    payload: ReorderQueueRequest,
  ): Promise<SessionQueueState> {
    return this.transport.post<SessionQueueState>(
      `/api/sessions/${id}/queue/reorder`,
      payload,
      'sessions/queue/reorder',
      { id, payload },
    );
  }

  sendQueuedNow(id: string, itemId: string): Promise<SessionQueueState> {
    return this.transport.post<SessionQueueState>(
      `/api/sessions/${id}/queue/${itemId}/send`,
      {},
      'sessions/queue/sendNow',
      { id, itemId },
    );
  }

  continueQueue(id: string): Promise<SessionQueueState> {
    return this.transport.post<SessionQueueState>(
      `/api/sessions/${id}/queue/continue`,
      {},
      'sessions/queue/continue',
      { id },
    );
  }

  continueInterruptedAnswer(id: string): Promise<SessionQueueState> {
    return this.transport.post<SessionQueueState>(
      `/api/sessions/${id}/queue/continue-answer`,
      {},
      'sessions/queue/continueAnswer',
      { id },
    );
  }

  setSessionModel(
    id: string,
    payload: SetSessionModelRequest,
  ): Promise<SessionDetail> {
    return this.transport.post<SessionDetail>(
      `/api/sessions/${id}/model`,
      payload,
      'sessions/model',
      { id, payload },
    );
  }

  setSessionMode(
    id: string,
    payload: SetSessionModeRequest,
  ): Promise<SessionDetail> {
    return this.transport.post<SessionDetail>(
      `/api/sessions/${id}/mode`,
      payload,
      'sessions/mode',
      { id, payload },
    );
  }

  stopBackgroundTask(
    id: string,
    taskId: string,
    payload: StopBackgroundTaskRequest = {},
  ): Promise<StopBackgroundTaskResponse> {
    return this.transport.post<StopBackgroundTaskResponse>(
      `/api/sessions/${id}/background-tasks/${encodeURIComponent(taskId)}/stop`,
      payload,
      'sessions/backgroundTask/stop',
      { id, taskId, payload },
    );
  }

  setSessionThinking(
    id: string,
    payload: SetSessionThinkingRequest,
  ): Promise<SessionDetail> {
    return this.transport.post<SessionDetail>(
      `/api/sessions/${id}/thinking`,
      payload,
      'sessions/thinking',
      { id, payload },
    );
  }

  abortSession(
    id: string,
    payload: StopSessionRequest = {},
  ): Promise<StopSessionResponse> {
    return this.transport.post<StopSessionResponse>(
      `/api/sessions/${id}/abort`,
      payload,
      'sessions/abort',
      { id, payload },
    );
  }

  resolveInteraction(
    id: string,
    interactionId: string,
    payload: ResolveInteractionRequest,
  ): Promise<{ ok: true }> {
    return this.transport.post<{ ok: true }>(
      `/api/sessions/${id}/interactions/${encodeURIComponent(interactionId)}`,
      payload,
      'sessions/interactions/resolve',
      { id, interactionId, payload },
    );
  }

  /** Confirm a destructive action using the host's native dialog when available. */
  confirmAction(request: HostConfirmRequest): Promise<boolean> {
    return this.dialog.confirmAction(request);
  }

  deleteSession(id: string): Promise<void> {
    return this.transport.delete<void>(
      `/api/sessions/${id}`,
      'sessions/delete',
      { id },
    );
  }

  deleteProject(
    cwd: string,
  ): Promise<{ deletedCount: number; deletedIds: string[] }> {
    return this.transport.delete<{ deletedCount: number; deletedIds: string[] }>(
      '/api/sessions/project',
      'sessions/deleteProject',
      { cwd },
      new HttpParams().set('cwd', cwd),
    );
  }

  subscribeGlobalSessionEvents(
    onEvent: (event: GlobalSessionEvent) => void,
    onReconnect?: () => void,
    onPing?: () => void,
    onError?: (closed: boolean) => void,
  ): () => void {
    if (this.vscode.isVsCode) {
      return this.vscode.subscribeStream('global', {
        onEvent: (raw) => {
          switch (raw.type) {
            case 'ping':
              onPing?.();
              break;
            case 'session/upsert':
              onEvent({
                type: 'session/upsert',
                session: raw.data as SessionSummary,
              });
              break;
            case 'session/deleted':
              onEvent({
                type: 'session/deleted',
                id: (raw.data as { id: string }).id,
              });
              break;
            case 'session/queue':
              onEvent({
                type: 'session/queue',
                state: raw.data as SessionQueueState,
              });
              break;
            case 'sessions/reconciled':
              onEvent({ type: 'sessions/reconciled' });
              break;
            case 'interaction/requested':
              onEvent({
                type: 'interaction/requested',
                interaction: raw.data as PendingInteraction,
              });
              break;
            case 'interaction/resolved': {
              const data = raw.data as {
                sessionId?: string;
                interactionId?: string;
              };
              if (data?.interactionId) {
                onEvent({
                  type: 'interaction/resolved',
                  sessionId: data.sessionId ?? '',
                  interactionId: data.interactionId,
                });
              }
              break;
            }
            case 'turn/done': {
              const data = raw.data as { sessionId?: string };
              if (data?.sessionId) {
                onEvent({ type: 'turn/done', sessionId: data.sessionId });
              }
              break;
            }
            case 'turn/error': {
              const data = raw.data as { sessionId?: string; message?: string };
              if (data?.sessionId) {
                onEvent({
                  type: 'turn/error',
                  sessionId: data.sessionId,
                  message: data.message ?? 'Prompt failed',
                });
              }
              break;
            }
            case 'workspace/changed': {
              const change = raw.data as WorkspaceChangedEvent | undefined;
              if (change?.cwd && Array.isArray(change.scopes)) {
                onEvent({ type: 'workspace/changed', change });
              }
              break;
            }
          }
        },
      });
    }

    const source = new EventSource('/api/sessions/events');
    let openedOnce = false;
    source.addEventListener('open', () => {
      if (openedOnce) {
        onReconnect?.();
      }
      openedOnce = true;
    });

    if (onPing) {
      source.addEventListener('ping', () => onPing());
    }

    if (onError) {
      source.addEventListener('error', () => {
        onError(source.readyState === EventSource.CLOSED);
      });
    }

    source.addEventListener('session/upsert', (ev) => {
      const session = safeParseSse<SessionSummary>(ev);
      if (session) onEvent({ type: 'session/upsert', session });
    });

    source.addEventListener('session/deleted', (ev) => {
      const data = safeParseSse<{ id: string }>(ev);
      if (data?.id) onEvent({ type: 'session/deleted', id: data.id });
    });

    source.addEventListener('session/queue', (ev) => {
      const state = safeParseSse<SessionQueueState>(ev);
      if (state) onEvent({ type: 'session/queue', state });
    });

    source.addEventListener('sessions/reconciled', () => {
      onEvent({ type: 'sessions/reconciled' });
    });

    source.addEventListener('interaction/requested', (ev) => {
      const interaction = safeParseSse<PendingInteraction>(ev);
      if (interaction) onEvent({ type: 'interaction/requested', interaction });
    });

    source.addEventListener('interaction/resolved', (ev) => {
      const data = safeParseSse<{ sessionId?: string; interactionId?: string }>(ev);
      if (data?.interactionId) {
        onEvent({
          type: 'interaction/resolved',
          sessionId: data.sessionId ?? '',
          interactionId: data.interactionId,
        });
      }
    });

    source.addEventListener('turn/done', (ev) => {
      const data = safeParseSse<{ sessionId?: string }>(ev);
      if (data?.sessionId) {
        onEvent({ type: 'turn/done', sessionId: data.sessionId });
      }
    });

    source.addEventListener('turn/error', (ev) => {
      const data = safeParseSse<{ sessionId?: string; message?: string }>(ev);
      if (data?.sessionId) {
        onEvent({
          type: 'turn/error',
          sessionId: data.sessionId,
          message: data.message ?? 'Prompt failed',
        });
      }
    });

    source.addEventListener('workspace/changed', (ev) => {
      const change = safeParseSse<WorkspaceChangedEvent>(ev);
      if (change?.cwd && Array.isArray(change.scopes)) {
        onEvent({ type: 'workspace/changed', change });
      }
    });

    return () => {
      source.close();
    };
  }

  subscribeSessionEvents(
    id: string,
    onEvent: (event: SessionStreamEvent) => void,
    onOpen?: () => void,
    onReconnect?: () => void,
    onPing?: () => void,
    onError?: (closed: boolean) => void,
  ): () => void {
    if (this.vscode.isVsCode) {
      return this.vscode.subscribeStream('session', {
        sessionId: id,
        onOpen,
        onEvent: (raw) => {
          switch (raw.type) {
            case 'ping':
              onPing?.();
              break;
            case 'session/snapshot':
              onEvent({
                type: 'session/snapshot',
                detail: raw.data as SessionDetail,
              });
              break;
            case 'session/message':
              onEvent({
                type: 'session/message',
                message: raw.data as SessionMessage,
              });
              break;
            case 'session/message-delta':
              onEvent({
                type: 'session/message-delta',
                delta: raw.data as SessionMessageDelta,
              });
              break;
            case 'session/sync':
              onEvent({ type: 'session/sync' });
              break;
            case 'session/activity':
              onEvent({
                type: 'session/activity',
                activity: raw.data as SessionActivity,
              });
              break;
            case 'session/usage':
              onEvent({
                type: 'session/usage',
                usage: raw.data as SessionUsage,
              });
              break;
            case 'session/queue':
              onEvent({
                type: 'session/queue',
                state: raw.data as SessionQueueState,
              });
              break;
            case 'commands': {
              const data = raw.data as { commands?: SlashCommandOption[] };
              onEvent({ type: 'commands', commands: data?.commands ?? [] });
              break;
            }
            case 'interaction/requested':
              onEvent({
                type: 'interaction/requested',
                interaction: raw.data as PendingInteraction,
              });
              break;
            case 'interaction/resolved': {
              const data = raw.data as { interactionId?: string };
              if (data?.interactionId) {
                onEvent({
                  type: 'interaction/resolved',
                  interactionId: data.interactionId,
                });
              }
              break;
            }
            case 'turn/done':
              onEvent({ type: 'turn/done' });
              break;
            case 'turn/error': {
              const data = raw.data as { message?: string };
              onEvent({
                type: 'turn/error',
                message: data?.message ?? 'Prompt failed',
              });
              break;
            }
          }
        },
      });
    }

    const source = new EventSource(`/api/sessions/${id}/events`);

    let openedOnce = false;
    source.addEventListener('open', () => {
      if (!openedOnce) {
        openedOnce = true;
        onOpen?.();
      } else {
        onReconnect?.();
      }
    });

    if (onPing) {
      source.addEventListener('ping', () => onPing());
    }

    if (onError) {
      source.addEventListener('error', () => {
        onError(source.readyState === EventSource.CLOSED);
      });
    }

    source.addEventListener('session/snapshot', (ev) => {
      const detail = safeParseSse<SessionDetail>(ev);
      if (detail) onEvent({ type: 'session/snapshot', detail });
    });

    source.addEventListener('session/message', (ev) => {
      const message = safeParseSse<SessionMessage>(ev);
      if (message) onEvent({ type: 'session/message', message });
    });

    source.addEventListener('session/message-delta', (ev) => {
      const delta = safeParseSse<SessionMessageDelta>(ev);
      if (delta) onEvent({ type: 'session/message-delta', delta });
    });

    source.addEventListener('session/sync', () => {
      onEvent({ type: 'session/sync' });
    });

    source.addEventListener('session/activity', (ev) => {
      const activity = safeParseSse<SessionActivity>(ev);
      if (activity) onEvent({ type: 'session/activity', activity });
    });

    source.addEventListener('session/usage', (ev) => {
      const usage = safeParseSse<SessionUsage>(ev);
      if (usage) onEvent({ type: 'session/usage', usage });
    });

    source.addEventListener('session/queue', (ev) => {
      const state = safeParseSse<SessionQueueState>(ev);
      if (state) onEvent({ type: 'session/queue', state });
    });

    source.addEventListener('commands', (ev) => {
      const data = safeParseSse<{ commands?: SlashCommandOption[] }>(ev);
      if (data) onEvent({ type: 'commands', commands: data.commands ?? [] });
    });

    source.addEventListener('interaction/requested', (ev) => {
      const interaction = safeParseSse<PendingInteraction>(ev);
      if (interaction) onEvent({ type: 'interaction/requested', interaction });
    });

    source.addEventListener('interaction/resolved', (ev) => {
      const data = safeParseSse<{ interactionId?: string }>(ev);
      if (data?.interactionId) {
        onEvent({
          type: 'interaction/resolved',
          interactionId: data.interactionId,
        });
      }
    });

    source.addEventListener('turn/done', () => {
      onEvent({ type: 'turn/done' });
    });

    source.addEventListener('turn/error', (ev) => {
      const data = safeParseSse<{ message?: string }>(ev);
      onEvent({
        type: 'turn/error',
        message: data?.message ?? 'Prompt failed',
      });
    });

    return () => {
      source.close();
    };
  }
}
