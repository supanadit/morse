import { HttpClient, HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type {
  CreateSessionRequest,
  DirectoryListing,
  EditMessageRequest,
  EditMessageResponse,
  EngineInfo,
  EngineModelsResponse,
  EnqueuePromptRequest,
  ForkMessageRequest,
  ForkMessageResponse,
  ReconcileSessionsResponse,
  RenameSessionRequest,
  ReorderQueueRequest,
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
} from '@morse/protocol';
import { firstValueFrom } from 'rxjs';

export type SessionStreamEvent =
  | { type: 'session/message'; message: SessionMessage }
  | { type: 'session/sync' }
  | { type: 'session/activity'; activity: SessionActivity }
  | { type: 'session/usage'; usage: SessionUsage }
  | { type: 'session/queue'; state: SessionQueueState }
  | { type: 'commands'; commands: SlashCommandOption[] }
  | { type: 'turn/done' }
  | { type: 'turn/error'; message: string };

export type GlobalSessionEvent =
  | { type: 'session/upsert'; session: SessionSummary }
  | { type: 'session/deleted'; id: string }
  | { type: 'session/queue'; state: SessionQueueState }
  | { type: 'sessions/reconciled' };

@Injectable({ providedIn: 'root' })
export class MorseApiService {
  private readonly http = inject(HttpClient);

  listEngines(): Promise<EngineInfo[]> {
    return firstValueFrom(this.http.get<EngineInfo[]>('/api/engines'));
  }

  getEngineModels(id: string): Promise<EngineModelsResponse> {
    return firstValueFrom(
      this.http.get<EngineModelsResponse>(`/api/engines/${id}/models`),
    );
  }

  browseDirectories(path?: string): Promise<DirectoryListing> {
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
    return firstValueFrom(
      this.http.post<ReconcileSessionsResponse>('/api/sessions/reconcile', {}),
    );
  }

  renameSession(
    id: string,
    payload: RenameSessionRequest,
  ): Promise<SessionSummary> {
    return firstValueFrom(
      this.http.patch<SessionSummary>(`/api/sessions/${id}`, payload),
    );
  }

  getSession(
    id: string,
    options?: { limit?: number; before?: number },
  ): Promise<SessionDetail> {
    let params = new HttpParams();
    if (options?.limit !== undefined) {
      params = params.set('limit', String(options.limit));
    }
    if (options?.before !== undefined) {
      params = params.set('before', String(options.before));
    }
    return firstValueFrom(
      this.http.get<SessionDetail>(`/api/sessions/${id}`, { params }),
    );
  }

  getSessionMessages(
    id: string,
    options?: { limit?: number; before?: number },
  ): Promise<SessionMessagesPage> {
    let params = new HttpParams();
    if (options?.limit !== undefined) {
      params = params.set('limit', String(options.limit));
    }
    if (options?.before !== undefined) {
      params = params.set('before', String(options.before));
    }
    return firstValueFrom(
      this.http.get<SessionMessagesPage>(`/api/sessions/${id}/messages`, {
        params,
      }),
    );
  }

  createSession(payload: CreateSessionRequest): Promise<SessionDetail> {
    return firstValueFrom(
      this.http.post<SessionDetail>('/api/sessions', payload),
    );
  }

  sendPrompt(id: string, payload: SendPromptRequest): Promise<SessionMessage> {
    return firstValueFrom(
      this.http.post<SessionMessage>(`/api/sessions/${id}/prompt`, payload),
    );
  }

  forkSessionMessage(
    id: string,
    payload: ForkMessageRequest,
  ): Promise<ForkMessageResponse> {
    return firstValueFrom(
      this.http.post<ForkMessageResponse>(`/api/sessions/${id}/fork`, payload),
    );
  }

  editSessionMessage(
    id: string,
    payload: EditMessageRequest,
  ): Promise<EditMessageResponse> {
    return firstValueFrom(
      this.http.post<EditMessageResponse>(`/api/sessions/${id}/edit`, payload),
    );
  }

  compactSession(
    id: string,
    instructions?: string,
  ): Promise<{ started: boolean }> {
    return firstValueFrom(
      this.http.post<{ started: boolean }>(`/api/sessions/${id}/compact`, {
        ...(instructions ? { instructions } : {}),
      }),
    );
  }

  enqueuePrompt(
    id: string,
    payload: EnqueuePromptRequest,
  ): Promise<SessionQueueState> {
    return firstValueFrom(
      this.http.post<SessionQueueState>(`/api/sessions/${id}/queue`, payload),
    );
  }

  removeQueuedPrompt(id: string, itemId: string): Promise<SessionQueueState> {
    return firstValueFrom(
      this.http.delete<SessionQueueState>(`/api/sessions/${id}/queue/${itemId}`),
    );
  }

  reorderQueue(
    id: string,
    payload: ReorderQueueRequest,
  ): Promise<SessionQueueState> {
    return firstValueFrom(
      this.http.post<SessionQueueState>(
        `/api/sessions/${id}/queue/reorder`,
        payload,
      ),
    );
  }

  sendQueuedNow(id: string, itemId: string): Promise<SessionQueueState> {
    return firstValueFrom(
      this.http.post<SessionQueueState>(
        `/api/sessions/${id}/queue/${itemId}/send`,
        {},
      ),
    );
  }

  continueQueue(id: string): Promise<SessionQueueState> {
    return firstValueFrom(
      this.http.post<SessionQueueState>(`/api/sessions/${id}/queue/continue`, {}),
    );
  }

  continueInterruptedAnswer(id: string): Promise<SessionQueueState> {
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
    return firstValueFrom(
      this.http.post<SessionDetail>(`/api/sessions/${id}/model`, payload),
    );
  }

  setSessionMode(
    id: string,
    payload: SetSessionModeRequest,
  ): Promise<SessionDetail> {
    return firstValueFrom(
      this.http.post<SessionDetail>(`/api/sessions/${id}/mode`, payload),
    );
  }

  setSessionThinking(
    id: string,
    payload: SetSessionThinkingRequest,
  ): Promise<SessionDetail> {
    return firstValueFrom(
      this.http.post<SessionDetail>(`/api/sessions/${id}/thinking`, payload),
    );
  }

  abortSession(id: string): Promise<void> {
    return firstValueFrom(
      this.http.post<void>(`/api/sessions/${id}/abort`, {}),
    );
  }

  deleteSession(id: string): Promise<void> {
    return firstValueFrom(this.http.delete<void>(`/api/sessions/${id}`));
  }

  deleteProject(
    cwd: string,
  ): Promise<{ deletedCount: number; deletedIds: string[] }> {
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
  ): () => void {
    const source = new EventSource('/api/sessions/events');
    let openedOnce = false;
    source.addEventListener('open', () => {
      if (openedOnce) {
        onReconnect?.();
      }
      openedOnce = true;
    });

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
  ): () => void {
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
