import { ChangeDetectionStrategy, Component, input, output, signal } from '@angular/core';
import type { QueuePauseReason, QueuedPromptItem } from '@morse/protocol';
import type { ModelOption } from '@shared/domain/model-option';

@Component({
  selector: 'app-queued-prompts-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './queued-prompts-panel.html',
  styleUrl: './queued-prompts-panel.css',
})
export class QueuedPromptsPanel {
  readonly queue = input.required<QueuedPromptItem[]>();
  readonly queuePaused = input<QueuePauseReason | null>(null);
  readonly models = input<ModelOption[]>([]);

  readonly edit = output<QueuedPromptItem>();
  readonly sendNow = output<string>();
  readonly remove = output<string>();
  readonly reorder = output<{ itemId: string; targetId: string }>();
  readonly continueQueue = output<void>();
  readonly continueAnswer = output<void>();

  protected readonly queueOpen = signal(true);
  protected readonly draggingQueueId = signal<string | null>(null);
  protected readonly dragOverQueueId = signal<string | null>(null);

  protected toggleQueue(): void {
    this.queueOpen.update((v) => !v);
  }

  protected queuedModelLabel(item: QueuedPromptItem): string | undefined {
    if (!item.model) return undefined;
    return this.models().find((m) => m.id === item.model)?.label ?? item.model;
  }

  protected onQueueDragStart(event: DragEvent, item: QueuedPromptItem): void {
    this.draggingQueueId.set(item.id);
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', item.id);
    }
  }

  protected onQueueDragOver(event: DragEvent, target: QueuedPromptItem): void {
    const sourceId = this.draggingQueueId();
    if (!sourceId || sourceId === target.id) return;
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    this.dragOverQueueId.set(target.id);
  }

  protected onQueueDrop(event: DragEvent, target: QueuedPromptItem): void {
    event.preventDefault();
    const sourceId = this.draggingQueueId();
    this.draggingQueueId.set(null);
    this.dragOverQueueId.set(null);
    if (!sourceId || sourceId === target.id) return;
    this.reorder.emit({ itemId: sourceId, targetId: target.id });
  }

  protected onQueueDragEnd(): void {
    this.draggingQueueId.set(null);
    this.dragOverQueueId.set(null);
  }
}
