import { FileUiStateStore, type FileUiStateStoreOptions } from '@morse/core';
import type { WorkbenchUiState } from '@morse/protocol';
import { BadRequestError } from '../errors.js';

export interface UiStateRuntimeOptions extends FileUiStateStoreOptions {
  store?: FileUiStateStore;
}

export class UiStateRuntime {
  private readonly store: FileUiStateStore;

  constructor(options?: UiStateRuntimeOptions) {
    this.store =
      options?.store ?? new FileUiStateStore({ filePath: options?.filePath });
  }

  get(): WorkbenchUiState | null {
    return this.store.read();
  }

  save(state: WorkbenchUiState): WorkbenchUiState {
    try {
      return this.store.write(state);
    } catch (error) {
      throw new BadRequestError(
        error instanceof Error ? error.message : 'Failed to save UI state.',
      );
    }
  }
}
