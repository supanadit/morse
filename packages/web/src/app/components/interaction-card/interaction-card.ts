import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  input,
  output,
  signal,
  untracked,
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

export interface QuestionStep {
  readonly primary: ElicitationField;
  /** Optional free-text companion field (e.g. `"Topic (other)"` / `q0_other`). */
  readonly otherField?: ElicitationField;
}

const GENERIC_QUESTION_LABELS = new Set(['question', 'questions']);

/**
 * Groups sibling `(other)` / `_other` free-text fields with their preceding
 * choice question so each logical question occupies a single stepper step.
 */
export function groupQuestionSteps(
  fields: readonly ElicitationField[],
): QuestionStep[] {
  const steps: QuestionStep[] = [];
  for (let i = 0; i < fields.length; i += 1) {
    const primary = fields[i]!;
    const next = fields[i + 1];
    if (next && isCompanionOtherField(primary, next)) {
      steps.push({ primary, otherField: next });
      i += 1;
    } else {
      steps.push({ primary });
    }
  }
  return steps;
}

function isCompanionOtherField(
  primary: ElicitationField,
  candidate: ElicitationField,
): boolean {
  if (!primary.options?.length) return false;
  if (candidate.type !== 'string' || candidate.options?.length) return false;

  const pName = primary.name.trim().toLowerCase();
  const cName = candidate.name.trim().toLowerCase();
  if (
    cName === `${pName}_other` ||
    cName === `${pName}-other` ||
    cName === `${pName}.other` ||
    cName === `${pName}other` ||
    cName === `${pName}_custom` ||
    cName === `${pName}-custom` ||
    cName === `${pName}custom`
  ) {
    return true;
  }

  const pTitle = primary.title.trim().toLowerCase();
  const cTitle = candidate.title.trim().toLowerCase();
  if (
    cTitle === 'other' ||
    cTitle === 'custom' ||
    cTitle === `${pTitle} (other)` ||
    cTitle === `${pTitle} (custom)` ||
    cTitle === `${pTitle} - other` ||
    cTitle === `${pTitle} - custom`
  ) {
    return true;
  }

  return false;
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
  protected readonly activeStepIndex = signal(0);
  protected readonly detailsExpanded = signal(false);

  protected readonly fields = computed<readonly ElicitationField[]>(() =>
    this.interaction().kind === 'elicitation'
      ? (this.interaction().fields ?? [])
      : [],
  );

  protected readonly steps = computed<readonly QuestionStep[]>(() =>
    groupQuestionSteps(this.fields()),
  );

  protected readonly isMultiStep = computed(() => this.steps().length > 1);

  protected readonly clampedStepIndex = computed(() => {
    const count = this.steps().length;
    if (count === 0) return 0;
    return Math.max(0, Math.min(this.activeStepIndex(), count - 1));
  });

  protected readonly activeStep = computed<QuestionStep | undefined>(
    () => this.steps()[this.clampedStepIndex()],
  );

  protected readonly isFirstStep = computed(() => this.clampedStepIndex() === 0);

  protected readonly isLastStep = computed(() => {
    const count = this.steps().length;
    return count <= 1 || this.clampedStepIndex() >= count - 1;
  });

  protected readonly headerTitle = computed(() => {
    const current = this.interaction();
    const rawTitle = current.title?.trim() ?? '';
    if (current.kind !== 'elicitation') {
      return rawTitle;
    }
    if (rawTitle && !GENERIC_QUESTION_LABELS.has(rawTitle.toLowerCase())) {
      return rawTitle;
    }
    const count = this.steps().length;
    if (count > 1) {
      return `Question ${this.clampedStepIndex() + 1} of ${count}`;
    }
    return '';
  });

  protected readonly headerDescription = computed(() => {
    const current = this.interaction();
    const desc = current.description?.trim() ?? '';
    if (!desc) return '';
    if (current.kind === 'elicitation') {
      const lower = desc.toLowerCase();
      if (
        GENERIC_QUESTION_LABELS.has(lower) ||
        lower === (current.title?.trim().toLowerCase() ?? '')
      ) {
        return '';
      }
    }
    return desc;
  });

  protected readonly answeredCount = computed(() => {
    const map = this.values();
    let count = 0;
    for (const step of this.steps()) {
      if (isStepComplete(step, map)) {
        count += 1;
      }
    }
    return count;
  });

  protected readonly allStepsAnswered = computed(() => {
    const total = this.steps().length;
    return total > 0 && this.answeredCount() === total;
  });

  protected readonly progressPercent = computed(() => {
    const total = this.steps().length;
    if (total === 0) return 0;
    return Math.round((this.answeredCount() / total) * 100);
  });

  protected readonly firstUnansweredRequiredIndex = computed<number>(() => {
    const steps = this.steps();
    const map = this.values();
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i]!;
      const requiresAnswer = Boolean(
        step.primary.required || step.otherField?.required,
      );
      if (requiresAnswer && !isStepComplete(step, map)) {
        return i;
      }
    }
    return -1;
  });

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
    return this.firstUnansweredRequiredIndex() === -1;
  });

  /**
   * Show `Submit` on the final step, OR from any step once every question has
   * been answered (so revising an earlier answer doesn't force clicking Next
   * through the rest of the wizard).
   */
  protected readonly showSubmitButton = computed(
    () =>
      this.isLastStep() || (this.allStepsAnswered() && this.canSubmitForm()),
  );

  constructor() {
    effect(() => {
      const current = this.interaction();
      untracked(() => {
        this.detailsExpanded.set(false);
        this.activeStepIndex.set(0);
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
    });
  }

  protected goToStep(index: number): void {
    const count = this.steps().length;
    if (count === 0) return;
    this.activeStepIndex.set(Math.max(0, Math.min(index, count - 1)));
  }

  protected goPrevStep(): void {
    if (!this.isFirstStep()) {
      this.activeStepIndex.update((i) => Math.max(0, i - 1));
    }
  }

  protected goNextStep(): void {
    if (!this.isLastStep()) {
      this.activeStepIndex.update((i) =>
        Math.min(this.steps().length - 1, i + 1),
      );
    }
  }

  protected onInputEnter(): void {
    if (!this.isLastStep()) {
      this.goNextStep();
      return;
    }
    this.onSubmitForm();
  }

  protected onTextareaKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      this.onInputEnter();
    }
  }

  protected onTextareaResize(event: Event): void {
    autoResizeTextarea(event.target as HTMLTextAreaElement | null);
  }

  protected isStepAnswered(step: QuestionStep): boolean {
    return isStepComplete(step, this.values());
  }

  protected stepTooltip(step: QuestionStep, index: number): string {
    const answer = summarizeStepAnswer(step, this.values());
    const label = `${index + 1}. ${step.primary.title}`;
    return answer ? `${label} — ${answer}` : label;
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
    const current = this.values();

    for (const step of this.steps()) {
      const primary = step.primary;
      const primaryVal = current[primary.name];
      const primaryAnswered = isFieldAnswered(primary, primaryVal);

      if (primaryAnswered && primaryVal !== undefined) {
        if (primary.type === 'number' || primary.type === 'integer') {
          const num =
            typeof primaryVal === 'number' ? primaryVal : Number(primaryVal);
          if (Number.isFinite(num)) {
            content[primary.name] =
              primary.type === 'integer' ? Math.trunc(num) : num;
          }
        } else {
          content[primary.name] = primaryVal;
        }
      }

      const other = step.otherField;
      if (other) {
        const otherVal = current[other.name];
        const includeOther = primary.multiple || !primaryAnswered;
        if (
          includeOther &&
          typeof otherVal === 'string' &&
          otherVal.trim().length > 0
        ) {
          content[other.name] = otherVal;
        }
      }
    }

    this.resolveInteraction.emit({
      interactionId: this.interaction().id,
      resolution: { action: 'accept', content },
    });
  }

  protected onSelectSingle(step: QuestionStep, value: string): void {
    // Preserve any text the user already typed in the companion `Other` input
    // so an accidental click never destroys their draft.
    this.values.update((prev) => ({ ...prev, [step.primary.name]: value }));
  }

  protected onActivateOther(step: QuestionStep): void {
    if (!step.otherField || step.primary.multiple || step.primary.required) {
      return;
    }
    this.values.update((prev) => {
      if (!(step.primary.name in prev)) return prev;
      const next = { ...prev };
      delete next[step.primary.name];
      return next;
    });
  }

  protected onOtherTextInput(step: QuestionStep, event: Event): void {
    const other = step.otherField;
    if (!other) return;
    const el = event.target as HTMLTextAreaElement;
    autoResizeTextarea(el);
    const raw = el.value;
    this.values.update((prev) => {
      const next = { ...prev, [other.name]: raw };
      if (!step.primary.multiple && raw.trim().length > 0 && !step.primary.required) {
        delete next[step.primary.name];
      }
      return next;
    });
  }

  protected isOtherActive(step: QuestionStep): boolean {
    const other = step.otherField;
    if (!other) return false;
    const map = this.values();
    if (!isFieldAnswered(other, map[other.name])) {
      return false;
    }
    if (!step.primary.multiple && isFieldAnswered(step.primary, map[step.primary.name])) {
      return false;
    }
    return true;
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
    const el = event.target as HTMLInputElement | HTMLTextAreaElement;
    if (el instanceof HTMLTextAreaElement) {
      autoResizeTextarea(el);
    }
    const raw = el.value;
    if (field.type === 'number' || field.type === 'integer') {
      const parsed = raw.trim() === '' ? '' : Number(raw);
      this.values.update((prev) => ({
        ...prev,
        [field.name]:
          typeof parsed === 'number' && Number.isFinite(parsed) ? parsed : raw,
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

function isStepComplete(
  step: QuestionStep,
  map: Record<string, ElicitationAnswerValue>,
): boolean {
  if (isFieldAnswered(step.primary, map[step.primary.name])) {
    return true;
  }
  if (step.otherField && isFieldAnswered(step.otherField, map[step.otherField.name])) {
    return true;
  }
  return false;
}

function isFieldAnswered(
  field: ElicitationField,
  val: ElicitationAnswerValue | undefined,
): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'number') return Number.isFinite(val);
  if (typeof val === 'boolean') return true;
  return Boolean(field);
}

function summarizeStepAnswer(
  step: QuestionStep,
  map: Record<string, ElicitationAnswerValue>,
): string {
  const parts: string[] = [];
  const primaryText = summarizeFieldAnswer(step.primary, map[step.primary.name]);
  if (primaryText) parts.push(primaryText);
  if (step.otherField && (step.primary.multiple || !primaryText)) {
    const otherText = summarizeFieldAnswer(
      step.otherField,
      map[step.otherField.name],
    );
    if (otherText) parts.push(otherText);
  }
  return parts.join(', ');
}

function summarizeFieldAnswer(
  field: ElicitationField,
  val: ElicitationAnswerValue | undefined,
): string {
  if (!isFieldAnswered(field, val)) return '';
  if (typeof val === 'boolean') return val ? 'Yes' : 'No';
  if (Array.isArray(val)) {
    const labels = val.map(
      (v) => field.options?.find((o) => o.value === v)?.label ?? v,
    );
    return labels.join(', ');
  }
  const str = String(val);
  return field.options?.find((o) => o.value === str)?.label ?? str;
}

const MAX_TEXTAREA_HEIGHT_PX = 160;

function autoResizeTextarea(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX)}px`;
}
