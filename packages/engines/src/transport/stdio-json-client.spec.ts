import { describe, expect, it } from 'vitest';
import { StdioJsonClient } from './stdio-json-client.js';

describe('StdioJsonClient', () => {
  it('rejects send when not running', async () => {
    const client = new StdioJsonClient({
      command: process.execPath,
      label: 'TEST',
      onMessage: () => {},
    });

    expect(client.isStarted).toBe(false);
    expect(client.isRunning).toBe(false);
    expect(client.trySend({ ok: true })).toBe(false);
    await expect(client.send({ ok: true })).rejects.toThrow(
      'TEST client is not running.',
    );
  });

  it('delivers valid JSON object lines and ignores blank, invalid, and array lines', async () => {
    const messages: Array<Record<string, unknown>> = [];
    let exitError: Error | undefined;

    const script = [
      "console.log('');",
      "console.log('not-json');",
      "console.log('[1,2,3]');",
      'console.log(JSON.stringify({ type: "ready" }));',
      "process.stdin.on('data', (chunk) => {",
      "  const line = chunk.toString().trim();",
      "  if (!line) return;",
      '  console.log(JSON.stringify({ echo: JSON.parse(line) }));',
      '  process.exit(0);',
      '});',
    ].join(' ');

    const exitPromise = new Promise<Error>((resolve) => {
      const client = new StdioJsonClient({
        command: process.execPath,
        args: ['-e', script],
        label: 'ECHO',
        onMessage: (frame) => {
          messages.push(frame);
          if (frame['type'] === 'ready') {
            void client.send({ hello: 'world' });
          }
        },
        onExit: (error) => {
          exitError = error;
          resolve(error);
        },
      });
      client.start();
      expect(client.isStarted).toBe(true);
      expect(client.isRunning).toBe(true);
    });

    await exitPromise;
    expect(messages).toEqual([
      { type: 'ready' },
      { echo: { hello: 'world' } },
    ]);
    expect(exitError?.message).toContain('ECHO process exited (code=0');
  });

  it('captures a bounded stderr tail on exit', async () => {
    const exitPromise = new Promise<Error>((resolve) => {
      const client = new StdioJsonClient({
        command: process.execPath,
        args: [
          '-e',
          "process.stderr.write('x'.repeat(200) + 'TAIL_MARKER'); process.exit(2);",
        ],
        label: 'CRASH',
        maxStderrChars: 40,
        onMessage: () => {},
        onExit: resolve,
      });
      client.start();
    });

    const error = await exitPromise;
    expect(error.message).toContain('CRASH process exited (code=2');
    expect(error.message).toContain('TAIL_MARKER');
    expect(error.message.length).toBeLessThan(120);
  });

  it('notifies onExit once when disposed', async () => {
    let exitCount = 0;
    let lastError: Error | undefined;

    const client = new StdioJsonClient({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000);'],
      label: 'DISP',
      onMessage: () => {},
      onExit: (error) => {
        exitCount += 1;
        lastError = error;
      },
    });

    client.start();
    await client.dispose('custom dispose reason');
    await client.dispose();

    expect(client.isRunning).toBe(false);
    expect(exitCount).toBe(1);
    expect(lastError?.message).toBe('custom dispose reason');
  });
});
