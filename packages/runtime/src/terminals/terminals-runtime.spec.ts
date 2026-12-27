import { describe, expect, it } from 'vitest';
import type { TerminalStreamEvent } from '@morse/protocol';
import { EnginesRuntime } from '../engines/engines-runtime.js';
import { ptyAvailable } from './pty.js';
import { detectShellProfiles } from './shell-profiles.js';
import { trimTail } from './terminal-buffer.js';
import { TerminalsRuntime } from './terminals-runtime.js';

describe('TerminalsRuntime', () => {
  it('rejects empty action commands and unknown terminal ids', () => {
    const runtime = new TerminalsRuntime({
      engines: new EnginesRuntime(),
    });

    expect(() =>
      runtime.spawnAction('test', {
        id: 'empty',
        label: 'Empty',
        command: '   ',
      }),
    ).toThrow(/cannot be empty/);

    expect(() => runtime.subscribe('missing-id', () => {})).toThrow(
      /not found/,
    );
    expect(() => runtime.write('missing-id', 'hi')).toThrow(/not found/);
    expect(() => runtime.resize('missing-id', 80, 24)).toThrow(/not found/);
    expect(() => runtime.rename('missing-id', 'Shell')).toThrow(/not found/);
    expect(() => runtime.close('missing-id')).not.toThrow();

    runtime.dispose();
  });

  it('reports unavailable gracefully when prebuilt PTY is absent', () => {
    const runtime = new TerminalsRuntime({
      engines: new EnginesRuntime(),
      ptyAvailable: false,
    });

    expect(runtime.isAvailable()).toBe(false);
    expect(runtime.capabilities().available).toBe(false);
    expect(() => runtime.spawnShell()).toThrow(/unavailable/i);
    runtime.dispose();
  });

  it('detects shell profiles without spawning subprocesses', () => {
    const profiles = detectShellProfiles();
    expect(profiles.length).toBeGreaterThan(0);
    expect(profiles.some((p) => p.isDefault)).toBe(true);
  });

  it('trims scrollback cleanly at newline boundaries', () => {
    const text = 'line1\nline2\nline3\nline4\n';
    expect(trimTail(text, 100)).toBe(text);
    expect(trimTail(text, 14)).toBe('line3\nline4\n');
  });

  it.skipIf(!ptyAvailable)(
    'spawns a real PTY without Python, handles input/resize, and survives detach/reattach until closed',
    async () => {
      const runtime = new TerminalsRuntime({
        engines: new EnginesRuntime(),
      });

      const info = runtime.spawnShell({ title: 'Local' });
      expect(info.kind).toBe('shell');
      expect(info.title).toBe('Local');
      expect(info.status).toBe('running');
      expect(runtime.list('shell').map((s) => s.id)).toContain(info.id);

      // Attach first viewer, run a command, then detach (simulating browser close).
      let firstOutput = '';
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`Timed out waiting for shell output: ${firstOutput}`)),
          8000,
        );
        const unsubscribe = runtime.subscribe(
          info.id,
          (event: TerminalStreamEvent) => {
            if (event.type === 'data') {
              firstOutput += event.data;
              if (firstOutput.includes('MORSE_PERSIST_MARKER')) {
                clearTimeout(timer);
                unsubscribe();
                resolve();
              }
            }
          },
        );
        runtime.resize(info.id, 120, 36);
        runtime.write(info.id, 'echo MORSE_PERSIST_MARKER\r');
      });

      // After detach (tab/browser closed), terminal must STILL be alive and listed!
      expect(runtime.list('shell').some((s) => s.id === info.id && s.status === 'running')).toBe(true);

      // Rename works while running.
      const renamed = runtime.rename(info.id, 'Dev Server');
      expect(renamed.title).toBe('Dev Server');

      // Reattach a second viewer (simulating browser reopened): must replay buffer!
      let replayed = '';
      const unsub2 = runtime.subscribe(info.id, (event) => {
        if (event.type === 'data') {
          replayed += event.data;
        }
      });
      unsub2();
      expect(replayed).toContain('MORSE_PERSIST_MARKER');

      // Clear buffer works.
      runtime.clear(info.id);
      let afterClear = '';
      const unsub3 = runtime.subscribe(info.id, (event) => {
        if (event.type === 'data') {
          afterClear += event.data;
        }
      });
      unsub3();
      expect(afterClear).toBe('');

      // Explicit close removes the terminal.
      runtime.close(info.id);
      expect(runtime.list('shell')).toHaveLength(0);

      runtime.dispose();
    },
  );
});
