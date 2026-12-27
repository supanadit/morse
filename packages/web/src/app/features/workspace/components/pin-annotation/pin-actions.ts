import {
  ChangeDetectionStrategy,
  Component,
  computed,
  input,
  output,
} from '@angular/core';
import { noteFirstLineLabel } from '@shared/domain/pin';
import { NoteHoverDirective } from '@shared/ui/note-hover/note-hover.directive';

/**
 * Floating `Notes` / `Cancel` action pair anchored to a pinned code range in
 * the code viewer or diff view.
 */
@Component({
  selector: 'app-pin-actions',
  imports: [NoteHoverDirective],
  templateUrl: './pin-actions.html',
  styleUrl: './pin-actions.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PinActions {
  readonly note = input<string | undefined>(undefined);
  readonly target = input<string>('');

  readonly edit = output<HTMLElement>();
  // eslint-disable-next-line @angular-eslint/no-output-native -- preserved public API
  readonly cancel = output<void>();

  protected readonly hasNote = computed(() => (this.note() ?? '').trim().length > 0);
  protected readonly label = computed(() => noteFirstLineLabel(this.note()));

  protected onEdit(event: MouseEvent): void {
    event.stopPropagation();
    if (event.currentTarget instanceof HTMLElement) {
      this.edit.emit(event.currentTarget);
    }
  }

  protected onCancel(event: MouseEvent): void {
    event.stopPropagation();
    this.cancel.emit();
  }
}
