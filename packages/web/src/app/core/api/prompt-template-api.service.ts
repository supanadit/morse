import { HttpParams } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type {
  DeletePromptTemplateRequest,
  DiscoveredPromptTemplate,
  ParsePromptTemplateRequest,
  PromptTemplate,
  SavePromptTemplateRequest,
} from '@morse/protocol';
import { HostTransportService } from '@core/host/host-transport.service';

@Injectable({ providedIn: 'root' })
export class PromptTemplateApiService {
  private readonly transport = inject(HostTransportService);

  list(cwd?: string): Promise<PromptTemplate[]> {
    const trimmed = cwd?.trim() || undefined;
    let params = new HttpParams();
    if (trimmed) params = params.set('cwd', trimmed);
    return this.transport.get<PromptTemplate[]>(
      '/api/prompts',
      'prompts/list',
      trimmed ? { cwd: trimmed } : undefined,
      params,
    );
  }

  save(payload: SavePromptTemplateRequest): Promise<PromptTemplate> {
    return this.transport.post<PromptTemplate>(
      '/api/prompts',
      payload,
      'prompts/save',
      payload,
    );
  }

  delete(payload: DeletePromptTemplateRequest): Promise<{ deleted: boolean }> {
    let params = new HttpParams()
      .set('name', payload.name)
      .set('scope', payload.scope);
    if (payload.cwd?.trim()) {
      params = params.set('cwd', payload.cwd.trim());
    }
    return this.transport.delete<{ deleted: boolean }>(
      '/api/prompts',
      'prompts/delete',
      payload,
      params,
    );
  }

  parse(payload: ParsePromptTemplateRequest): Promise<PromptTemplate> {
    return this.transport.post<PromptTemplate>(
      '/api/prompts/parse',
      payload,
      'prompts/parse',
      payload,
    );
  }

  discover(cwd?: string): Promise<DiscoveredPromptTemplate[]> {
    const trimmed = cwd?.trim() || undefined;
    let params = new HttpParams();
    if (trimmed) params = params.set('cwd', trimmed);
    return this.transport.get<DiscoveredPromptTemplate[]>(
      '/api/prompts/discover',
      'prompts/discover',
      trimmed ? { cwd: trimmed } : undefined,
      params,
    );
  }
}
