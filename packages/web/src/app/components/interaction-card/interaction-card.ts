import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  output,
  signal,
} from '@angular/core';
import type {
  ElicitationAnswerValue,
  ElicitationField,
  PendingInteraction,
  PermissionOption,
  ResolveInteractionRequest,
} from '@morse/protocol';

export interface InteractionSubmitEvent {
  interactionId: string;
  resolution: ResolveInteractionRequest;
}

@Component({
  selector: 'app-interaction-card',
  standalone: true,
  templateUrl: './interaction-card.html',
  styleUrl: './interaction-card.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class InteractionCard {
  readonly interaction = input.required<PendingInteraction>();
  readonly pendingCount = input<number>(1);
  readonly busy = input<boolean>(false);

  readonly resolveInteraction = output<InteractionSubmitEvent>();

  protected readonly values = signal<Record<string, ElicitationAnswerValue>>({});
  protected readonly detailsExpanded = signal(false);

  protected readonly rawInputPreview = computed(() => {
    const raw = this.interaction().rawInput;
    if (raw === undefined || raw === null) {
      return '';
    }
    if (typeof raw === 'string') {
      return raw.trim();
    }
    try {
      const obj = raw as Record<string, unknown>;
      if (typeof obj['command'] === 'string' && obj['command'].trim()) {
        return obj['command'].trim();
      }
      if (typeof obj['path'] === 'string' && obj['path'].trim()) {
        return obj['path'].trim();
      }
      if (typeof obj['file_path'] === 'string' && obj['file_path'].trim()) {
        return obj['file_path'].trim();
      }
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  });

  protected readonly canSubmitForm = computed(() => {
    const current = this.interaction();
    if (current.kind !== 'elicitation') return false;
    const fields = current.fields ?? [];
    const map = this.values();
    for (const field of fields) {
      if (!field.required) continue;
      const val = map[field.name];
      if (val === undefined || val === null) return false;
      if (typeof val === 'string' && val.trim().length === 0) return false;
      if (Array.isArray(val) && val.length === 0) return false;
    }
    return true;
  });

  constructor() {
    effect(() => {
      const current = this.interaction();
      this.detailsExpanded.set(false);
      if (current.kind === 'elicitation') {
        const defaults: Record<string, ElicitationAnswerValue> = {};
        for (const field of current.fields ?? []) {
          if (field.defaultValue !== undefined) {
            defaults[field.name] = field.defaultValue;
          } else if (field.type === 'array') {
            defaults[field.name] = [];
          } else if (field.type === 'boolean') {
            defaults[field.name] = false;
          }
        }
        this.values.set(defaults);
      } else {
        this.values.set({});
      }
    });
  }

  protected onSelectPermission(option: PermissionOption): void {
    if (this.busy()) return;
    this.resolveInteraction.emit({
      interactionId: this.interaction().id,
      resolution: { action: 'select', optionId: option.optionId },
    });
  }

  protected onCancel(): void {
    if (this.busy()) return;
    this.resolveInteraction.emit({
      interactionId: this.interaction().id,
      resolution: { action: 'cancel' },
    });
  }

  protected onDecline(): void {
    if (this.busy()) return;
    this.resolveInteraction.emit({
      interactionId: this.interaction().id,
      resolution: { action: 'decline' },
    });
  }

  protected onSubmitForm(): void {
    if (this.busy() || !this.canSubmitForm()) return;
    const content: Record<string, ElicitationAnswerValue> = {};
    const fields = this.interaction().fields ?? [];
    const current = this.values();
    for (const field of fields) {
      const val = current[field.name];
      if (val === undefined) continue;
      if (field.type === 'number' || field.type === 'integer') {
        const num = typeof val === 'number' ? val : Number(val);
        if (Number.isFinite(num)) {
          content[field.name] = field.type === 'integer' ? Math.trunc(num) : num;
        }
      } else {
        content[field.name] = val;
      }
    }
    this.resolveInteraction.emit({
      interactionId: this.interaction().id,
      resolution: { action: 'accept', content },
    });
  }

  protected onSelectSingle(field: ElicitationField, value: string): void {
    this.values.update((prev) => ({ ...prev, [field.name]: value }));
  }

  protected onToggleMulti(field: ElicitationField, value: string): void {
    this.values.update((prev) => {
      const existing = Array.isArray(prev[field.name])
        ? [...(prev[field.name] as string[])]
        : [];
      const idx = existing.indexOf(value);
      if (idx >= 0) {
        existing.splice(idx, 1);
      } else {
        existing.push(value);
      }
      return { ...prev, [field.name]: existing };
    });
  }

  protected onSetBoolean(field: ElicitationField, value: boolean): void {
    this.values.update((prev) => ({ ...prev, [field.name]: value }));
  }

  protected onTextInput(field: ElicitationField, event: Event): void {
    const raw = (event.target as HTMLInputElement | HTMLTextAreaElement).value;
    if (field.type === 'number' || field.type === 'integer') {
      const parsed = raw.trim() === '' ? '' : Number(raw);
      this.values.update((prev) => ({
        ...prev,
        [field.name]: typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : raw,
      }));
      return;
    }
    this.values.update((prev) => ({ ...prev, [field.name]: raw }));
  }

  protected isSingleSelected(field: ElicitationField, value: string): boolean {
    return this.values()[field.name] === value;
  }

  protected isMultiSelected(field: ElicitationField, value: string): boolean {
    const cur = this.values()[field.name];
    return Array.isArray(cur) && cur.includes(value);
  }

  protected booleanValue(field: ElicitationField): boolean {
    return this.values()[field.name] === true;
  }

  protected stringValue(field: ElicitationField): string {
    const val = this.values()[field.name];
    if (val === undefined || val === null) return '';
    return String(val);
  }

  protected permissionButtonClass(option: PermissionOption): string {
    if (option.kind === 'allow_once' || option.kind === 'allow_always') {
      return option.kind === 'allow_once' ? 'ic-btn primary' : 'ic-btn accent';
    }
    if (option.kind === 'reject_once' || option.kind === 'reject_always') {
      return 'ic-btn danger';
    }
    return 'ic-btn';
  }

  protected toggleDetails(): void {
    this.detailsExpanded.update((v) => !v);
  }
}
