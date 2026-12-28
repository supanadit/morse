import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type {
  BackgroundTaskKind,
  BackgroundTaskStatus,
  BackgroundTaskStopMode,
  SessionDetail,
  SessionSummary,
} from '@morse/protocol';
import { formatWorkingElapsed } from '@features/composer/utils/composer-metrics';

export type ActivityScope = 'session' | 'all';

export interface StopActivityTaskEvent {
  sessionId: string;
  taskId: string;
  mode: BackgroundTaskStopMode;
  title: string;
  force?: boolean;
}

export interface ActivityTaskItem {
  id: string;
  taskId?: string;
  kind: BackgroundTaskKind;
  title: string;
  detail?: string;
  status: BackgroundTaskStatus;
  engineId: string;
  sessionId: string;
  sessionTitle: string;
  startedAt?: string;
  completedAt?: string;
  exitCode?: number;
  pid?: number;
  stoppable?: BackgroundTaskStopMode;
  childSessionId?: string;
  logPath?: string;
  currentActivity?: string;
}

@Component({
  selector: 'app-activity-panel',
  templateUrl: './activity-panel.html',
  styleUrl: './activity-panel.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ActivityPanel {
  private readonly destroyRef = inject(DestroyRef);

  readonly activeSession = input<SessionDetail | null>(null);
  readonly sessions = input<readonly SessionSummary[]>([]);
  readonly stoppingTaskIds = input<ReadonlySet<string>>(new Set());

  readonly selectSession = output<string>();
  readonly stopTask = output<StopActivityTaskEvent>();
  readonly closePanel = output<void>();

  protected readonly scope = signal<ActivityScope>('session');
  protected readonly processesCollapsed = signal(false);
  protected readonly subagentsCollapsed = signal(false);
  protected readonly tick = signal(0);
  protected readonly copiedId = signal<string | null>(null);

  protected readonly effectiveScope = computed<ActivityScope>(() =>
    this.activeSession() ? this.scope() : 'all',
  );

  private readonly allItems = computed<ActivityTaskItem[]>(() => {
    const scope = this.effectiveScope();
    const active = this.activeSession();
    const allSessions = this.sessions();
    const byId = new Map<string, SessionSummary>(
      allSessions.map((s) => [s.id, s]),
    );
    if (active) {
      byId.set(active.id, active);
    }

    const items: ActivityTaskItem[] = [];
    const seenChildIds = new Set<string>();
    const seenTaskIds = new Set<string>();

    const sourceSessions: SessionSummary[] =
      scope === 'session' && active ? [active] : [...byId.values()];

    for (const session of sourceSessions) {
      for (const task of session.backgroundTasks ?? []) {
        const key = `${session.id}:${task.id}`;
        if (seenTaskIds.has(key)) continue;
        seenTaskIds.add(key);
        if (task.childSessionId) {
          seenChildIds.add(task.childSessionId);
        }
        const linked = task.childSessionId
          ? byId.get(task.childSessionId)
          : undefined;
        const resolvedStatus: BackgroundTaskStatus =
          linked?.streaming === true ? 'running' : task.status;
        items.push({
          id: key,
          taskId: task.id,
          kind: task.kind,
          title:
            linked?.title && linked.title !== 'Untitled session'
              ? linked.title
              : task.title,
          ...(task.detail ? { detail: task.detail } : {}),
          status: resolvedStatus,
          engineId: session.engineId,
          sessionId: session.id,
          sessionTitle: session.title,
          startedAt: task.startedAt ?? linked?.createdAt,
          completedAt: task.completedAt,
          exitCode: task.exitCode,
          pid: task.pid,
          stoppable:
            task.stoppable ??
            (resolvedStatus === 'running'
              ? task.pid
                ? 'kill'
                : task.childSessionId
                  ? 'abort'
                  : 'prompt'
              : undefined),
          childSessionId: task.childSessionId,
          logPath: task.logPath,
          currentActivity: task.currentActivity,
        });
      }
    }

    // Merge reconciled child subagent sessions that weren't already emitted by
    // the parent's native backgroundTasks reader.
    for (const session of byId.values()) {
      if (session.subagent !== true) continue;
      if (seenChildIds.has(session.id)) continue;
      if (scope === 'session' && active && session.parentId !== active.id) {
        continue;
      }
      const parent = session.parentId ? byId.get(session.parentId) : undefined;
      items.push({
        id: `sub-session:${session.id}`,
        kind: 'subagent',
        title: session.title || 'Subagent session',
        status:
          session.streaming || session.backgroundActive
            ? 'running'
            : 'completed',
        engineId: session.engineId,
        sessionId: parent?.id ?? session.parentId ?? session.id,
        sessionTitle: parent?.title ?? session.title,
        startedAt: session.createdAt,
        completedAt:
          session.streaming || session.backgroundActive
            ? undefined
            : session.updatedAt,
        childSessionId: session.id,
        ...(session.streaming ? { currentActivity: 'Running…' } : {}),
      });
    }

    return items.sort((a, b) => {
      const aRun = a.status === 'running' ? 0 : 1;
      const bRun = b.status === 'running' ? 0 : 1;
      if (aRun !== bRun) return aRun - bRun;
      const aTs = a.startedAt ?? a.completedAt ?? '';
      const bTs = b.startedAt ?? b.completedAt ?? '';
      return bTs.localeCompare(aTs);
    });
  });

  protected readonly subagentItems = computed(() =>
    this.allItems().filter((item) => item.kind === 'subagent'),
  );

  protected readonly processItems = computed(() =>
    this.allItems().filter((item) => item.kind !== 'subagent'),
  );

  protected readonly processRunningCount = computed(
    () => this.processItems().filter((item) => item.status === 'running').length,
  );

  protected readonly subagentRunningCount = computed(
    () => this.subagentItems().filter((item) => item.status === 'running').length,
  );

  protected readonly runningCount = computed(
    () => this.allItems().filter((item) => item.status === 'running').length,
  );

  constructor() {
    let timer: ReturnType<typeof setInterval> | null = null;
    effect(() => {
      const hasRunning = this.runningCount() > 0;
      if (hasRunning && timer === null) {
        timer = setInterval(() => {
          this.tick.update((v) => v + 1);
        }, 1_000);
      } else if (!hasRunning && timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    });
    this.destroyRef.onDestroy(() => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    });
  }

  protected setScope(next: ActivityScope): void {
    this.scope.set(next);
  }

  protected toggleProcesses(): void {
    this.processesCollapsed.update((v) => !v);
  }

  protected toggleSubagents(): void {
    this.subagentsCollapsed.update((v) => !v);
  }

  protected formatDuration(item: ActivityTaskItem): string | null {
    if (item.status === 'running') {
      this.tick();
      if (!item.startedAt) return null;
      const startedMs = Date.parse(item.startedAt);
      return Number.isFinite(startedMs)
        ? formatWorkingElapsed(startedMs) || null
        : null;
    }
    if (!item.startedAt || !item.completedAt) {
      return null;
    }
    const startMs = Date.parse(item.startedAt);
    const endMs = Date.parse(item.completedAt);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
      return null;
    }
    const secs = Math.floor((endMs - startMs) / 1000);
    if (secs < 1) return '<1s';
    if (secs < 60) return `${secs}s`;
    const mins = Math.floor(secs / 60);
    const rem = secs % 60;
    return `${mins}m ${rem}s`;
  }

  protected kindLabel(kind: BackgroundTaskKind): string {
    switch (kind) {
      case 'subagent':
        return 'Subagent';
      case 'timer':
        return 'Timer';
      case 'workflow':
        return 'Workflow';
      default:
        return 'Process';
    }
  }

  protected statusLabel(item: ActivityTaskItem): string {
    if (item.status === 'running') return 'Running';
    if (item.status === 'killed') return 'Stopped';
    if (item.status === 'failed') {
      return item.exitCode !== undefined ? `Failed (${item.exitCode})` : 'Failed';
    }
    return item.exitCode !== undefined && item.exitCode === 0
      ? 'Done (0)'
      : 'Done';
  }

  protected isStopping(item: ActivityTaskItem): boolean {
    return item.taskId ? this.stoppingTaskIds().has(`${item.sessionId}:${item.taskId}`) : false;
  }

  protected canStop(item: ActivityTaskItem): boolean {
    return item.status === 'running' && Boolean(item.taskId);
  }

  protected stopButtonLabel(item: ActivityTaskItem): string {
    if (this.isStopping(item)) {
      return 'Stopping…';
    }
    return item.stoppable === 'prompt' ? 'Ask to stop' : 'Stop';
  }

  protected stopButtonTitle(item: ActivityTaskItem): string {
    if (item.stoppable === 'kill' && item.pid) {
      return `Send SIGTERM to process PID ${item.pid}`;
    }
    if (item.stoppable === 'abort') {
      return 'Abort running subagent';
    }
    return 'Ask the agent to stop this background task';
  }

  protected onStopTask(event: Event, item: ActivityTaskItem): void {
    event.stopPropagation();
    if (!item.taskId || this.isStopping(item)) return;
    this.stopTask.emit({
      sessionId: item.sessionId,
      taskId: item.taskId,
      mode: item.stoppable ?? 'prompt',
      title: item.title,
    });
  }

  protected openTaskSession(item: ActivityTaskItem): void {
    const targetId = item.childSessionId ?? item.sessionId;
    if (targetId) {
      this.selectSession.emit(targetId);
    }
  }

  protected copyLogPath(event: Event, item: ActivityTaskItem): void {
    event.stopPropagation();
    if (!item.logPath) return;
    void navigator.clipboard?.writeText(item.logPath).then(() => {
      this.copiedId.set(item.id);
      setTimeout(() => {
        if (this.copiedId() === item.id) {
          this.copiedId.set(null);
        }
      }, 1500);
    });
  }
}
