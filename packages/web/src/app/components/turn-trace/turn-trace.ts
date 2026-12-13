import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  signal,
} from '@angular/core';
import type { SessionTraceStep } from '@morse/protocol';

@Component({
  selector: 'app-turn-trace',
  standalone: true,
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
  protected readonly openStepIds = signal<ReadonlySet<string>>(new Set());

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
    return parts.join(' · ');
  });

  protected toggleGroup(): void {
    this.userExpanded.set(!this.expanded());
  }

  protected isStepOpen(id: string): boolean {
    return this.openStepIds().has(id);
  }

  protected toggleStep(id: string): void {
    this.openStepIds.update((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }
}
