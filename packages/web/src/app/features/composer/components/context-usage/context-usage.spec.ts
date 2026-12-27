import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import type { EngineQuota, SessionUsage } from '@morse/protocol';
import { ContextUsage } from './context-usage';

describe('ContextUsage', () => {
  const sampleUsage: SessionUsage = {
    totalMessages: 4,
    userMessages: 2,
    assistantMessages: 2,
    toolCalls: 91,
    contextTokens: 140_000,
    contextWindow: 1_000_000,
    inputTokens: 308_000,
    outputTokens: 38_800,
    cacheReadTokens: 2_900_000,
  };

  const sampleQuota: EngineQuota = {
    engineId: 'agy',
    fetchedAt: '2026-12-23T02:54:00Z',
    groups: [
      {
        name: 'Gemini Models',
        description: 'Gemini Neon, Gemini Carbon',
        buckets: [
          {
            id: 'gemini-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remainingFraction: 0.957,
            resetTime: '2026-12-29T07:20:37Z',
          },
          {
            id: 'gemini-5h',
            name: 'Five Hour Limit Remaining',
            window: '5h',
            remainingFraction: 0.93,
          },
        ],
      },
      {
        name: 'Claude and GPT models',
        buckets: [
          {
            id: '3p-weekly',
            name: 'Weekly Limit Remaining',
            window: 'weekly',
            remainingFraction: 0.1056,
            resetTime: '2026-12-23T10:30:21Z',
          },
        ],
      },
    ],
  };

  it('renders grouped quota bars and emits refresh/open events when supported (VS Code)', () => {
    const opened: boolean[] = [];
    let refreshed = 0;
    const fixture = TestBed.createComponent(ContextUsage);
    fixture.componentRef.setInput('usage', sampleUsage);
    fixture.componentRef.setInput('quotaSupported', true);
    fixture.componentRef.setInput('quota', sampleQuota);
    fixture.componentInstance.openChange.subscribe((v) => opened.push(v));
    fixture.componentInstance.refreshQuota.subscribe(() => {
      refreshed += 1;
    });
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('button.mini') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(opened).toEqual([true]);
    const titles = Array.from(el.querySelectorAll('.quota-group-title')).map(
      (n) => n.textContent?.trim(),
    );
    expect(titles).toEqual(['Gemini Models', 'Claude and GPT models']);
    expect(el.querySelectorAll('.quota-bucket .fill.danger').length).toBe(1);

    (el.querySelector('button.quota-refresh') as HTMLButtonElement).click();
    expect(refreshed).toBe(1);
  });

  it('hides the quota section when quotaSupported is false (Web workbench)', () => {
    const fixture = TestBed.createComponent(ContextUsage);
    fixture.componentRef.setInput('usage', sampleUsage);
    fixture.componentRef.setInput('quotaSupported', false);
    fixture.componentRef.setInput('quota', sampleQuota);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('button.mini') as HTMLButtonElement).click();
    fixture.detectChanges();

    expect(el.querySelector('.quota-section')).toBeNull();
    expect(el.querySelector('.totals')?.textContent).toContain('14%/1.0M');
  });

  it('closes on pointerdown outside the component and stays open on inside clicks', () => {
    const opened: boolean[] = [];
    const fixture = TestBed.createComponent(ContextUsage);
    fixture.componentInstance.openChange.subscribe((v) => opened.push(v));
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    (el.querySelector('button.mini') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.panel')).not.toBeNull();

    el.querySelector('.panel')!.dispatchEvent(
      new Event('pointerdown', { bubbles: true }),
    );
    fixture.detectChanges();
    expect(el.querySelector('.panel')).not.toBeNull();

    document.body.dispatchEvent(new Event('pointerdown', { bubbles: true }));
    fixture.detectChanges();
    expect(el.querySelector('.panel')).toBeNull();
    expect(opened).toEqual([true, false]);
  });
});
