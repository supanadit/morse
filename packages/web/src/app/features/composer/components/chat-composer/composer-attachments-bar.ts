import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
} from '@angular/core';
import type {
  EditorSelectionPayload,
  PromptAttachment,
} from '@morse/protocol';
import { formatFileSize } from '@features/composer/utils/file-attachments';
import {
  fileBaseName,
  fileIconKind,
  type FileIconKind,
} from '@shared/utils/file-tree';
import {
  isPathPin,
  pinRangeLabel,
  type CodePin,
  type PinMergePlan,
} from '@features/workspace/utils/pin';
import { FileIcon } from '@shared/ui/file-icon/file-icon';
import { NoteHoverDirective } from '@features/workspace/components/pin-annotation/note-hover.directive';
import type { PinNoteEditRequest } from './chat-composer';

/**
 * Renders the composer attachment strip: pinned code/path chips,
 * live editor selection pill, and attached image/file chips.
 */
@Component({
  selector: 'app-composer-attachments-bar',
  imports: [FileIcon, NoteHoverDirective],
  templateUrl: './composer-attachments-bar.html',
  styleUrl: './composer-attachments-bar.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ComposerAttachmentsBar {
  readonly pinnedCodes = input<readonly CodePin[]>([]);
  readonly liveSelection = input<EditorSelectionPayload | null>(null);
  readonly liveSelectionPlan = input<PinMergePlan | null>(null);
  readonly attachments = input<readonly PromptAttachment[]>([]);

  readonly pinLiveSelection = output<void>();
  readonly dismissLiveSelection = output<void>();
  readonly removePin = output<string>();
  readonly openPinFile = output<CodePin>();
  readonly editPinNote = output<PinNoteEditRequest>();
  readonly removeAttachment = output<string>();
  readonly previewImage = output<{ src: string; name: string }>();

  protected readonly formatSize = formatFileSize;

  protected formatSelectionPath(selection: EditorSelectionPayload): string {
    const raw = selection.relativePath || selection.filePath;
    if (raw.length <= 28) return raw;
    const parts = raw.split(/[\\/]/);
    const tail = parts.at(-1) ?? raw;
    return tail.length <= 26 ? `…/${tail}` : `…${tail.slice(-24)}`;
  }

  protected formatSelectionSpan(selection: EditorSelectionPayload): string {
    return pinRangeLabel(selection);
  }

  protected isSelectionMerge(): boolean {
    return this.liveSelectionPlan()?.kind === 'merge';
  }

  protected selectionActionLabel(selection: EditorSelectionPayload): string {
    const plan = this.liveSelectionPlan();
    if (plan?.kind === 'merge') {
      return `Merge → ${pinRangeLabel(plan.merged)}`;
    }
    return this.formatSelectionSpan(selection);
  }

  protected selectionTooltip(selection: EditorSelectionPayload): string {
    const plan = this.liveSelectionPlan();
    if (plan?.kind === 'merge') {
      const label = pinRangeLabel(plan.merged);
      const count = plan.colliding.length;
      const suffix = plan.note ? ' (existing notes preserved)' : '';
      return `${selection.relativePath} — Click to merge with ${count} overlapping ${count === 1 ? 'pin' : 'pins'} into ${label}${suffix}, or send directly to merge & include`;
    }
    return `${selection.relativePath} (${this.formatSelectionSpan(selection)}) — Click to pin, or send directly to include`;
  }

  protected formatPinName(pin: CodePin): string {
    const base = fileBaseName(pin.path);
    return pin.kind === 'dir' ? `${base}/` : base;
  }

  protected formatPinSpan(pin: CodePin): string {
    return pinRangeLabel(pin);
  }

  protected isPathPinItem(pin: CodePin): boolean {
    return isPathPin(pin);
  }

  protected pinIconKind(pin: CodePin): FileIconKind {
    return fileIconKind(pin.path, pin.kind === 'dir');
  }

  protected pinTooltip(pin: CodePin): string {
    if (pin.kind === 'dir') {
      return `${pin.path}/ — Click to annotate directory`;
    }
    const span = this.formatPinSpan(pin);
    if (span) {
      return `${pin.path} (${span}) — Click to jump to file`;
    }
    return `${pin.path} — Click to open file`;
  }

  protected onPinChipClick(pin: CodePin, event: MouseEvent): void {
    if (pin.kind === 'dir') {
      this.onEditPinNote(pin, event);
      return;
    }
    this.openPinFile.emit(pin);
  }

  protected onEditPinNote(pin: CodePin, event: MouseEvent): void {
    event.stopPropagation();
    const target = event.currentTarget as HTMLElement | null;
    const rect = target?.getBoundingClientRect();
    this.editPinNote.emit({
      pin,
      anchor: rect
        ? {
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
          }
        : { top: event.clientY, left: event.clientX, width: 0, height: 0 },
    });
  }

  protected isImage(att: PromptAttachment): boolean {
    return att.mimeType.startsWith('image/') && Boolean(att.dataUrl);
  }

  protected openImagePreview(att: PromptAttachment): void {
    if (!att.dataUrl || !att.mimeType.startsWith('image/')) return;
    this.previewImage.emit({ src: att.dataUrl, name: att.name });
  }

  protected attachmentIcon(att: PromptAttachment): string {
    if (att.mimeType.startsWith('audio/')) return '🎵';
    if (att.mimeType.startsWith('video/')) return '🎬';
    return '📎';
  }
}
