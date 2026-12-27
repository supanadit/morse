import { describe, expect, it } from 'vitest';
import type { TerminalStreamEvent } from '@morse/protocol';
import { EnginesRuntime } from '../engines/engines-runtime.js';
import { TerminalsRuntime } from './terminals-runtime.js';

const isPosix = process.platform !== 'win32';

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
    expect(() => runtime.close('missing-id')).not.toThrow();

    runtime.dispose();
  });

  it.skipIf(!isPosix)(
    'spawns a command in a PTY, streams output, handles resize/input, and reports exit',
    async () => {
      const runtime = new TerminalsRuntime({
        engines: new EnginesRuntime(),
      });

      const info = runtime.spawnAction('test', {
        id: 'echo',
        label: 'Echo test',
        command: 'python3',
        args: [
          '-c',
          'import sys; print("READY"); sys.stdout.flush(); line = sys.stdin.readline(); print("GOT:" + line.strip())',
        ],
      });

      let output = '';
      const exitCode = await new Promise<number | null>((resolve) => {
        const unsubscribe = runtime.subscribe(
          info.id,
          (event: TerminalStreamEvent) => {
            if (event.type === 'data') {
              output += event.data;
              if (output.includes('READY') && !output.includes('GOT:')) {
                runtime.resize(info.id, 120, 40);
                runtime.write(info.id, 'hello-pty\n');
              }
            } else if (event.type === 'exit') {
              unsubscribe();
              resolve(event.exitCode);
            }
          },
        );
      });

      expect(output).toContain('READY');
      expect(output).toContain('GOT:hello-pty');
      expect(exitCode).toBe(0);
      runtime.dispose();
    },
  );
});
