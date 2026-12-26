import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
} from '@angular/core';
import { DomSanitizer, type SafeHtml } from '@angular/platform-browser';
import type { ParsedPinChip } from '@features/transcript/utils/attached-files';
import { fileExtension } from '@shared/utils/file-tree';
import { renderMarkdown } from '@shared/utils/markdown';
import { safeBacktickFence } from '@features/workspace/utils/pin';

/**
 * Modal displaying the full details of a pinned code chip (file path, range,
 * syntax-highlighted snippet, and rendered Markdown note).
 */
@Component({
  selector: 'app-pin-detail-modal',
  templateUrl: './pin-detail-modal.html',
  styleUrl: './pin-detail-modal.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(document:keydown.escape)': 'onEscape()',
  },
})
export class PinDetailModal {
  readonly pin = input.required<ParsedPinChip>();
  readonly canOpenFile = input(false);

  readonly openFile = output<ParsedPinChip>();
  readonly dismiss = output<void>();

  private readonly sanitizer = inject(DomSanitizer);

  protected readonly codeHtml = computed<SafeHtml>(() => {
    const p = this.pin();
    if (p.code === undefined) return '';
    const fence = safeBacktickFence(p.code);
    const lang = p.lang ?? fileExtension(p.path);
    return this.sanitizer.bypassSecurityTrustHtml(
      renderMarkdown(`${fence}${lang}\n${p.code}\n${fence}`),
    );
  });

  protected readonly noteHtml = computed<SafeHtml>(() => {
    const note = this.pin().note;
    if (!note) return '';
    return this.sanitizer.bypassSecurityTrustHtml(renderMarkdown(note));
  });

  protected onEscape(): void {
    this.dismiss.emit();
  }

  protected onBodyClick(event: MouseEvent): void {
    const copyBtn = (event.target as HTMLElement | null)?.closest(
      '.md-copy-btn',
    ) as HTMLElement | null;
    if (!copyBtn) return;
    const codeText =
      copyBtn.closest('.md-code-block')?.querySelector('code')?.textContent ??
      '';
    if (!codeText) return;
    void navigator.clipboard?.writeText(codeText).then(() => {
      copyBtn.textContent = 'Copied';
      setTimeout(() => {
        copyBtn.textContent = 'Copy';
      }, 1500);
    });
  }
}
