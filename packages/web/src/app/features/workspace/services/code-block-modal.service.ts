import { Injectable, computed, signal } from '@angular/core';
import type { CodeEditorApplyEvent } from '@features/workspace/components/code-editor-modal/code-editor-modal';
import type { ComposerCodeBlock } from '@features/composer/utils/composer-code-blocks';

export interface CodeBlockModalRequest {
  readonly block: ComposerCodeBlock;
  readonly totalBlocks: number;
  readonly onApply: (event: CodeEditorApplyEvent) => void;
  readonly onClose?: () => void;
}

/**
 * Shared coordinator for the top-level Code Block Editor modal so any
 * `MarkdownEditor` instance (ChatComposer, PinAnnotation, etc.) can launch
 * the same CodeMirror 6 modal above all popovers and pause global shortcuts.
 */
@Injectable({ providedIn: 'root' })
export class CodeBlockModalService {
  private readonly current = signal<CodeBlockModalRequest | null>(null);

  readonly active = this.current.asReadonly();
  readonly isOpen = computed(() => this.current() !== null);

  open(request: CodeBlockModalRequest): void {
    this.current.set(request);
  }

  apply(event: CodeEditorApplyEvent): void {
    const req = this.current();
    this.current.set(null);
    req?.onApply(event);
  }

  dismiss(): void {
    const req = this.current();
    this.current.set(null);
    req?.onClose?.();
  }
}
