import { Injectable, inject } from '@angular/core';
import type { HostConfirmRequest } from '@morse/protocol';
import { HostTransportService } from './host-transport.service';

/**
 * Focused service for host-native confirmation dialogs (VS Code modal in the
 * extension host, `window.confirm` in the browser).
 */
@Injectable({ providedIn: 'root' })
export class HostDialogService {
  private readonly transport = inject(HostTransportService);

  confirmAction(request: HostConfirmRequest): Promise<boolean> {
    if (this.transport.isVsCode) {
      return this.transport.rpc<boolean>('host/confirm', request);
    }
    return Promise.resolve(globalThis.confirm?.(request.message) ?? true);
  }
}
