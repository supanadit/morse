import { describe, expect, it } from 'vitest';
import {
  formatPinBlock,
  isCodeRangePin,
  isPathPin,
  pinRangeLabel,
  type CodePin,
} from './pin';
import {
  WORKSPACE_ITEM_MIME,
  formatWorkspaceMention,
  hasWorkspaceDragItem,
  normalizeWorkspacePath,
  readWorkspaceDragData,
  resolveWorkspaceRelativePath,
  setWorkspaceDragData,
} from './workspace-drag';

function createMockDataTransfer(): DataTransfer {
  const store = new Map<string, string>();
  const dt = {
    effectAllowed: 'none',
    dropEffect: 'none',
    get types() {
      return [...store.keys()];
    },
    setData(type: string, value: string) {
      store.set(type, value);
    },
    getData(type: string) {
      return store.get(type) ?? '';
    },
  };
  return dt as unknown as DataTransfer;
}

describe('workspace-drag utilities', () => {
  it('normalizes Windows slashes and leading/trailing separators', () => {
    expect(normalizeWorkspacePath('./packages\\core/src/')).toBe(
      'packages/core/src',
    );
    expect(normalizeWorkspacePath('/README.md')).toBe('README.md');
  });

  it('round-trips file and directory drag payloads through DataTransfer', () => {
    const dt = createMockDataTransfer();
    setWorkspaceDragData(dt, {
      path: 'packages/core/src/session',
      kind: 'dir',
      cwd: '/repo',
    });

    expect(hasWorkspaceDragItem(dt)).toBe(true);
    expect(dt.getData('text/plain')).toBe('@packages/core/src/session/');
    expect(readWorkspaceDragData(dt)).toEqual({
      path: 'packages/core/src/session',
      kind: 'dir',
      cwd: '/repo',
    });
  });

  it('rejects malformed or missing payloads safely', () => {
    const dt = createMockDataTransfer();
    expect(hasWorkspaceDragItem(dt)).toBe(false);
    expect(readWorkspaceDragData(dt)).toBeNull();

    dt.setData(WORKSPACE_ITEM_MIME, '{"path":"","kind":"file"}');
    expect(readWorkspaceDragData(dt)).toBeNull();

    dt.setData(WORKSPACE_ITEM_MIME, 'not-json');
    expect(readWorkspaceDragData(dt)).toBeNull();
  });

  it('resolves nested git repo paths against the active workspace root', () => {
    expect(
      resolveWorkspaceRelativePath(
        {
          path: 'src/index.ts',
          kind: 'file',
          cwd: '/work/monorepo/packages/web',
        },
        '/work/monorepo',
      ),
    ).toBe('packages/web/src/index.ts');

    expect(
      formatWorkspaceMention(
        {
          path: 'src/app',
          kind: 'dir',
          cwd: '/work/monorepo/packages/web',
        },
        '/work/monorepo',
      ),
    ).toBe('@packages/web/src/app/');
  });
});

describe('file and directory pins', () => {
  it('formats file and directory pins with optional notes and empty range label', () => {
    const filePin: CodePin = {
      id: 'pin-1',
      sessionId: 's1',
      cwd: '/repo',
      path: 'packages/core/src/session/reconcile.ts',
      kind: 'file',
    };
    const dirPin: CodePin = {
      id: 'pin-2',
      sessionId: 's1',
      cwd: '/repo',
      path: 'packages/core/src/session',
      kind: 'dir',
      note: 'Check all session modules here',
    };

    expect(isPathPin(filePin)).toBe(true);
    expect(isCodeRangePin(filePin)).toBe(false);
    expect(pinRangeLabel(filePin)).toBe('');
    expect(formatPinBlock(filePin)).toBe(
      '<attached_pin path="packages/core/src/session/reconcile.ts" kind="file" />',
    );
    expect(formatPinBlock(dirPin)).toBe(
      '<attached_pin path="packages/core/src/session" kind="dir">\nNote: Check all session modules here\n</attached_pin>',
    );
  });

});
