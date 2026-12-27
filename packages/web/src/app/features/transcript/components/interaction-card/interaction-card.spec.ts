import { TestBed } from '@angular/core/testing';
import type { PendingInteraction } from '@morse/protocol';
import { describe, expect, it } from 'vitest';
import { InteractionCard, groupQuestionSteps } from './interaction-card';
import type { InteractionSubmitEvent } from '@shared/domain/session-ui-events';

const MULTI_QUESTION_WITH_OTHER: PendingInteraction = {
  id: 'int-1',
  sessionId: 'sess-1',
  kind: 'elicitation',
  title: 'Question',
  description: 'Questions',
  createdAt: '2026-12-26T00:00:00.000Z',
  fields: [
    {
      name: 'q0',
      title: 'Morning or Night',
      description: 'When does your brain work best?',
      type: 'string',
      required: false,
      options: [
        { value: 'Morning person', label: 'Morning person', description: 'Up early' },
        { value: 'Night owl', label: 'Night owl', description: 'Peak focus after dark' },
      ],
    },
    {
      name: 'q0_other',
      title: 'Morning or Night (other)',
      type: 'string',
      required: false,
    },
    {
      name: 'q1',
      title: 'Superpower',
      type: 'array',
      multiple: true,
      required: true,
      options: [
        { value: 'flight', label: 'Flight' },
        { value: 'invisibility', label: 'Invisibility' },
      ],
    },
    {
      name: 'q1_other',
      title: 'Superpower (other)',
      type: 'string',
      required: false,
    },
    {
      name: 'q2',
      title: 'Extra Note',
      type: 'string',
      required: false,
    },
  ],
};

