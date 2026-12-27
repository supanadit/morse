import { Injectable, signal } from '@angular/core';
import type { PinNoteEditRequest } from '@features/composer/components/chat-composer/chat-composer';
import type { PendingPromptTemplateRequest } from '@features/prompts/components/prompt-args-modal/prompt-args-modal';
import type { ParsedPinChip } from '@features/transcript/utils/attached-files';
import type { CompactConfirmRequest } from '@shared/ui/compact-confirm-modal/compact-confirm-modal';
import type { ImagePreviewItem } from '@shared/ui/image-lightbox-modal/image-lightbox-modal';

export interface TuiModalState {
  engineId: string;
  actionId: string;
  title: string;
  cwd?: string;
}

/**
 * Centralizes workbench modal/overlay signals, open/close transitions, and
 * Escape key priority ordering for the root workbench shell.
 */
@Injectable({ providedIn: 'root' })
export class WorkbenchOverlayService {
  readonly activeTuiModal = signal<TuiModalState | null>(null);
  readonly editingComposerPin = signal<PinNoteEditRequest | null>(null);
  readonly previewingImage = signal<ImagePreviewItem | null>(null);
  readonly previewingPin = signal<ParsedPinChip | null>(null);
  readonly compactConfirm = signal<CompactConfirmRequest | null>(null);
  readonly paletteOpen = signal(false);
  readonly paletteInitialQuery = signal('');
  readonly findInFilesOpen = signal(false);
  readonly findInFilesInitialQuery = signal('');
  readonly findInFilesInitialDir = signal('');
  readonly keysModalOpen = signal(false);
  readonly projectPickerOpen = signal(false);
  readonly pendingPromptTemplate = signal<PendingPromptTemplateRequest | null>(
    null,
  );

  openCommandPalette(initialQuery = ''): void {
    this.paletteInitialQuery.set(initialQuery);
    this.paletteOpen.set(true);
  }

  closeCommandPalette(): void {
    this.paletteOpen.set(false);
    this.paletteInitialQuery.set('');
  }

  openFindInFiles(initialQuery = '', initialDir = ''): void {
    this.findInFilesInitialQuery.set(initialQuery);
    this.findInFilesInitialDir.set(initialDir);
    this.findInFilesOpen.set(true);
  }

  closeFindInFiles(): void {
    this.findInFilesOpen.set(false);
    this.findInFilesInitialQuery.set('');
  }

  openKeysModal(): void {
    this.keysModalOpen.set(true);
  }

  closeKeysModal(): void {
    this.keysModalOpen.set(false);
  }

  openProjectPicker(): void {
    this.projectPickerOpen.set(true);
  }

  closeProjectPicker(): void {
    this.projectPickerOpen.set(false);
  }

  openPromptTemplateArgs(req: PendingPromptTemplateRequest): void {
    this.pendingPromptTemplate.set(req);
  }

  closePromptTemplateArgs(): void {
    this.pendingPromptTemplate.set(null);
  }

  openImagePreview(image: ImagePreviewItem): void {
    this.previewingImage.set(image);
  }

  closeImagePreview(): void {
    this.previewingImage.set(null);
  }

  openPinPreview(pin: ParsedPinChip): void {
    this.previewingPin.set(pin);
  }

  closePinPreview(): void {
    this.previewingPin.set(null);
  }

  openCompactConfirm(req: CompactConfirmRequest): void {
    this.compactConfirm.set(req);
  }

  closeCompactConfirm(): void {
    this.compactConfirm.set(null);
  }

  openTuiModal(modal: TuiModalState): void {
    this.activeTuiModal.set(modal);
  }

  closeTuiModal(): void {
    this.activeTuiModal.set(null);
  }

  openComposerPinNote(req: PinNoteEditRequest): void {
    this.editingComposerPin.set(req);
  }

  closeComposerPinNote(): void {
    this.editingComposerPin.set(null);
  }

  hasAnyOverlay(codeBlockModalOpen: boolean): boolean {
    return (
      this.activeTuiModal() !== null ||
      codeBlockModalOpen ||
      this.editingComposerPin() !== null ||
      this.paletteOpen() ||
      this.findInFilesOpen() ||
      this.keysModalOpen() ||
      this.projectPickerOpen() ||
      this.pendingPromptTemplate() !== null ||
      this.previewingImage() !== null ||
      this.previewingPin() !== null ||
      this.compactConfirm() !== null
    );
  }

  /**
   * Handles global Escape according to overlay priority.
   * - `'closed'`: a shell-owned overlay was closed.
   * - `'blocked'`: a self-managed overlay is open; callers should not close drawers.
   * - `'none'`: no overlay is open.
   */
  handleEscape(codeBlockModalOpen: boolean): 'closed' | 'blocked' | 'none' {
    if (
      this.activeTuiModal() ||
      codeBlockModalOpen ||
      this.editingComposerPin() ||
      this.pendingPromptTemplate()
    ) {
      return 'blocked';
    }
    if (this.paletteOpen()) {
      this.closeCommandPalette();
      return 'closed';
    }
    if (this.findInFilesOpen()) {
      this.closeFindInFiles();
      return 'closed';
    }
    if (this.keysModalOpen()) {
      this.closeKeysModal();
      return 'closed';
    }
    if (this.previewingPin()) {
      return 'blocked';
    }
    if (this.previewingImage()) {
      this.closeImagePreview();
      return 'closed';
    }
    return 'none';
  }
}
