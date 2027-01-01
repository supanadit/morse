import { Injectable, signal } from '@angular/core';
import type {
  WorkspaceChangeScope,
  WorkspaceChangedEvent,
} from '@morse/protocol';

function normalizeCwd(cwd: string | undefined): string {
  if (!cwd) return '';
  return cwd.trim().replace(/[\\/]+$/, '');
}

export function workspaceChangeMatches(
  event: WorkspaceChangedEvent,
  cwd: string | undefined,
  scope: WorkspaceChangeScope,
): boolean {
  if (!cwd) return false;
  if (!event.scopes.includes(scope)) return false;
  const target = normalizeCwd(cwd);
  const source = normalizeCwd(event.cwd);
  return target.length > 0 && target === source;
}

/**
 * Root signal fan-out for server-emitted `workspace/changed` events pushed
 * from the live agent tool-trace interceptor. Consumers react via `effect()`
 * with zero polling and zero manual subscription teardown.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceChangesService {
  private readonly latestState = signal<WorkspaceChangedEvent | null>(null);
  private readonly seqState = signal(0);

  readonly latest = this.latestState.asReadonly();
  readonly seq = this.seqState.asReadonly();

  notify(event: WorkspaceChangedEvent): void {
    this.latestState.set(event);
    this.seqState.update((n) => n + 1);
  }
}
