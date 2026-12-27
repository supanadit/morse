import { Injectable, inject } from '@angular/core';
import type { WorkbenchUiState } from '@morse/protocol';
import { HostTransportService } from '@core/host/host-transport.service';

@Injectable({ providedIn: 'root' })
export class UiStateApiService {
  private readonly transport = inject(HostTransportService);

  get(): Promise<WorkbenchUiState | null> {
    return this.transport.get<WorkbenchUiState | null>(
      '/api/ui-state',
      'ui-state/get',
    );
  }

  save(state: WorkbenchUiState): Promise<WorkbenchUiState> {
    return this.transport.post<WorkbenchUiState>(
      '/api/ui-state',
      state,
      'ui-state/save',
      state,
    );
  }

  /**
   * Best-effort synchronous flush on pagehide/beforeunload so accidental
   * refreshes keep the latest typed draft and active tab state.
   */
  flushKeepalive(state: WorkbenchUiState): void {
    if (this.transport.isVsCode) {
      void this.transport.rpc('ui-state/save', state).catch(() => {});
      return;
    }
    try {
      void fetch('/api/ui-state', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(state),
        keepalive: true,
      }).catch(() => {});
    } catch {
      // Ignore unload flush errors
    }
  }
}
