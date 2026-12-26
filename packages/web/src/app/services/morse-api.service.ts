import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type {
  CreateSessionRequest,
  CreateTerminalRequest,
  DirectoryListing,
  EditMessageRequest,
  EditMessageResponse,
  EngineInfo,
  EngineModelsResponse,
  EngineQuota,
  EngineTuiAction,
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
  SessionMessagesPage,
  SessionQueueState,
  SessionSummary,
  SessionUsage,
  SetSessionModeRequest,
  SetSessionModelRequest,
  SetSessionThinkingRequest,
  SlashCommandOption,
  SwitchEngineRequest,
  SwitchEngineResponse,
  TerminalSessionInfo,
  TerminalStreamEvent,
  WorkspaceFilesListing,
} from '@morse/protocol';
import { firstValueFrom } from 'rxjs';
import { VsCodeBridgeService } from './vscode-bridge.service';

export type SessionStreamEvent =
  | { type: 'session/message'; message: SessionMessage }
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
  | { type: 'turn/error'; sessionId: string; message: string };

@Injectable({ providedIn: 'root' })
export class MorseApiService {
  private readonly http = inject(HttpClient);
  private readonly vscode = inject(VsCodeBridgeService);

  listEngines(): Promise<EngineInfo[]> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<EngineInfo[]>('engines/list');
    }
    return firstValueFrom(this.http.get<EngineInfo[]>('/api/engines'));
  }

  getEngineModels(id: string): Promise<EngineModelsResponse> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<EngineModelsResponse>('engines/models', { id });
    }
    return firstValueFrom(
      this.http.get<EngineModelsResponse>(`/api/engines/${id}/models`),
    );
  }

  getEngineQuota(id: string, refresh = false): Promise<EngineQuota | null> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<EngineQuota | null>('engines/quota', {
        id,
        ...(refresh ? { refresh: true } : {}),
      });
    }
    let params = new HttpParams();
    if (refresh) {
      params = params.set('refresh', 'true');
    }
    return firstValueFrom(
      this.http.get<EngineQuota | null>(`/api/engines/${id}/quota`, { params }),
    );
  }

  getEngineTuiActions(id: string): Promise<EngineTuiAction[]> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<EngineTuiAction[]>('engines/tui-actions', { id });
    }
    return firstValueFrom(
      this.http.get<EngineTuiAction[]>(`/api/engines/${id}/tui-actions`),
    );
  }

  listWorkspaceFiles(
    cwd: string,
    fresh = false,
  ): Promise<WorkspaceFilesListing> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<WorkspaceFilesListing>('workspace/files', {
        cwd,
        ...(fresh ? { fresh: true } : {}),
      });
    }
    let params = new HttpParams().set('cwd', cwd);
    if (fresh) {
      params = params.set('fresh', '1');
    }
    return firstValueFrom(
      this.http.get<WorkspaceFilesListing>('/api/workspace/files', { params }),
    );
  }

  openVsCodeTerminal(
    engineId: string,
    actionId: string,
    cwd?: string,
  ): Promise<{ opened: boolean }> {
    return this.vscode.rpc<{ opened: boolean }>('terminals/open', {
      engineId,
      actionId,
      ...(cwd ? { cwd } : {}),
    });
  }

  createTerminal(request: CreateTerminalRequest): Promise<TerminalSessionInfo> {
    return firstValueFrom(
      this.http.post<TerminalSessionInfo>('/api/terminals', request),
    );
  }

  sendTerminalInput(id: string, data: string): Promise<void> {
    return firstValueFrom(
      this.http.post<void>(`/api/terminals/${id}/input`, { data }),
    );
  }

  resizeTerminal(id: string, cols: number, rows: number): Promise<void> {
    return firstValueFrom(
      this.http.post<void>(`/api/terminals/${id}/resize`, { cols, rows }),
    );
  }

  closeTerminal(id: string): Promise<void> {
    return firstValueFrom(this.http.delete<void>(`/api/terminals/${id}`));
  }

  subscribeTerminalEvents(
    id: string,
    onEvent: (event: TerminalStreamEvent) => void,
    onError?: () => void,
  ): () => void {
    const source = new EventSource(`/api/terminals/${id}/events`);
    source.addEventListener('data', (ev) => {
      const payload = JSON.parse(
        (ev as MessageEvent<string>).data,
      ) as TerminalStreamEvent;
      if (payload.type === 'data') {
        onEvent(payload);
      }
    });
    source.addEventListener('exit', (ev) => {
      const payload = JSON.parse(
        (ev as MessageEvent<string>).data,
      ) as TerminalStreamEvent;
      if (payload.type === 'exit') {
        onEvent(payload);
      }
      source.close();
    });
    source.addEventListener('error', () => {
      onError?.();
    });
    return () => {
      source.close();
    };
  }

  browseDirectories(path?: string): Promise<DirectoryListing> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<DirectoryListing>('workspace/directories', {
        path: path?.trim() || undefined,
      });
    }
    let params = new HttpParams();
    if (path?.trim()) {
      params = params.set('path', path.trim());
    }
    return firstValueFrom(
      this.http.get<DirectoryListing>('/api/workspace/directories', { params }),
    );
  }

  listSessions(filter?: {
    q?: string;
    cwd?: string;
    engine?: string;
    includeSubagents?: boolean;
  }): Promise<SessionSummary[]> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionSummary[]>('sessions/list', filter ?? {});
    }
    let params = new HttpParams();
    if (filter?.q) params = params.set('q', filter.q);
    if (filter?.cwd) params = params.set('cwd', filter.cwd);
    if (filter?.engine) params = params.set('engine', filter.engine);
    if (filter?.includeSubagents) {
      params = params.set('includeSubagents', 'true');
    }
    return firstValueFrom(
      this.http.get<SessionSummary[]>('/api/sessions', { params }),
    );
  }

  reconcileSessions(): Promise<ReconcileSessionsResponse> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<ReconcileSessionsResponse>('sessions/reconcile');
    }
    return firstValueFrom(
      this.http.post<ReconcileSessionsResponse>('/api/sessions/reconcile', {}),
    );
  }

  renameSession(
    id: string,
    payload: RenameSessionRequest,
  ): Promise<SessionSummary> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionSummary>('sessions/rename', {
        id,
        payload,
      });
    }
    return firstValueFrom(
      this.http.patch<SessionSummary>(`/api/sessions/${id}`, payload),
    );
  }

  getSession(
    id: string,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): Promise<SessionDetail> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionDetail>('sessions/get', { id, options });
    }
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
    return firstValueFrom(
      this.http.get<SessionDetail>(`/api/sessions/${id}`, { params }),
    );
  }

  getSessionMessages(
    id: string,
    options?: { limit?: number; before?: number; beforeId?: string },
  ): Promise<SessionMessagesPage> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionMessagesPage>('sessions/messages', {
        id,
        options,
      });
    }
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
    return firstValueFrom(
      this.http.get<SessionMessagesPage>(`/api/sessions/${id}/messages`, {
        params,
      }),
    );
  }

  createSession(payload: CreateSessionRequest): Promise<SessionDetail> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionDetail>('sessions/create', payload);
    }
    return firstValueFrom(
      this.http.post<SessionDetail>('/api/sessions', payload),
    );
  }

  sendPrompt(id: string, payload: SendPromptRequest): Promise<SessionMessage> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionMessage>('sessions/prompt', {
        id,
        payload,
      });
    }
    return firstValueFrom(
      this.http.post<SessionMessage>(`/api/sessions/${id}/prompt`, payload),
    );
  }

  forkSessionMessage(
    id: string,
    payload: ForkMessageRequest,
  ): Promise<ForkMessageResponse> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<ForkMessageResponse>('sessions/fork', {
        id,
        payload,
      });
    }
    return firstValueFrom(
      this.http.post<ForkMessageResponse>(`/api/sessions/${id}/fork`, payload),
    );
  }

  editSessionMessage(
    id: string,
    payload: EditMessageRequest,
  ): Promise<EditMessageResponse> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<EditMessageResponse>('sessions/edit', {
        id,
        payload,
      });
    }
    return firstValueFrom(
      this.http.post<EditMessageResponse>(`/api/sessions/${id}/edit`, payload),
    );
  }

  compactSession(
    id: string,
    instructions?: string,
  ): Promise<{ started: boolean }> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<{ started: boolean }>('sessions/compact', {
        id,
        instructions,
      });
    }
    return firstValueFrom(
      this.http.post<{ started: boolean }>(`/api/sessions/${id}/compact`, {
        ...(instructions ? { instructions } : {}),
      }),
    );
  }

  prepareSwitchEngine(
    id: string,
    payload: PrepareSwitchEngineRequest,
  ): Promise<PrepareSwitchEngineResponse> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<PrepareSwitchEngineResponse>(
        'sessions/switch-engine/prepare',
        { id, payload },
      );
    }
    return firstValueFrom(
      this.http.post<PrepareSwitchEngineResponse>(
        `/api/sessions/${id}/switch-engine/prepare`,
        payload,
      ),
    );
  }

  switchEngine(
    id: string,
    payload: SwitchEngineRequest,
  ): Promise<SwitchEngineResponse> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SwitchEngineResponse>('sessions/switch-engine', {
        id,
        payload,
      });
    }
    return firstValueFrom(
      this.http.post<SwitchEngineResponse>(
        `/api/sessions/${id}/switch-engine`,
        payload,
      ),
    );
  }

  enqueuePrompt(
    id: string,
    payload: EnqueuePromptRequest,
  ): Promise<SessionQueueState> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionQueueState>('sessions/queue/enqueue', {
        id,
        payload,
      });
    }
    return firstValueFrom(
      this.http.post<SessionQueueState>(`/api/sessions/${id}/queue`, payload),
    );
  }

  removeQueuedPrompt(id: string, itemId: string): Promise<SessionQueueState> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionQueueState>('sessions/queue/remove', {
        id,
        itemId,
      });
    }
    return firstValueFrom(
      this.http.delete<SessionQueueState>(`/api/sessions/${id}/queue/${itemId}`),
    );
  }

  reorderQueue(
    id: string,
    payload: ReorderQueueRequest,
  ): Promise<SessionQueueState> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionQueueState>('sessions/queue/reorder', {
        id,
        payload,
      });
    }
    return firstValueFrom(
      this.http.post<SessionQueueState>(
        `/api/sessions/${id}/queue/reorder`,
        payload,
      ),
    );
  }

  sendQueuedNow(id: string, itemId: string): Promise<SessionQueueState> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionQueueState>('sessions/queue/sendNow', {
        id,
        itemId,
      });
    }
    return firstValueFrom(
      this.http.post<SessionQueueState>(
        `/api/sessions/${id}/queue/${itemId}/send`,
        {},
      ),
    );
  }

  continueQueue(id: string): Promise<SessionQueueState> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionQueueState>('sessions/queue/continue', {
        id,
      });
    }
    return firstValueFrom(
      this.http.post<SessionQueueState>(`/api/sessions/${id}/queue/continue`, {}),
    );
  }

  continueInterruptedAnswer(id: string): Promise<SessionQueueState> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionQueueState>(
        'sessions/queue/continueAnswer',
        { id },
      );
    }
    return firstValueFrom(
      this.http.post<SessionQueueState>(
        `/api/sessions/${id}/queue/continue-answer`,
        {},
      ),
    );
  }

  setSessionModel(
    id: string,
    payload: SetSessionModelRequest,
  ): Promise<SessionDetail> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionDetail>('sessions/model', { id, payload });
    }
    return firstValueFrom(
      this.http.post<SessionDetail>(`/api/sessions/${id}/model`, payload),
    );
  }

  setSessionMode(
    id: string,
    payload: SetSessionModeRequest,
  ): Promise<SessionDetail> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionDetail>('sessions/mode', { id, payload });
    }
    return firstValueFrom(
      this.http.post<SessionDetail>(`/api/sessions/${id}/mode`, payload),
    );
  }

  setSessionThinking(
    id: string,
    payload: SetSessionThinkingRequest,
  ): Promise<SessionDetail> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<SessionDetail>('sessions/thinking', {
        id,
        payload,
      });
    }
    return firstValueFrom(
      this.http.post<SessionDetail>(`/api/sessions/${id}/thinking`, payload),
    );
  }

  abortSession(id: string): Promise<void> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<void>('sessions/abort', { id });
    }
    return firstValueFrom(
      this.http.post<void>(`/api/sessions/${id}/abort`, {}),
    );
  }

  resolveInteraction(
    id: string,
    interactionId: string,
    payload: ResolveInteractionRequest,
  ): Promise<{ ok: true }> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<{ ok: true }>('sessions/interactions/resolve', {
        id,
        interactionId,
        payload,
      });
    }
    return firstValueFrom(
      this.http.post<{ ok: true }>(
        `/api/sessions/${id}/interactions/${encodeURIComponent(interactionId)}`,
        payload,
      ),
    );
  }

  /** Confirm a destructive action using the host's native dialog when available. */
  confirmAction(request: HostConfirmRequest): Promise<boolean> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<boolean>('host/confirm', request);
    }
    return Promise.resolve(globalThis.confirm?.(request.message) ?? true);
  }

  deleteSession(id: string): Promise<void> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<void>('sessions/delete', { id });
    }
    return firstValueFrom(this.http.delete<void>(`/api/sessions/${id}`));
  }

  deleteProject(
    cwd: string,
  ): Promise<{ deletedCount: number; deletedIds: string[] }> {
    if (this.vscode.isVsCode) {
      return this.vscode.rpc<{ deletedCount: number; deletedIds: string[] }>(
        'sessions/deleteProject',
        { cwd },
      );
    }
    return firstValueFrom(
      this.http.delete<{ deletedCount: number; deletedIds: string[] }>(
        '/api/sessions/project',
        { params: { cwd } },
      ),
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
      const session = JSON.parse(
        (ev as MessageEvent<string>).data,
      ) as SessionSummary;
      onEvent({ type: 'session/upsert', session });
    });

    source.addEventListener('session/deleted', (ev) => {
      const data = JSON.parse((ev as MessageEvent<string>).data) as {
        id: string;
      };
      onEvent({ type: 'session/deleted', id: data.id });
    });

    source.addEventListener('session/queue', (ev) => {
      const state = JSON.parse(
        (ev as MessageEvent<string>).data,
      ) as SessionQueueState;
      onEvent({ type: 'session/queue', state });
    });

    source.addEventListener('sessions/reconciled', () => {
      onEvent({ type: 'sessions/reconciled' });
    });

    source.addEventListener('interaction/requested', (ev) => {
      const interaction = JSON.parse(
        (ev as MessageEvent<string>).data,
      ) as PendingInteraction;
      onEvent({ type: 'interaction/requested', interaction });
    });

    source.addEventListener('interaction/resolved', (ev) => {
      const data = JSON.parse((ev as MessageEvent<string>).data) as {
        sessionId?: string;
        interactionId?: string;
      };
      if (data.interactionId) {
        onEvent({
          type: 'interaction/resolved',
          sessionId: data.sessionId ?? '',
          interactionId: data.interactionId,
        });
      }
    });

    source.addEventListener('turn/done', (ev) => {
      const data = JSON.parse((ev as MessageEvent<string>).data) as {
        sessionId?: string;
      };
      if (data.sessionId) {
        onEvent({ type: 'turn/done', sessionId: data.sessionId });
      }
    });

    source.addEventListener('turn/error', (ev) => {
      const data = JSON.parse((ev as MessageEvent<string>).data) as {
        sessionId?: string;
        message?: string;
      };
      if (data.sessionId) {
        onEvent({
          type: 'turn/error',
          sessionId: data.sessionId,
          message: data.message ?? 'Prompt failed',
        });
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
            case 'session/message':
              onEvent({
                type: 'session/message',
                message: raw.data as SessionMessage,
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

    source.addEventListener('session/message', (ev) => {
      const message = JSON.parse((ev as MessageEvent<string>).data) as SessionMessage;
      onEvent({ type: 'session/message', message });
    });

    source.addEventListener('session/sync', () => {
      onEvent({ type: 'session/sync' });
    });

    source.addEventListener('session/activity', (ev) => {
      const activity = JSON.parse((ev as MessageEvent<string>).data) as SessionActivity;
      onEvent({ type: 'session/activity', activity });
    });

    source.addEventListener('session/usage', (ev) => {
      const usage = JSON.parse((ev as MessageEvent<string>).data) as SessionUsage;
      onEvent({ type: 'session/usage', usage });
    });

    source.addEventListener('session/queue', (ev) => {
      const state = JSON.parse(
        (ev as MessageEvent<string>).data,
      ) as SessionQueueState;
      onEvent({ type: 'session/queue', state });
    });

    source.addEventListener('commands', (ev) => {
      const data = JSON.parse((ev as MessageEvent<string>).data) as {
        commands?: SlashCommandOption[];
      };
      onEvent({ type: 'commands', commands: data.commands ?? [] });
    });

    source.addEventListener('interaction/requested', (ev) => {
      const interaction = JSON.parse(
        (ev as MessageEvent<string>).data,
      ) as PendingInteraction;
      onEvent({ type: 'interaction/requested', interaction });
    });

    source.addEventListener('interaction/resolved', (ev) => {
      const data = JSON.parse((ev as MessageEvent<string>).data) as {
        interactionId?: string;
      };
      if (data.interactionId) {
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
      const data = JSON.parse((ev as MessageEvent<string>).data) as {
        message?: string;
      };
      onEvent({
        type: 'turn/error',
        message: data.message ?? 'Prompt failed',
      });
    });

    return () => {
      source.close();
    };
  }
}
