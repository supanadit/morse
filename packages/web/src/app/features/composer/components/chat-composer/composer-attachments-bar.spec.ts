import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import type { EditorSelectionPayload } from '@morse/protocol';
import { planPinMerge, type CodeRangePin } from '@features/workspace/utils/pin';
import { ComposerAttachmentsBar } from './composer-attachments-bar';

describe('ComposerAttachmentsBar live selection merge states', () => {
  it('renders green chip for disjoint selection and amber Merge chip for overlap', async () => {
    await TestBed.configureTestingModule({
      imports: [ComposerAttachmentsBar],
    }).compileComponents();

    const fixture = TestBed.createComponent(ComposerAttachmentsBar);
    const selection: EditorSelectionPayload = {
      filePath: '/repo/packages/extension/src/extension.ts',
      relativePath: 'packages/extension/src/extension.ts',
      startLine: 8,
      endLine: 21,
      startColumn: 1,
      endColumn: 45,
      text: 'code',
    };

    fixture.componentRef.setInput('liveSelection', selection);
    fixture.componentRef.setInput('liveSelectionPlan', {
      kind: 'none',
      colliding: [],
      merged: {
        startLine: 8,
        endLine: 21,
        startColumn: 1,
        endColumn: 45,
      },
    });
    fixture.detectChanges();

    let chip = fixture.nativeElement.querySelector(
      '.chip-live-selection',
    ) as HTMLLIElement;
    expect(chip).not.toBeNull();
    expect(chip.classList.contains('merge')).toBe(false);
    expect(chip.textContent).toContain('L8:1-L21:45');

    const existing: CodeRangePin = {
      id: 'pin-1',
      sessionId: 's1',
      cwd: '/repo',
      path: 'packages/extension/src/extension.ts',
      startLine: 9,
      endLine: 21,
      startColumn: 19,
      endColumn: 20,
      note: 'Check imports',
    };
    const mergePlan = planPinMerge([existing], {
      startLine: 8,
      endLine: 21,
      startColumn: 1,
      endColumn: 45,
    });

    fixture.componentRef.setInput('pinnedCodes', [existing]);
    fixture.componentRef.setInput('liveSelectionPlan', mergePlan);
    fixture.detectChanges();

    chip = fixture.nativeElement.querySelector(
      '.chip-live-selection',
    ) as HTMLLIElement;
    expect(chip.classList.contains('merge')).toBe(true);
    expect(chip.textContent).toContain('Merge → L8:1-L21:45');
    expect(chip.getAttribute('title')).toContain('existing notes preserved');
  });
});
