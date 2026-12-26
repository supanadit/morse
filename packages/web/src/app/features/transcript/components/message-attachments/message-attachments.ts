import {
  ChangeDetectionStrategy,
  Component,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import type { PromptAttachment } from '@morse/protocol';
import type { ParsedFileChip, ParsedPinChip } from '@features/transcript/utils/attached-files';
import { fileBaseName, fileIconKind, type FileIconKind } from '@shared/utils/file-tree';
import { renderMarkdown } from '@shared/utils/markdown';
import { FileIcon } from '@shared/ui/file-icon/file-icon';
import { NoteHoverDirective } from '@features/workspace/components/pin-annotation/note-hover.directive';

@Component({
  selector: 'app-message-attachments',
  imports: [FileIcon, NoteHoverDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="message-attachments">
      @for (pin of pins(); track pin.id) {
        <button
          type="button"
          class="msg-pin-chip"
          [appNoteHover]="pin.note"
          [title]="
            (pin.kind === 'dir' ? pin.path + '/' : pin.path) +
            (pin.range ? ' (' + pin.range + ')' : '') +
            ' — Click to view details'
          "
          (click)="openPin.emit(pin)"
        >
          @if (pin.kind === 'file' || pin.kind === 'dir') {
            <app-file-icon [kind]="pinChipIconKind(pin)" />
          } @else {
            <span class="msg-pin-dot" aria-hidden="true"></span>
          }
          <span class="msg-pin-name">{{ formatPinChipName(pin) }}</span>
          @if (pin.range) {
            <span class="msg-pin-span">{{ pin.range }}</span>
          }
          @if (pin.note) {
            <span class="msg-pin-note-icon" aria-hidden="true">✎</span>
          }
        </button>
      }
      @for (att of images(); track att.id) {
        <button
          type="button"
          class="msg-img-btn"
          [title]="'Preview ' + att.name"
          (click)="openImage.emit({ src: att.dataUrl!, name: att.name })"
        >
          <img
            [src]="att.dataUrl"
            [alt]="att.name"
            class="msg-img-thumb"
          />
        </button>
      }
      @for (file of files(); track file.id) {
        <div class="msg-file-chip-wrap">
          <button
            type="button"
            class="msg-file-chip"
            [class.expandable]="!!file.textContent"
            [class.expanded]="expandedFileChipId() === file.id"
            [title]="
              file.textContent
                ? 'Click to toggle preview of ' + file.name
                : file.name
            "
            (click)="toggleFileChip(file)"
          >
            <span class="msg-file-icon" aria-hidden="true">📎</span>
            <span class="msg-file-name">{{ file.name }}</span>
          </button>
          @if (expandedFileChipId() === file.id && file.textContent) {
            <div
              class="msg-file-preview md-content"
              [innerHTML]="renderHtml(file.textContent)"
            ></div>
          }
        </div>
      }
    </div>
  `,
  styles: `
    .message-attachments {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-bottom: 6px;
    }

    .msg-img-btn {
      padding: 0;
      border: 1px solid var(--border-subtle);
      border-radius: 8px;
      overflow: hidden;
      background: var(--surface-chrome);
      cursor: zoom-in;
      transition: border-color 140ms ease, transform 140ms ease;
    }

    .msg-img-btn:hover {
      border-color: var(--accent);
      transform: scale(1.01);
    }

    .msg-img-thumb {
      display: block;
      max-width: 240px;
      max-height: 180px;
      object-fit: cover;
    }

    .msg-file-chip-wrap {
      display: flex;
      flex-direction: column;
      gap: 6px;
      max-width: 100%;
    }

    .msg-file-chip {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      max-width: 100%;
      padding: 3px 8px;
      border: 1px solid var(--border-subtle);
      border-radius: 6px;
      background: var(--surface-elevated);
      color: var(--text-primary);
      font-family: var(--morse-font-mono);
      font-size: 11.5px;
      line-height: 1.4;
      text-align: left;
      cursor: default;
    }

    .msg-file-chip.expandable {
      cursor: pointer;
    }

    .msg-file-chip.expandable:hover,
    .msg-file-chip.expanded {
      border-color: var(--border-strong);
      background: var(--surface-hover);
    }

    .msg-file-icon {
      flex-shrink: 0;
      opacity: 0.8;
    }

    .msg-file-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .msg-file-preview {
      padding: 6px 8px;
      border: 1px solid var(--border-subtle);
      border-radius: 6px;
      background: var(--surface-chrome);
      font-size: 12px;
      max-height: 260px;
      overflow: auto;
    }

    .msg-pin-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      max-width: 100%;
      padding: 3px 8px;
      border: 1px solid color-mix(in srgb, var(--accent) 55%, transparent);
      border-radius: 6px;
      background: var(--accent-soft);
      color: var(--text-primary);
      font-family: var(--morse-font-mono);
      font-size: 11.5px;
      line-height: 1.4;
      text-align: left;
      cursor: pointer;
      transition: border-color 140ms ease, background 140ms ease;
    }

    .msg-pin-chip:hover {
      border-color: var(--accent);
      background: color-mix(in srgb, var(--accent) 18%, var(--surface-elevated));
    }

    .msg-pin-dot {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--accent);
      flex-shrink: 0;
    }

    .msg-pin-name {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .msg-pin-span {
      font-family: var(--morse-font-mono);
      font-size: 10.5px;
      color: var(--accent);
      flex-shrink: 0;
    }

    .msg-pin-note-icon {
      color: var(--accent);
      font-size: 10.5px;
      line-height: 1;
    }
  `,
})
export class MessageAttachments {
  private readonly sanitizer = inject(DomSanitizer);

  readonly pins = input<readonly ParsedPinChip[]>([]);
  readonly images = input<readonly PromptAttachment[]>([]);
  readonly files = input<readonly ParsedFileChip[]>([]);

  readonly openPin = output<ParsedPinChip>();
  readonly openImage = output<{ src: string; name: string }>();

  protected readonly expandedFileChipId = signal<string | null>(null);
  private readonly htmlCache = new Map<string, SafeHtml>();

  protected formatPinChipName(pin: ParsedPinChip): string {
    const base = fileBaseName(pin.path);
    return pin.kind === 'dir' ? `${base}/` : base;
  }

  protected pinChipIconKind(pin: ParsedPinChip): FileIconKind {
    return fileIconKind(pin.path, pin.kind === 'dir');
  }

  protected toggleFileChip(chip: ParsedFileChip): void {
    if (!chip.textContent) return;
    this.expandedFileChipId.update((cur) => (cur === chip.id ? null : chip.id));
  }

  protected renderHtml(text: string): SafeHtml {
    if (!text) return '';
    const cached = this.htmlCache.get(text);
    if (cached !== undefined) return cached;
    const safe = this.sanitizer.bypassSecurityTrustHtml(renderMarkdown(text));
    if (this.htmlCache.size >= 100) {
      const oldest = this.htmlCache.keys().next().value;
      if (oldest !== undefined) this.htmlCache.delete(oldest);
    }
    this.htmlCache.set(text, safe);
    return safe;
  }
}
