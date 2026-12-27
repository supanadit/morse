import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChildren,
} from '@angular/core';
import {
  findMissingRequiredArgs,
  mapInlineArgsToValues,
  renderPromptTemplate,
  type PromptAttachment,
  type PromptTemplate,
} from '@morse/protocol';
import { CodeBlockModalService } from '@features/workspace/services/code-block-modal.service';

export interface PendingPromptTemplateRequest {
  readonly template: PromptTemplate;
  readonly rawArgs?: string;
  readonly attachments: PromptAttachment[];
  readonly isStreaming: boolean;
}

@Component({
  selector: 'app-prompt-args-modal',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './prompt-args-modal.html',
  styleUrl: './prompt-args-modal.css',
  host: {
    '(document:keydown.escape)': 'onEscape($event)',
  },
})
export class PromptArgsModal {
  private readonly codeBlockModal = inject(CodeBlockModalService);

  readonly request = input.required<PendingPromptTemplateRequest>();
  readonly confirm = output<string>();
  readonly dismiss = output<void>();

  private readonly fieldRefs =
    viewChildren<ElementRef<HTMLInputElement | HTMLTextAreaElement>>(
      'argField',
    );

  protected readonly values = signal<Record<string, string>>({});
  private focusedOnce = false;

  protected readonly missingRequired = computed(() =>
    findMissingRequiredArgs(this.request().template, this.values()),
  );

  protected readonly canSubmit = computed(
    () => this.missingRequired().length === 0,
  );

  protected readonly renderedPreview = computed(() =>
    renderPromptTemplate(this.request().template, this.values()),
  );

  constructor() {
    effect(() => {
      const req = this.request();
      const initial = mapInlineArgsToValues(req.template, req.rawArgs);
      this.values.set(initial);
      this.focusedOnce = false;
    });

    effect(() => {
      const fields = this.fieldRefs();
      if (!this.focusedOnce && fields.length > 0) {
        this.focusedOnce = true;
        queueMicrotask(() => {
          fields[0]?.nativeElement.focus();
        });
      }
    });
  }

  protected valueFor(name: string): string {
    return this.values()[name] ?? '';
  }

  protected placeholderFor(
    arg: PromptTemplate['args'][number],
  ): string {
    if (arg.placeholder?.trim()) return arg.placeholder.trim();
    if (arg.defaultValue !== undefined) {
      return arg.defaultValue === ''
        ? 'Leave empty for blank default'
        : `Default: ${arg.defaultValue}`;
    }
    return arg.required ? 'Required' : 'Optional';
  }

  protected onValueInput(name: string, event: Event): void {
    const nextValue = (
      event.target as HTMLInputElement | HTMLTextAreaElement
    ).value;
    this.values.update((prev) => ({ ...prev, [name]: nextValue }));
  }

  protected onFieldKeydown(
    index: number,
    isVariadic: boolean,
    event: KeyboardEvent,
  ): void {
    if (event.key !== 'Enter') return;
    if (event.ctrlKey || event.metaKey) {
      event.preventDefault();
      this.submit();
      return;
    }
    if (isVariadic || event.shiftKey) return;
    event.preventDefault();
    const fields = this.fieldRefs();
    if (index + 1 < fields.length) {
      fields[index + 1]?.nativeElement.focus();
    } else {
      this.submit();
    }
  }

  protected openCodeEditor(arg: PromptTemplate['args'][number]): void {
    const current = this.valueFor(arg.name);
    const language = arg.codeLanguage?.trim() || 'text';
    const lines = current ? current.split('\n').length : 0;
    this.codeBlockModal.open({
      block: {
        index: 0,
        fence: '```',
        indent: '',
        language,
        info: language,
        code: current,
        startOffset: 0,
        endOffset: current.length,
        openLineIndex: 0,
        closeLineIndex: lines + 1,
        lineCount: lines,
      },
      totalBlocks: 1,
      onApply: (event) => {
        this.values.update((prev) => ({
          ...prev,
          [arg.name]: event.code,
        }));
      },
    });
  }

  protected onEscape(event: Event): void {
    if (this.codeBlockModal.isOpen()) {
      return;
    }
    event.preventDefault();
    this.dismiss.emit();
  }

  protected submit(): void {
    if (!this.canSubmit()) return;
    this.confirm.emit(this.renderedPreview());
  }
}
