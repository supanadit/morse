import {
  ChangeDetectionStrategy,
  Component,
  type ElementRef,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import type {
  SessionActivity,
  SessionDetail,
  SessionMessage,
  SessionMessageSegment,
} from '@morse/protocol';
import { DiagramCanvasService } from '@features/transcript/services/diagram-canvas.service';
import { EngineCatalogService } from '@features/sessions/services/engine-catalog.service';
import { relativePathWithinWorkspace } from '@shared/domain/workspace-paths';
import {
  parseUserMessage,
  type ParsedPinChip,
  type ParsedUserMessage,
} from '@shared/domain/attached-files';
import { parseLineRangeFragment } from '@shared/domain/pin';
import {
  parseHermesInjectedContext,
  type HermesContextPart,
} from '@shared/domain/hermes-injected-context';
import { renderMarkdown } from '@shared/utils/markdown';
import type { ModelOption } from '@shared/domain/model-option';
import type { ImagePreviewItem } from '@shared/ui/image-lightbox-modal/image-lightbox-modal.models';
import { MessageAttachments } from '@features/transcript/components/message-attachments/message-attachments';
import { TranscriptDivider } from '@features/transcript/components/transcript-divider/transcript-divider';
import { HermesContextBlock } from '@features/transcript/components/hermes-context-block/hermes-context-block';
import { TurnMinimap } from '@features/transcript/components/turn-minimap/turn-minimap';
import { TurnTrace } from '@features/transcript/components/turn-trace/turn-trace';
import type { TurnMinimapItem } from '@shared/domain/session-ui-events';
import type {
  TranscriptEditSubmitEvent,
  TranscriptFileOpenEvent,
} from '@features/transcript/models/transcript.models';

/**
 * Renders the scrollable session transcript, message attachments/dividers,
 * inline user-message editing, markdown delegation, diagram canvas hook,
 * and turn minimap navigation.
 */
@Component({
  selector: 'app-transcript-view',
  imports: [
    TurnTrace,
    TurnMinimap,
    TranscriptDivider,
    HermesContextBlock,
    MessageAttachments,
  ],
  templateUrl: './transcript-view.html',
  styleUrl: './transcript-view.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class TranscriptView {
  private readonly sanitizer = inject(DomSanitizer);
  private readonly diagramCanvas = inject(DiagramCanvasService);
  private readonly engineCatalog = inject(EngineCatalogService);

  readonly session = input.required<SessionDetail>();
  readonly streaming = input(false);
  readonly activity = input<SessionActivity | null>(null);
  readonly loadingOlder = input(false);
  readonly bottomPad = input(216);
  readonly userTurns = input<TurnMinimapItem[]>([]);
  readonly activeTurnId = input<string | null>(null);
  readonly showWebChrome = input(true);
  readonly workspaceCwd = input<string | undefined>(undefined);
  readonly canEdit = input(false);
  readonly canFork = input(false);
  readonly messageActionBusyId = input<string | null>(null);
  readonly selectedModel = input('default');
  readonly models = input<readonly ModelOption[]>([]);
  readonly thinkingLevels = input<readonly ModelOption[]>([]);

  readonly scrollEvent = output<void>();
  readonly loadOlder = output<void>();
  readonly openPin = output<ParsedPinChip>();
  readonly openImage = output<ImagePreviewItem>();
  readonly openFile = output<TranscriptFileOpenEvent>();
  readonly editSubmit = output<TranscriptEditSubmitEvent>();
  readonly forkMessage = output<SessionMessage>();
  readonly selectTurn = output<string>();
  readonly jumpLatest = output<void>();

  private readonly transcriptRef =
    viewChild<ElementRef<HTMLElement>>('transcriptEl');

  private readonly safeHtmlCache = new Map<string, SafeHtml>();
  private readonly messageBodyCache = new Map<string, HermesContextPart[]>();
  protected readonly copiedMessageId = signal<string | null>(null);
  protected readonly editingMessageId = signal<string | null>(null);
  protected readonly editingMessageText = signal('');

  constructor() {
    effect((onCleanup) => {
      const el = this.transcriptRef()?.nativeElement;
      if (!el) return;
      const detach = this.diagramCanvas.attach(el);
      onCleanup(detach);
    });
  }

  get scrollElement(): HTMLElement | undefined {
    return this.transcriptRef()?.nativeElement;
  }

  cancelEdit(): void {
    this.editingMessageId.set(null);
    this.editingMessageText.set('');
  }

  protected parseUserMessageView(message: SessionMessage): ParsedUserMessage {
    return parseUserMessage(message);
  }

  protected parseMessageBody(
    text: string,
    message: SessionMessage,
  ): HermesContextPart[] {
    if (!text) return [];
    const engineId = message.engineId ?? this.session().engineId;
    if (engineId !== 'hermes') {
      return [{ kind: 'text', text }];
    }
    const cached = this.messageBodyCache.get(text);
    if (cached !== undefined) {
      return cached;
    }
    const parts = parseHermesInjectedContext(text);
    if (this.messageBodyCache.size >= 400) {
      const oldest = this.messageBodyCache.keys().next().value;
      if (oldest !== undefined) {
        this.messageBodyCache.delete(oldest);
      }
    }
    this.messageBodyCache.set(text, parts);
    return parts;
  }

  protected renderMessageHtml(text: string): SafeHtml {
    if (!text) return '';
    const cached = this.safeHtmlCache.get(text);
    if (cached !== undefined) {
      return cached;
    }
    const safe = this.sanitizer.bypassSecurityTrustHtml(renderMarkdown(text));
    if (this.safeHtmlCache.size >= 400) {
      const oldest = this.safeHtmlCache.keys().next().value;
      if (oldest !== undefined) {
        this.safeHtmlCache.delete(oldest);
      }
    }
    this.safeHtmlCache.set(text, safe);
    return safe;
  }

  protected onTranscriptClick(event: MouseEvent): void {
    const target = event.target as HTMLElement | null;
    if (this.tryOpenTranscriptFileChip(target, event)) {
      return;
    }

    const copyBtn = target?.closest('.md-copy-btn') as HTMLElement | null;
    if (!copyBtn) {
      return;
    }
    const block = copyBtn.closest('.md-code-block');
    const codeText = block?.querySelector('code')?.textContent ?? '';
    if (!codeText) {
      return;
    }
    void navigator.clipboard?.writeText(codeText).then(() => {
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1500);
    });
  }

  protected onTranscriptKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' && event.key !== ' ') {
      return;
    }
    const target = event.target as HTMLElement | null;
    this.tryOpenTranscriptFileChip(target, event);
  }

  private tryOpenTranscriptFileChip(
    target: HTMLElement | null,
    event: Event,
  ): boolean {
    const fileChip = target?.closest('.md-file-chip') as HTMLElement | null;
    if (!fileChip || !this.showWebChrome()) {
      return false;
    }
    let rawPath = fileChip.getAttribute('data-file-path') ?? '';
    let rawLine = fileChip.getAttribute('data-file-line') ?? undefined;
    if (!rawPath) {
      const title = fileChip.getAttribute('title') ?? '';
      const titleMatch = /^(.*?)(?::(L?\d+(?:-L?\d+)?))?$/i.exec(title.trim());
      if (titleMatch?.[1]) {
        rawPath = titleMatch[1];
        rawLine ??= titleMatch[2];
      }
    }
    const cwd = this.workspaceCwd();
    if (!rawPath || !cwd) {
      return false;
    }
    const rel =
      relativePathWithinWorkspace(rawPath, cwd) ??
      (!rawPath.startsWith('/') && !/^[a-zA-Z]:/.test(rawPath)
        ? rawPath
        : undefined);
    if (!rel) {
      return false;
    }
    event.preventDefault();
    const range = parseLineRangeFragment(rawLine);
    this.openFile.emit({
      cwd,
      path: rel,
      ...(range?.startLine !== undefined ? { startLine: range.startLine } : {}),
      ...(range?.endLine !== undefined ? { endLine: range.endLine } : {}),
    });
    return true;
  }

  protected isSegmentStreaming(
    isLastMessage: boolean,
    isLastSegment: boolean,
    segment: SessionMessageSegment,
  ): boolean {
    if (!this.streaming() || !isLastMessage || segment.kind !== 'steps') {
      return false;
    }
    return isLastSegment || segment.steps.some((s) => s.status === 'running');
  }

  protected formatMessageTime(iso: string): string {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  protected formatEngineName(engineId: string | undefined): string {
    return this.engineCatalog.formatEngineName(engineId);
  }

  protected formatMessageEngineLabel(message: SessionMessage): string | null {
    const id = message.engineId ?? this.session().engineId;
    return id ? this.formatEngineName(id) : null;
  }

  protected formatMessageModelLabel(message: SessionMessage): string | null {
    const activeEngineId = this.session().engineId;
    const sameEngine = !message.engineId || message.engineId === activeEngineId;
    return this.engineCatalog.formatModelLabel(
      message.model,
      this.selectedModel(),
      this.models(),
      sameEngine,
    );
  }

  protected formatThinkingLabel(level: string | undefined): string | null {
    return this.engineCatalog.formatThinkingLabel(level, this.thinkingLevels());
  }

  protected formatMessageMetaTooltip(message: SessionMessage): string {
    const parts: string[] = [];
    const engineName = this.formatMessageEngineLabel(message);
    if (engineName) parts.push(engineName);
    if (message.model) parts.push(message.model);
    if (message.thinkingLevel) parts.push(`thinking: ${message.thinkingLevel}`);
    const date = new Date(message.createdAt);
    if (!Number.isNaN(date.getTime())) {
      parts.push(date.toLocaleString());
    }
    return parts.join(' · ');
  }

  protected copyMessage(message: SessionMessage): void {
    if (!message.text) return;
    void navigator.clipboard?.writeText(message.text).then(() => {
      this.copiedMessageId.set(message.id);
      setTimeout(() => {
        if (this.copiedMessageId() === message.id) {
          this.copiedMessageId.set(null);
        }
      }, 1500);
    });
  }

  protected startEditUserMessage(message: SessionMessage): void {
    if (!this.canEdit()) return;
    this.editingMessageId.set(message.id);
    this.editingMessageText.set(message.text);
    setTimeout(() => {
      const box = this.transcriptRef()?.nativeElement.querySelector<HTMLTextAreaElement>(
        '.user-edit-input',
      );
      if (box) {
        box.focus();
        const end = box.value.length;
        box.setSelectionRange(end, end);
      }
    }, 0);
  }

  protected onEditUserMessageInput(event: Event): void {
    this.editingMessageText.set((event.target as HTMLTextAreaElement).value);
  }

  protected onEditUserMessageKeydown(
    event: KeyboardEvent,
    message: SessionMessage,
  ): void {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.submitEditUserMessage(message);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      this.cancelEdit();
    }
  }

  protected submitEditUserMessage(message: SessionMessage): void {
    const text = this.editingMessageText().trim();
    if (!text && !message.attachments?.length) {
      return;
    }
    this.cancelEdit();
    this.editSubmit.emit({ message, text });
  }
}
