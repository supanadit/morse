import {
  ChangeDetectionStrategy,
  Component,
  input,
  output,
} from '@angular/core';
import type {
  MorseToast,
  NotificationKind,
} from '../../services/notification.service';

const KIND_LABELS: Record<NotificationKind, string> = {
  interaction: 'Action needed',
  error: 'Turn failed',
  completed: 'Turn completed',
  queue: 'Queue paused',
  deleted: 'Session deleted',
  reconciled: 'Sessions reconciled',
};

@Component({
  selector: 'app-notification-toast',
  standalone: true,
  templateUrl: './notification-toast.html',
  styleUrl: './notification-toast.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NotificationToast {
  readonly toasts = input.required<MorseToast[]>();
  readonly queuedCount = input<number>(0);
  readonly openToast = output<MorseToast>();
  readonly dismissToast = output<MorseToast>();

  protected readonly kindLabels = KIND_LABELS;

  protected onOpen(toast: MorseToast, event: Event): void {
    event.stopPropagation();
    this.openToast.emit(toast);
  }

  protected onDismiss(toast: MorseToast, event: Event): void {
    event.stopPropagation();
    this.dismissToast.emit(toast);
  }
}
