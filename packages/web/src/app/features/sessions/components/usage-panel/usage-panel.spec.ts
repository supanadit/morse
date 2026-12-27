import { TestBed } from '@angular/core/testing';
import { describe, expect, it } from 'vitest';
import type { EngineInfo, EngineQuota } from '@morse/protocol';
import { UsagePanel } from './usage-panel';

const ENGINES: EngineInfo[] = [
  {
    id: 'agy',
    name: 'Antigravity',
    transport: 'acp',
    available: true,
    capabilities: {
      streaming: true,
      modes: true,
      models: true,
      resume: true,
      messageEdit: false,
      messageFork: true,
      quota: true,
    },
  },
  {
    id: 'claude',
    name: 'Claude Code',
    transport: 'acp',
    available: true,
    capabilities: {
      streaming: true,
      modes: true,
      models: true,
      resume: true,
      messageEdit: false,
      messageFork: true,
      quota: true,
    },
  },
  {
    id: 'codex',
    name: 'Codex',
    transport: 'acp',
    available: true,
    capabilities: {
      streaming: true,
      modes: true,
      models: true,
      resume: true,
      messageEdit: false,
      messageFork: true,
      quota: true,
    },
  },
  {
    id: 'pi',
    name: 'Pi',
    transport: 'acp',
    available: true,
    capabilities: {
      streaming: true,
      modes: false,
      models: true,
      resume: true,
      messageEdit: false,
      messageFork: true,
    },
  },
  {
    id: 'omp',
    name: 'Oh My Pi',
    transport: 'acp',
    available: false,
    capabilities: {
      streaming: true,
      modes: true,
      models: true,
      resume: true,
      messageEdit: false,
      messageFork: true,
      quota: true,
    },
  },
];

const AGY_QUOTA: EngineQuota = {
  engineId: 'agy',
  fetchedAt: new Date().toISOString(),
  groups: [
    {
      name: 'Gemini Models',
      buckets: [
        {
          id: 'gemini-5h',
          name: '5-hour limit',
          remainingFraction: 0.92,
          resetTime: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
        },
        {
          id: 'gemini-weekly',
          name: 'Weekly limit',
          description: '$0.28 of $50.00 used',
          remainingFraction: 0.12,
          resetTime: new Date(Date.now() + 26 * 60 * 60 * 1000).toISOString(),
        },
      ],
    },
  ],
};

describe('UsagePanel', () => {
  it('renders available quota engines, other engines, and emits switch/refresh events', () => {
    const selected: string[] = [];
    const refreshedEngines: string[] = [];
    let refreshedAll = 0;
    let closed = 0;

    const fixture = TestBed.createComponent(UsagePanel);
    fixture.componentRef.setInput('engines', ENGINES);
    fixture.componentRef.setInput('activeEngineId', 'agy');
    fixture.componentRef.setInput('hasActiveSession', true);
    fixture.componentRef.setInput('quotas', new Map([['agy', AGY_QUOTA]]));
    fixture.componentRef.setInput(
      'errorById',
      new Map([['claude', 'Claude Code is not authenticated']]),
    );
    fixture.componentRef.setInput('checkedById', new Set(['agy', 'codex']));
    fixture.componentInstance.selectEngine.subscribe((id) => selected.push(id));
    fixture.componentInstance.refreshEngine.subscribe((id) =>
      refreshedEngines.push(id),
    );
    fixture.componentInstance.refreshAll.subscribe(() => {
      refreshedAll += 1;
    });
    fixture.componentInstance.closePanel.subscribe(() => {
      closed += 1;
    });
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const cards = Array.from(el.querySelectorAll('.up-card'));
    expect(cards.length).toBe(3); // agy, claude, codex (omp unavailable)
    expect(el.querySelector('.up-count')?.textContent?.trim()).toBe('1/3');

    // Active engine shows badge and bucket details + danger bar
    expect(cards[0]!.classList.contains('active')).toBe(true);
    expect(cards[0]!.querySelector('.up-active-badge')?.textContent?.trim()).toBe(
      'Active',
    );
    expect(cards[0]!.querySelector('.up-bucket-desc')?.textContent?.trim()).toBe(
      '$0.28 of $50.00 used',
    );
    expect(cards[0]!.querySelectorAll('.up-bar-fill.danger').length).toBe(1);

    // Claude card shows error and retry triggers per-engine refresh
    expect(cards[1]!.querySelector('.up-error-text')?.textContent?.trim()).toBe(
      'Claude Code is not authenticated',
    );
    (cards[1]!.querySelector('.up-retry-btn') as HTMLButtonElement).click();
    expect(refreshedEngines).toEqual(['claude']);

    // Codex card shows checked empty state and Switch emits selectEngine
    expect(cards[2]!.querySelector('.up-card-state')?.textContent?.trim()).toBe(
      'No quota data available.',
    );
    (cards[2]!.querySelector('.up-switch-btn') as HTMLButtonElement).click();
    expect(selected).toEqual(['codex']);

    // Pi appears under Other engines and can also be switched to
    const otherRows = Array.from(el.querySelectorAll('.up-other-row'));
    expect(otherRows.length).toBe(1);
    (otherRows[0]!.querySelector('.up-switch-btn') as HTMLButtonElement).click();
    expect(selected).toEqual(['codex', 'pi']);

    // Collapsing card displays minimum remaining quota summary in header
    (cards[0]!.querySelector('.up-engine-toggle') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(cards[0]!.querySelector('.up-card-body')).toBeNull();
    expect(
      cards[0]!.querySelector('.up-collapsed-pct')?.textContent?.trim(),
    ).toBe('12%');

    // Header refresh all & close
    (
      el.querySelector(
        'button[aria-label="Refresh all engine usage"]',
      ) as HTMLButtonElement
    ).click();
    expect(refreshedAll).toBe(1);

    (
      el.querySelector(
        'button[aria-label="Close Usage sidebar"]',
      ) as HTMLButtonElement
    ).click();
    expect(closed).toBe(1);
  });

  it('uses "Use" label for fresh sessions and disables switching when switchDisabled is true', () => {
    const selected: string[] = [];
    const fixture = TestBed.createComponent(UsagePanel);
    fixture.componentRef.setInput('engines', ENGINES);
    fixture.componentRef.setInput('activeEngineId', 'agy');
    fixture.componentRef.setInput('hasActiveSession', false);
    fixture.componentRef.setInput('switchDisabled', true);
    fixture.componentRef.setInput(
      'switchDisabledReason',
      'Wait for the current response to finish.',
    );
    fixture.componentInstance.selectEngine.subscribe((id) => selected.push(id));
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const switchBtn = el.querySelector(
      '.up-card:nth-of-type(2) .up-switch-btn',
    ) as HTMLButtonElement;
    expect(switchBtn.textContent?.trim()).toBe('Use');
    expect(switchBtn.disabled).toBe(true);
    expect(switchBtn.title).toBe('Wait for the current response to finish.');
    switchBtn.click();
    expect(selected).toEqual([]);
  });
});
