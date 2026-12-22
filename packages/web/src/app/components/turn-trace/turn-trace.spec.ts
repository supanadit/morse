import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import type { SessionTraceStep } from '@morse/protocol';
import { TurnTrace } from './turn-trace';

@Component({
  standalone: true,
  imports: [TurnTrace],
  template: `
    <app-turn-trace [steps]="steps()" [streaming]="streaming()" />
  `,
})
class TestHost {
  readonly steps = signal<SessionTraceStep[]>([]);
  readonly streaming = signal(false);
}

describe('TurnTrace', () => {
  beforeEach(async () => {
    await TestBed.configureTestingModule({
      imports: [TestHost],
    }).compileComponents();
  });

  it('keeps running tool rows clickable and streams live INPUT/OUTPUT updates', () => {
    const fixture = TestBed.createComponent(TestHost);
    const host = fixture.componentInstance;
    host.streaming.set(true);
    host.steps.set([
      {
        id: 't1',
        kind: 'tool',
        title: 'Run',
        preview: 'echo hello',
        input: '{\n  "command": "echo hello"\n}',
        status: 'running',
        startedAt: Date.now() - 250,
      },
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    const row = el.querySelector('.trace-row') as HTMLButtonElement;
    expect(row).not.toBeNull();
    expect(row.disabled).toBe(false);

    row.click();
    fixture.detectChanges();

    expect(el.textContent).toContain('INPUT');
    expect(el.textContent).toContain('echo hello');
    expect(el.textContent).not.toContain('OUTPUT');

    host.steps.set([
      {
        id: 't1',
        kind: 'tool',
        title: 'Run',
        preview: 'echo hello',
        input: '{\n  "command": "echo hello"\n}',
        output: 'hello\n',
        status: 'completed',
        startedAt: Date.now() - 500,
        durationMs: 500,
      },
    ]);
    fixture.detectChanges();

    // Still open while streaming, now showing live OUTPUT and duration
    expect(el.textContent).toContain('OUTPUT');
    expect(el.textContent).toContain('hello');
    expect(el.querySelector('.row-meta')?.textContent?.trim()).toBe('500ms');

    // When streaming finishes, outer group folds; re-opening preserves step state
    host.streaming.set(false);
    fixture.detectChanges();
    expect(el.querySelector('.trace-tree')).toBeNull();

    (el.querySelector('.trace-summary') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.textContent).toContain('OUTPUT');
    expect(el.textContent).toContain('hello');
  });

  it('streams live thought flat as a shimmering horizontal queue unless user expands it', () => {
    const fixture = TestBed.createComponent(TestHost);
    const host = fixture.componentInstance;
    const longThought =
      'Analyzing the codebase carefully. '.repeat(8) + 'Latest token here.';
    host.streaming.set(true);
    host.steps.set([
      {
        id: 'th1',
        kind: 'thought',
        title: 'Thinking',
        preview: 'Analyzing the codebase carefully...',
        content: longThought,
        status: 'running',
      },
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.trace-body-card')).toBeNull();
    expect(el.querySelector('.row-title.shimmer-text')).not.toBeNull();
    const queue = el.querySelector('.thought-queue');
    expect(queue).not.toBeNull();
    expect(queue?.classList.contains('has-fade')).toBe(true);
    expect(queue?.textContent).toContain('Latest token here.');

    // User expands the thought step manually -> shows full card and stops queue shimmer
    (el.querySelector('.trace-row') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.thought-queue')).toBeNull();
    expect(el.querySelector('.row-title.shimmer-text')).toBeNull();
    expect(el.querySelector('.trace-body-card')?.textContent).toContain(
      'Latest token here.',
    );

    // User collapses again while still streaming -> returns to flat queue
    (el.querySelector('.trace-row') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el.querySelector('.trace-body-card')).toBeNull();
    expect(el.querySelector('.thought-queue')).not.toBeNull();

    // Once completed, shimmer and horizontal queue settle back to static preview
    host.steps.set([
      {
        id: 'th1',
        kind: 'thought',
        title: 'Thinking',
        preview: 'Analyzing the codebase carefully...',
        content: longThought,
        status: 'completed',
      },
    ]);
    host.streaming.set(false);
    fixture.detectChanges();

    expect(el.querySelector('.trace-body-card')).toBeNull();
    expect(el.querySelector('.thought-queue')).toBeNull();
    expect(el.querySelector('.row-title.shimmer-text')).toBeNull();
  });

  it('displays elapsed time for thought steps while running and once completed', () => {
    const fixture = TestBed.createComponent(TestHost);
    const host = fixture.componentInstance;
    host.streaming.set(true);
    host.steps.set([
      {
        id: 'th1',
        kind: 'thought',
        title: 'Thinking',
        preview: 'Checking...',
        content: 'Checking cluster...',
        status: 'running',
        startedAt: Date.now() - 350,
      },
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.row-meta')?.textContent?.trim()).toMatch(
      /^\d+(ms|s)$/,
    );

    host.steps.set([
      {
        id: 'th1',
        kind: 'thought',
        title: 'Thinking',
        preview: 'Checking...',
        content: 'Checking cluster...',
        status: 'completed',
        startedAt: Date.now() - 620,
        durationMs: 620,
      },
    ]);
    fixture.detectChanges();

    expect(el.querySelector('.row-meta')?.textContent?.trim()).toBe('620ms');
  });
});
