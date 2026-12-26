import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';
import type {
  PrepareSwitchEngineResponse,
  SwitchEngineContextMode,
} from '@morse/protocol';
import { formatCompactTokenCount } from '@shared/utils/command-palette';

export interface SwitchEngineModalState {
  readonly sessionId: string;
  readonly fromEngineId: string;
  readonly targetEngineId: string;
  readonly contextMode: SwitchEngineContextMode;
  readonly instructions: string;
  readonly preparing: boolean;
  readonly switching: boolean;
  readonly prepared: PrepareSwitchEngineResponse | null;
  readonly summaryDraft: string;
  readonly error: string | null;
}

@Component({
  selector: 'app-switch-engine-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './switch-engine-modal.html',
  styleUrl: './switch-engine-modal.css',
})
export class SwitchEngineModal {
  readonly state = input.required<SwitchEngineModalState>();
  readonly fromEngineLabel = input.required<string>();
  readonly targetEngineLabel = input.required<string>();

  readonly contextModeChange = output<SwitchEngineContextMode>();
  readonly instructionsChange = output<string>();
  readonly summaryDraftChange = output<string>();
  readonly regenerate = output<void>();
  readonly confirm = output<void>();
  readonly dismiss = output<void>();

  protected readonly formatCompactTokens = formatCompactTokenCount;

  protected readonly draftTokens = computed(() => {
    const trimmed = this.state().summaryDraft.trim();
    return trimmed ? Math.max(1, Math.ceil(trimmed.length / 4)) : 0;
  });

  protected readonly isHighTokenWarning = computed(() => {
    const tokens = this.draftTokens();
    return (
      tokens >= 4000 ||
      (this.state().contextMode === 'full-transcript' && tokens >= 2000)
    );
  });

  protected onInstructionsInput(event: Event): void {
    this.instructionsChange.emit((event.target as HTMLInputElement).value);
  }

  protected onSummaryDraftInput(event: Event): void {
    this.summaryDraftChange.emit((event.target as HTMLTextAreaElement).value);
  }
}
