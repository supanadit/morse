import { Injectable, signal } from '@angular/core';
import type {
  WorkspaceChangeScope,
  WorkspaceChangedEvent,
} from '@morse/protocol';

export function normalizeCwd(cwd: string | undefined): string {
  if (!cwd) return '';
  return cwd.trim().split('\\').join('/').replace(/\/+$/, '');
}

/**
 * True when `targetCwd` equals `sourceCwd` or sits inside it on a directory
 * segment boundary (so child repos react to parent workspace events without
 * matching sibling prefixes like `/a/b2`).
 */
export function isSameOrDescendantCwd(
  targetCwd: string | undefined,
  sourceCwd: string | undefined,
): boolean {
  const target = normalizeCwd(targetCwd);
  const source = normalizeCwd(sourceCwd);
  if (!target || !source) return false;
  return target === source || target.startsWith(`${source}/`);
}

export function workspaceChangeMatches(
  event: WorkspaceChangedEvent,
  cwd: string | undefined,
  scope: WorkspaceChangeScope,
): boolean {
  if (!event.scopes.includes(scope)) return false;
  return isSameOrDescendantCwd(cwd, event.cwd);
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
