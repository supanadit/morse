import type { SessionMessage, SessionTraceStep } from '@morse/protocol';

export interface AppendTextSegmentOptions {
  separateParagraphs?: boolean;
}

/**
 * Appends assistant text while keeping ordered `segments` synchronized with `message.text`.
 */
export function appendAssistantTextSegment(
  message: SessionMessage,
  chunk: string,
  options?: AppendTextSegmentOptions,
): void {
  if (!chunk) {
    return;
  }

  if (!message.segments) {
    message.segments = [];
  }

  const tail = message.segments.at(-1);
  const separateParagraphs = options?.separateParagraphs ?? false;
  const startingAfterSteps = tail?.kind === 'steps';

  if (
    message.text.length > 0 &&
    !message.text.endsWith('\n') &&
    !chunk.startsWith('\n') &&
    ((separateParagraphs && message.text.trim().length > 0) ||
      (startingAfterSteps &&
        message.text.trim().length > 0 &&
        chunk.trim().length > 0))
  ) {
    message.text += '\n\n';
  }
  message.text += chunk;

  if (tail && tail.kind === 'text') {
    if (
      separateParagraphs &&
      tail.text.length > 0 &&
      !tail.text.endsWith('\n') &&
      !chunk.startsWith('\n')
    ) {
      tail.text += '\n\n';
    }
    tail.text += chunk;
    return;
  }

  message.segments.push({ kind: 'text', text: chunk });
}

/**
 * Appends a trace step to `message.steps` and the trailing `steps` segment,
 * discarding any preceding whitespace-only text segment so consecutive actions
 * remain grouped together.
 */
export function appendAssistantStepSegment(
  message: SessionMessage,
  step: SessionTraceStep,
): void {
  if (!message.steps) {
    message.steps = [];
  }
  message.steps.push(step);

  if (!message.segments) {
    message.segments = [];
  }
  const last = message.segments.at(-1);
  if (last && last.kind === 'text' && last.text.trim().length === 0) {
    message.segments.pop();
  }

  const tail = message.segments.at(-1);
  if (tail && tail.kind === 'steps') {
    tail.steps.push(step);
    return;
  }

  message.segments.push({ kind: 'steps', steps: [step] });
}

/**
 * Returns the trailing thought step only if no non-whitespace text has appeared after it.
 */
export function trailingThoughtStep(
  message: SessionMessage,
): SessionTraceStep | undefined {
  if (!message.segments || message.segments.length === 0) {
    const last = message.steps?.at(-1);
    return last?.kind === 'thought' ? last : undefined;
  }

  const last = message.segments.at(-1);
  const effective =
    last && last.kind === 'text' && last.text.trim().length === 0
      ? message.segments.at(-2)
      : last;
  if (effective?.kind !== 'steps') {
    return undefined;
  }
  const step = effective.steps.at(-1);
  return step?.kind === 'thought' ? step : undefined;
}
