import { Injectable } from '@nestjs/common';
import type {
  DeletePromptTemplateRequest,
  DiscoveredPromptTemplate,
  ParsePromptTemplateRequest,
  PromptTemplate,
  SavePromptTemplateRequest,
} from '@morse/protocol';
import { PromptTemplatesRuntime } from '@morse/runtime';
import { wrapRuntimeSync } from '../runtime-errors.js';

@Injectable()
export class PromptsService {
  readonly runtime = new PromptTemplatesRuntime();

  list(cwd?: string): PromptTemplate[] {
    return wrapRuntimeSync(() => this.runtime.list(cwd));
  }

  discover(cwd?: string): DiscoveredPromptTemplate[] {
    return wrapRuntimeSync(() => this.runtime.discover(cwd));
  }

  save(payload: SavePromptTemplateRequest): PromptTemplate {
    return wrapRuntimeSync(() => this.runtime.save(payload));
  }

  delete(payload: DeletePromptTemplateRequest): { deleted: boolean } {
    return wrapRuntimeSync(() => this.runtime.delete(payload));
  }

  parse(payload: ParsePromptTemplateRequest): PromptTemplate {
    return wrapRuntimeSync(() => this.runtime.parse(payload));
  }
}
