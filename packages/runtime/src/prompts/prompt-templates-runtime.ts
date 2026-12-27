import {
  FilePromptTemplateStore,
  InvalidPromptTemplateError,
  discoverExternalPromptTemplates,
  normalizePromptTemplate,
  type FilePromptTemplateStoreOptions,
} from '@morse/core';
import type {
  DeletePromptTemplateRequest,
  DiscoveredPromptTemplate,
  ParsePromptTemplateRequest,
  PromptTemplate,
  SavePromptTemplateRequest,
} from '@morse/protocol';
import { BadRequestError } from '../errors.js';

export interface PromptTemplatesRuntimeOptions
  extends FilePromptTemplateStoreOptions {
  store?: FilePromptTemplateStore;
}

export class PromptTemplatesRuntime {
  private readonly store: FilePromptTemplateStore;

  constructor(options?: PromptTemplatesRuntimeOptions) {
    this.store =
      options?.store ??
      new FilePromptTemplateStore({ globalDir: options?.globalDir });
  }

  list(cwd?: string): PromptTemplate[] {
    return this.store.list(cwd);
  }

  discover(cwd?: string): DiscoveredPromptTemplate[] {
    return discoverExternalPromptTemplates({ cwd });
  }

  save(req: SavePromptTemplateRequest): PromptTemplate {
    try {
      return this.store.save(req);
    } catch (error) {
      if (error instanceof InvalidPromptTemplateError) {
        throw new BadRequestError(error.message);
      }
      throw error;
    }
  }

  delete(req: DeletePromptTemplateRequest): { deleted: boolean } {
    try {
      return { deleted: this.store.delete(req) };
    } catch (error) {
      if (error instanceof InvalidPromptTemplateError) {
        throw new BadRequestError(error.message);
      }
      throw error;
    }
  }

  parse(req: ParsePromptTemplateRequest): PromptTemplate {
    if (typeof req?.raw !== 'string' || !req.raw.trim()) {
      throw new BadRequestError('Template content cannot be empty.');
    }
    return normalizePromptTemplate(req.raw, {
      name: req.name,
      source: req.source ?? 'auto',
      scope: req.scope ?? 'global',
      editable: true,
    });
  }
}
