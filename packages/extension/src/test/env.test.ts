import * as assert from 'assert';
import {
  expandWindowsEnvRefs,
  parseRegistryQueryOutput,
  resolveEngineEnv,
} from '../host/env';

suite('env helpers', () => {
  test('resolveEngineEnv strips Electron/VS Code host variables without mutating process.env', () => {
    const prevElectron = process.env.ELECTRON_RUN_AS_NODE;
    const prevIpc = process.env.VSCODE_IPC_HOOK;
    process.env.ELECTRON_RUN_AS_NODE = '1';
    process.env.VSCODE_IPC_HOOK = '/tmp/fake.sock';

    try {
      const resolved = resolveEngineEnv();
      assert.strictEqual(resolved.ELECTRON_RUN_AS_NODE, undefined);
      assert.strictEqual(resolved.VSCODE_IPC_HOOK, undefined);
      assert.strictEqual(process.env.ELECTRON_RUN_AS_NODE, '1');
      assert.strictEqual(process.env.VSCODE_IPC_HOOK, '/tmp/fake.sock');
    } finally {
      if (prevElectron === undefined) {
        delete process.env.ELECTRON_RUN_AS_NODE;
      } else {
        process.env.ELECTRON_RUN_AS_NODE = prevElectron;
      }
      if (prevIpc === undefined) {
        delete process.env.VSCODE_IPC_HOOK;
      } else {
        process.env.VSCODE_IPC_HOOK = prevIpc;
      }
    }
  });

  test('parseRegistryQueryOutput parses REG_SZ and REG_EXPAND_SZ lines only', () => {
    const output = [
      '',
      'HKEY_CURRENT_USER\\Environment',
      '    NODE_OPTIONS    REG_SZ    --use-system-ca',
      '    CA_BUNDLE    REG_EXPAND_SZ    %USERPROFILE%\\certs\\root.pem',
      '    IGNORED_BIN    REG_BINARY    DEADBEEF',
      '    EMPTY_VAL    REG_SZ    ',
      '',
    ].join('\r\n');

    assert.deepStrictEqual(parseRegistryQueryOutput(output), [
      ['NODE_OPTIONS', '--use-system-ca'],
      ['CA_BUNDLE', '%USERPROFILE%\\certs\\root.pem'],
    ]);
  });

  test('expandWindowsEnvRefs expands variables case-insensitively and preserves unknown refs', () => {
    const expanded = expandWindowsEnvRefs(
      '%userprofile%\\certs\\%MISSING%.pem',
      { USERPROFILE: 'C:\\Users\\Dev' },
    );
    assert.strictEqual(expanded, 'C:\\Users\\Dev\\certs\\%MISSING%.pem');
  });
});
