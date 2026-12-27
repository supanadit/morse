import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type {
  CreateTerminalRequest,
  TerminalCapabilities,
  TerminalKind,
  TerminalSessionInfo,
  TerminalStreamEvent,
} from '@morse/protocol';
import { firstValueFrom } from 'rxjs';
import { HostTransportService, safeParseSse } from '@core/host/host-transport.service';

@Injectable({ providedIn: 'root' })
export class TerminalApiService {
  private readonly http = inject(HttpClient);
  private readonly transport = inject(HostTransportService);

  openVsCodeTerminal(
    engineId: string,
    actionId: string,
    cwd?: string,
  ): Promise<{ opened: boolean }> {
    return this.transport.rpc<{ opened: boolean }>('terminals/open', {
      engineId,
      actionId,
      ...(cwd ? { cwd } : {}),
    });
  }

  getCapabilities(): Promise<TerminalCapabilities> {
    return firstValueFrom(
      this.http.get<TerminalCapabilities>('/api/terminals/capabilities'),
    );
  }

  listTerminals(kind: TerminalKind = 'shell'): Promise<TerminalSessionInfo[]> {
    return firstValueFrom(
      this.http.get<TerminalSessionInfo[]>('/api/terminals', {
        params: { kind },
      }),
    );
  }

  createTerminal(
    request: CreateTerminalRequest = {},
  ): Promise<TerminalSessionInfo> {
    return firstValueFrom(
      this.http.post<TerminalSessionInfo>('/api/terminals', request),
    );
  }

  renameTerminal(id: string, title: string): Promise<TerminalSessionInfo> {
    return firstValueFrom(
      this.http.patch<TerminalSessionInfo>(`/api/terminals/${id}`, { title }),
    );
  }

  restartTerminal(id: string): Promise<TerminalSessionInfo> {
    return firstValueFrom(
      this.http.post<TerminalSessionInfo>(`/api/terminals/${id}/restart`, {}),
    );
  }

  clearTerminal(id: string): Promise<void> {
    return firstValueFrom(
      this.http.post<void>(`/api/terminals/${id}/clear`, {}),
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
      const payload = safeParseSse<TerminalStreamEvent>(ev);
      if (payload?.type === 'data') {
        onEvent(payload);
      }
    });
    source.addEventListener('exit', (ev) => {
      const payload = safeParseSse<TerminalStreamEvent>(ev);
      if (payload?.type === 'exit') {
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
}
