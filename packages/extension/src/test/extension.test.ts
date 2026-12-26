import * as assert from 'assert';
import * as vscode from 'vscode';

suite('Extension activation manifest', () => {
  test('registers Morse commands in the command palette', async () => {
    const commands = await vscode.commands.getCommands(true);
    for (const expected of [
      'morse.openChat',
      'morse.newSession',
      'morse.openSessionTab',
      'morse.attachSelection',
      'morse.showOutput',
    ]) {
      assert.ok(
        commands.includes(expected),
        `Expected command "${expected}" to be registered`,
      );
    }
  });
});
