import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  signal,
} from '@angular/core';
import type { SessionTraceStep } from '@morse/protocol';

@Component({
  selector: 'app-turn-trace',
  templateUrl: './turn-trace.html',
  styleUrl: './turn-trace.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TurnTrace {
  readonly steps = input<SessionTraceStep[] | undefined>(undefined);
  readonly fallbackThinking = input<string | undefined>(undefined);
  readonly streaming = input<boolean>(false);

  protected readonly userExpanded = signal<boolean | null>(null);
  protected readonly expanded = computed(() => {
    const manual = this.userExpanded();
    if (manual !== null) {
      return manual;
    }
    return this.streaming();
  });
  protected readonly manualStepState = signal<Record<string, boolean>>({});
  protected readonly tick = signal(0);
  protected readonly thoughtQueueFadeThreshold = 72;
  private static readonly thoughtQueueMaxChars = 180;

  protected readonly resolvedSteps = computed<SessionTraceStep[]>(() => {
    const list = this.steps();
    if (list && list.length > 0) {
      return list;
    }
    const thinking = this.fallbackThinking()?.trim();
    if (thinking) {
      return [
        {
          id: 'fallback-thought',
          kind: 'thought',
          title: 'Thinking',
          preview: thinking.replace(/\s+/g, ' ').slice(0, 140),
          content: thinking,
          status: 'completed',
        },
      ];
    }
    return [];
  });

  protected readonly hasRunningStep = computed(() =>
    this.resolvedSteps().some((s) => s.status === 'running'),
  );

  constructor() {
    effect((onCleanup) => {
      if (!this.streaming() || !this.hasRunningStep()) {
        return;
      }
      const timer = setInterval(() => {
        this.tick.update((n) => n + 1);
      }, 250);
      onCleanup(() => clearInterval(timer));
    });
  }

  protected readonly actionCount = computed(
    () => this.resolvedSteps().filter((s) => s.kind === 'tool').length,
  );

  protected readonly thoughtCount = computed(
    () => this.resolvedSteps().filter((s) => s.kind === 'thought').length,
  );

  protected readonly overallStatus = computed<
    'running' | 'failed' | 'completed'
  >(() => {
    const list = this.resolvedSteps();
    if (
      this.streaming() &&
      list.some((s) => s.status === 'running')
    ) {
      return 'running';
    }
    if (list.some((s) => s.kind === 'tool' && s.status === 'failed')) {
      return 'failed';
    }
    return 'completed';
  });

  protected readonly summaryLabel = computed(() => {
    const actions = this.actionCount();
    const thoughts = this.thoughtCount();
    const parts: string[] = [];
    if (actions > 0) {
      parts.push(`${actions} ${actions === 1 ? 'action' : 'actions'}`);
    }
    if (thoughts > 0) {
      parts.push(`${thoughts} ${thoughts === 1 ? 'thought' : 'thoughts'}`);
    }
    const totalMs = this.totalDurationMs();
    const prefix =
      totalMs > 0
        ? this.overallStatus() === 'running'
          ? `Working for ${formatDuration(totalMs)}`
          : `Worked for ${formatDuration(totalMs)}`
        : null;
    if (prefix) {
      return [prefix, ...parts].join(' · ');
    }
    return parts.join(' · ');
  });

  protected toggleGroup(): void {
    this.userExpanded.set(!this.expanded());
  }

  protected isStepOpen(id: string): boolean {
    return this.manualStepState()[id] ?? false;
  }

  protected isThoughtStreaming(step: SessionTraceStep): boolean {
    return (
      this.streaming() && step.kind === 'thought' && step.status === 'running'
    );
  }

  protected thoughtQueueText(step: SessionTraceStep): string {
    const raw = (step.content || step.preview || '')
      .replace(/\s+/g, ' ')
      .trim();
    return raw.length > TurnTrace.thoughtQueueMaxChars
      ? raw.slice(-TurnTrace.thoughtQueueMaxChars)
      : raw;
  }

  protected toggleStep(id: string): void {
    const nextOpen = !this.isStepOpen(id);
    this.manualStepState.update((prev) => ({
      ...prev,
      [id]: nextOpen,
    }));
  }

  protected stepInput(step: SessionTraceStep): string | undefined {
    return step.input && step.input.trim().length > 0 ? step.input : undefined;
  }

  protected stepOutput(step: SessionTraceStep): string | undefined {
    const raw =
      step.output ?? (step.kind === 'tool' ? step.content : undefined);
    return raw && raw.length > 0 ? raw : undefined;
  }

  protected stepElapsed(step: SessionTraceStep): string {
    if (this.streaming() && step.status === 'running') {
      if (step.startedAt === undefined) {
        return '';
      }
      this.tick();
      const live = Date.now() - step.startedAt;
      return live > 0 ? formatDuration(live) : '';
    }
    return step.durationMs !== undefined && step.durationMs > 0
      ? formatDuration(step.durationMs)
      : '';
  }

  private totalDurationMs(): number {
    const intervals: Array<[number, number]> = [];
    let unanchoredMs = 0;
    let nowMs: number | undefined;
    const isStreaming = this.streaming();

    for (const step of this.resolvedSteps()) {
      if (
        isStreaming &&
        step.status === 'running' &&
        step.startedAt !== undefined
      ) {
        if (nowMs === undefined) {
          this.tick();
          nowMs = Date.now();
        }
        const end = Math.max(step.startedAt, nowMs);
        if (end > step.startedAt) {
          intervals.push([step.startedAt, end]);
        }
      } else if (step.durationMs !== undefined && step.durationMs > 0) {
        if (step.startedAt !== undefined) {
          intervals.push([step.startedAt, step.startedAt + step.durationMs]);
        } else {
          unanchoredMs += step.durationMs;
        }
      }
    }

    return mergeIntervalsDuration(intervals) + unanchoredMs;
  }
}

function mergeIntervalsDuration(intervals: Array<[number, number]>): number {
  if (intervals.length === 0) {
    return 0;
  }
  intervals.sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [curStart, curEnd] = intervals[0]!;
  for (let i = 1; i < intervals.length; i += 1) {
    const [start, end] = intervals[i]!;
    if (start <= curEnd) {
      if (end > curEnd) {
        curEnd = end;
      }
    } else {
      total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    }
  }
  return total + (curEnd - curStart);
}

function formatDuration(ms: number): string {
  if (ms < 1000) {
    return `${Math.max(1, Math.round(ms))}ms`;
  }
  const seconds = ms / 1000;
  if (seconds < 60) {
    return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)}s`;
  }
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${Math.round(seconds % 60)}s`;
}
