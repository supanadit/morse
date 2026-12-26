import { HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type {
  DirectoryListing,
  EngineInfo,
  EngineModelsResponse,
  EngineQuota,
  EngineTuiAction,
} from '@morse/protocol';
import { HostTransportService } from '@core/host/host-transport.service';

@Injectable({ providedIn: 'root' })
export class EngineApiService {
  private readonly transport = inject(HostTransportService);

  listEngines(): Promise<EngineInfo[]> {
    return this.transport.get<EngineInfo[]>('/api/engines', 'engines/list');
  }

  getEngineModels(id: string): Promise<EngineModelsResponse> {
    return this.transport.get<EngineModelsResponse>(
      `/api/engines/${id}/models`,
      'engines/models',
      { id },
    );
  }

  getEngineQuota(id: string, refresh = false): Promise<EngineQuota | null> {
    let params = new HttpParams();
    if (refresh) params = params.set('refresh', 'true');
    return this.transport.get<EngineQuota | null>(
      `/api/engines/${id}/quota`,
      'engines/quota',
      { id, ...(refresh ? { refresh: true } : {}) },
      params,
    );
  }

  getEngineTuiActions(id: string): Promise<EngineTuiAction[]> {
    return this.transport.get<EngineTuiAction[]>(
      `/api/engines/${id}/tui-actions`,
      'engines/tui-actions',
      { id },
    );
  }

  browseDirectories(path?: string): Promise<DirectoryListing> {
    const trimmed = path?.trim() || undefined;
    let params = new HttpParams();
    if (trimmed) params = params.set('path', trimmed);
    return this.transport.get<DirectoryListing>(
      '/api/workspace/directories',
      'workspace/directories',
      { path: trimmed },
      params,
    );
  }
}
