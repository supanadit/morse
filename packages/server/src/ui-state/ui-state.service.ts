import { Injectable } from '@nestjs/common';
import type { WorkbenchUiState } from '@morse/protocol';
import { UiStateRuntime } from '@morse/runtime';
import { wrapRuntimeSync } from '../runtime-errors.js';

@Injectable()
export class UiStateService {
  readonly runtime = new UiStateRuntime();

  get(): WorkbenchUiState | null {
    return wrapRuntimeSync(() => this.runtime.get());
  }

  save(payload: WorkbenchUiState): WorkbenchUiState {
    return wrapRuntimeSync(() => this.runtime.save(payload));
  }
}
