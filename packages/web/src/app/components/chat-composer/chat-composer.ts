import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  computed,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { EngineInfo } from '@morse/protocol';
import {
  UiDropdown,
  type DropdownOption,
} from '../ui-dropdown/ui-dropdown';

export interface ModelOption {
  id: string;
  label: string;
  description?: string;
}

@Component({
  selector: 'app-chat-composer',
  standalone: true,
  imports: [FormsModule, UiDropdown],
  templateUrl: './chat-composer.html',
  styleUrl: './chat-composer.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ChatComposer {
  private readonly textareaRef =
    viewChild<ElementRef<HTMLTextAreaElement>>('promptEl');

  readonly engines = input<EngineInfo[]>([]);
  readonly selectedEngineId = input<string | null>(null);
  readonly loadingEngines = input<boolean>(false);
  readonly isFreshSession = input<boolean>(true);

  readonly models = input<ModelOption[]>([
    { id: 'default', label: 'Default model' },
  ]);
  readonly selectedModel = input<string>('default');

  readonly modes = input<ModelOption[]>([]);
  readonly selectedMode = input<string | undefined>(undefined);

  readonly thinkingLevels = input<ModelOption[]>([]);
  readonly selectedThinking = input<string | undefined>(undefined);

  readonly engineLabel = input<string | undefined>(undefined);
  readonly workspaceLabel = input<string | undefined>(undefined);
  readonly sessionId = input<string | undefined>(undefined);
  readonly disabled = input<boolean>(false);
  readonly streaming = input<boolean>(false);

  readonly engineChange = output<string>();
  readonly modeChange = output<string>();
  readonly modelChange = output<string>();
  readonly thinkingChange = output<string>();
  readonly submitPrompt = output<string>();
  readonly abortTurn = output<void>();

  protected readonly draft = signal('');

  protected readonly engineOptions = computed<DropdownOption[]>(() =>
    this.engines().map((e) => ({
      id: e.id,
      label: e.name,
      badge: e.available ? undefined : 'Unavailable',
      disabled: !e.available,
    })),
  );

  protected readonly modelOptions = computed<DropdownOption[]>(() =>
    this.models().map((m) => ({
      id: m.id,
      label: m.label,
      description: m.description,
    })),
  );

  protected readonly modeOptions = computed<DropdownOption[]>(() =>
    this.modes().map((m) => ({
      id: m.id,
      label: m.label,
      description: m.description,
    })),
  );

  protected readonly thinkingOptions = computed<DropdownOption[]>(() =>
    this.thinkingLevels().map((t) => ({ id: t.id, label: t.label })),
  );

  protected onDraftInput(value: string): void {
    this.draft.set(value);
    const el = this.textareaRef()?.nativeElement;
    if (el) {
      el.style.height = 'auto';
      el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
    }
  }

  protected onKeydown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.send();
    }
  }

  protected send(): void {
    const text = this.draft().trim();
    if (!text || this.disabled() || this.streaming()) {
      return;
    }
    this.draft.set('');
    const el = this.textareaRef()?.nativeElement;
    if (el) {
      el.style.height = 'auto';
    }
    this.submitPrompt.emit(text);
  }
}
