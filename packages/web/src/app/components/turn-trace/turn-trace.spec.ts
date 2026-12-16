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

  it('auto-opens live streaming thought and folds it once completed', () => {
    const fixture = TestBed.createComponent(TestHost);
    const host = fixture.componentInstance;
    host.streaming.set(true);
    host.steps.set([
      {
        id: 'th1',
        kind: 'thought',
        title: 'Thinking',
        preview: 'Analyzing...',
        content: 'Analyzing the codebase...',
        status: 'running',
      },
    ]);
    fixture.detectChanges();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.trace-body-card')?.textContent).toContain(
      'Analyzing the codebase...',
    );

    host.steps.set([
      {
        id: 'th1',
        kind: 'thought',
        title: 'Thinking',
        preview: 'Analyzing...',
        content: 'Analyzing the codebase...',
        status: 'completed',
      },
    ]);
    host.streaming.set(false);
    fixture.detectChanges();

    expect(el.querySelector('.trace-body-card')).toBeNull();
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