describe('InteractionCard stepper', () => {
  it('merges companion (other) text fields into their parent question step', () => {
    const steps = groupQuestionSteps(MULTI_QUESTION_WITH_OTHER.fields ?? []);
    expect(steps).toHaveLength(3);
    expect(steps[0]?.primary.name).toBe('q0');
    expect(steps[0]?.otherField?.name).toBe('q0_other');
    expect(steps[1]?.primary.name).toBe('q1');
    expect(steps[1]?.otherField?.name).toBe('q1_other');
    expect(steps[2]?.primary.name).toBe('q2');
    expect(steps[2]?.otherField).toBeUndefined();
  });

  it('renders inline Other input, lets users jump/revise answers, and submits clean payloads', () => {
    const fixture = TestBed.createComponent(InteractionCard);
    fixture.componentRef.setInput('interaction', MULTI_QUESTION_WITH_OTHER);
    const submitted: InteractionSubmitEvent[] = [];
    fixture.componentInstance.resolveInteraction.subscribe((ev) =>
      submitted.push(ev),
    );
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;

    // 3 logical steps, NOT 5!
    const pills = () =>
      Array.from(el.querySelectorAll<HTMLButtonElement>('.ic-step-pill'));
    expect(pills()).toHaveLength(3);
    expect(el.querySelector('.ic-title')?.textContent?.trim()).toBe(
      'Question 1 of 3',
    );
    expect(el.querySelector('.ic-desc')).toBeNull();

    // On Q1 before answering everything, Next is primary and Submit is hidden
    const footerButtons = () =>
      Array.from(el.querySelectorAll<HTMLButtonElement>('.ic-footer button'));
    expect(footerButtons().some((b) => b.textContent?.trim() === 'Submit')).toBe(
      false,
    );

    // Pick preset on Q1, then change mind by typing into inline Other input
    el.querySelectorAll<HTMLButtonElement>('button.ic-option')[0]!.click();
    fixture.detectChanges();
    expect(pills()[0]!.classList.contains('answered')).toBe(true);

    const otherInput = el.querySelector<HTMLTextAreaElement>('.ic-other-input')!;
    expect(otherInput).toBeTruthy();
    otherInput.value = 'Afternoon slump survivor';
    otherInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    // Advance to Q2, pick Flight + custom Other
    footerButtons()
      .find((b) => b.textContent?.includes('Next'))!
      .click();
    fixture.detectChanges();
    expect(el.querySelector('.ic-field-label')?.textContent).toContain(
      'Superpower',
    );
    el.querySelectorAll<HTMLButtonElement>('button.ic-option')[0]!.click();
    const q2Other = el.querySelector<HTMLTextAreaElement>('.ic-other-input')!;
    q2Other.value = 'Teleportation';
    q2Other.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    // Jump straight to Q3 and submit
    pills()[2]!.click();
    fixture.detectChanges();
    const submitBtn = footerButtons().find(
      (b) => b.textContent?.trim() === 'Submit',
    )!;
    expect(submitBtn.disabled).toBe(false);
    submitBtn.click();

    expect(submitted).toEqual([
      {
        interactionId: 'int-1',
        resolution: {
          action: 'accept',
          content: {
            q0_other: 'Afternoon slump survivor',
            q1: ['flight'],
            q1_other: 'Teleportation',
          },
        },
      },
    ]);
  });

  it('offers a Review Qn shortcut when jumping to the final step with an unanswered required step', () => {
    const fixture = TestBed.createComponent(InteractionCard);
    fixture.componentRef.setInput('interaction', MULTI_QUESTION_WITH_OTHER);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const pills = el.querySelectorAll<HTMLButtonElement>('.ic-step-pill');

    // Jump to Q3 while required Q2 (Superpower) is unanswered
    pills[2]!.click();
    fixture.detectChanges();

    const reviewBtn = Array.from(
      el.querySelectorAll<HTMLButtonElement>('.ic-footer button'),
    ).find((b) => b.textContent?.includes('Review Q2'));
    expect(reviewBtn).toBeTruthy();

    reviewBtn!.click();
    fixture.detectChanges();
    expect(el.querySelector('.ic-field-label')?.textContent).toContain(
      'Superpower',
    );
  });

  it('preserves typed Other text if the user clicks a preset option, without leaking unselected text on submit', () => {
    const fixture = TestBed.createComponent(InteractionCard);
    fixture.componentRef.setInput('interaction', {
      id: 'int-2',
      sessionId: 'sess-1',
      kind: 'elicitation',
      title: 'Question',
      createdAt: '2026-12-26T00:00:00.000Z',
      fields: [
        {
          name: 'place',
          title: 'Quick Pick',
          type: 'string',
          required: false,
          options: [
            { value: 'Mountains', label: 'Mountains' },
            { value: 'Ocean', label: 'Ocean' },
          ],
        },
        {
          name: 'place_other',
          title: 'Quick Pick (other)',
          type: 'string',
          required: false,
        },
      ],
    });
    const submitted: InteractionSubmitEvent[] = [];
    fixture.componentInstance.resolveInteraction.subscribe((ev) =>
      submitted.push(ev),
    );
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const otherInput = el.querySelector<HTMLTextAreaElement>('.ic-other-input')!;
    const otherLabel = el.querySelector<HTMLLabelElement>('.ic-other-option')!;
    const presetButtons = el.querySelectorAll<HTMLButtonElement>(
      'button.ic-option',
    );

    // Type multi-line poem answer
    otherInput.value = 'Roses are red,\nViolets are blue,\nA quiet cabin by the sea.';
    otherInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(otherLabel.classList.contains('selected')).toBe(true);

    // Shift+Enter does NOT submit; plain Enter submits on single-step card
    otherInput.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true }),
    );
    expect(submitted).toHaveLength(0);

    // Accidentally click Mountains -> Mountains is selected, Other draft is preserved!
    presetButtons[0]!.click();
    fixture.detectChanges();
    expect(presetButtons[0]!.classList.contains('selected')).toBe(true);
    expect(otherLabel.classList.contains('selected')).toBe(false);
    expect(otherInput.value).toBe(
      'Roses are red,\nViolets are blue,\nA quiet cabin by the sea.',
    );

    // Clicking Other switches right back without losing the typed text
    otherLabel.click();
    fixture.detectChanges();
    expect(otherLabel.classList.contains('selected')).toBe(true);
    expect(presetButtons[0]!.classList.contains('selected')).toBe(false);
    expect(otherInput.value).toBe(
      'Roses are red,\nViolets are blue,\nA quiet cabin by the sea.',
    );

    // Switch back to Ocean and submit -> only Ocean is submitted (not the unselected Other draft)
    presetButtons[1]!.click();
    fixture.detectChanges();
    const submitBtn = Array.from(
      el.querySelectorAll<HTMLButtonElement>('.ic-footer button'),
    ).find((b) => b.textContent?.trim() === 'Submit')!;
    submitBtn.click();

    expect(submitted).toEqual([
      {
        interactionId: 'int-2',
        resolution: {
          action: 'accept',
          content: { place: 'Ocean' },
        },
      },
    ]);
  });
});
