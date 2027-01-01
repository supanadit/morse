import { describe, expect, it } from 'vitest';
import type { SessionTraceStep } from '@morse/protocol';
import { classifyToolWorkspaceMutation } from './workspace-tool-classifier.js';

const CWD = '/repo';

function step(overrides: Partial<SessionTraceStep> = {}): SessionTraceStep {
  return {
    id: 't1',
    kind: 'tool',
    title: 'Tool',
    status: 'completed',
    ...overrides,
  };
}

describe('classifyToolWorkspaceMutation', () => {
  it('ignores in-progress streaming updates', () => {
    expect(
      classifyToolWorkspaceMutation(
        {
          phase: 'update',
          step: step({ title: 'Write', status: 'running' }),
          rawPayload: { kind: 'edit', rawInput: { path: 'a.ts' } },
        },
        CWD,
      ),
    ).toBeUndefined();
  });

  it('ignores read-only ACP kinds and tools', () => {
    expect(
      classifyToolWorkspaceMutation(
        {
          phase: 'update',
          step: step({ title: 'Read' }),
          rawPayload: { kind: 'read', rawInput: { path: 'a.ts' } },
        },
        CWD,
      ),
    ).toBeUndefined();
    expect(
      classifyToolWorkspaceMutation(
        {
          phase: 'update',
          step: step({ title: 'grep_search' }),
          rawPayload: { name: 'grep_search', rawInput: { query: 'foo' } },
        },
        CWD,
      ),
    ).toBeUndefined();
  });

  it('detects ACP diff creation as fs + git-status with parent dir', () => {
    expect(
      classifyToolWorkspaceMutation(
        {
          phase: 'update',
          step: step({ title: 'Edit' }),
          rawPayload: {
            kind: 'edit',
            content: [
              {
                type: 'diff',
                path: '/repo/src/new-file.ts',
                oldText: null,
                newText: 'export const x = 1;',
              },
            ],
          },
        },
        CWD,
      ),
    ).toEqual({
      scopes: ['git-status', 'fs'],
      dirs: ['src'],
      paths: ['src/new-file.ts'],
    });
  });

  it('detects ACP diff edit of existing file as git-status only', () => {
    expect(
      classifyToolWorkspaceMutation(
        {
          phase: 'update',
          step: step({ title: 'Edit' }),
          rawPayload: {
            kind: 'edit',
            content: [
              {
                type: 'diff',
                path: 'src/app.ts',
                oldText: 'old',
                newText: 'new',
              },
            ],
          },
        },
        CWD,
      ),
    ).toEqual({
      scopes: ['git-status'],
      dirs: ['src'],
      paths: ['src/app.ts'],
    });
  });

  it('detects Claude tool_call_update using merged step metadata', () => {
    expect(
      classifyToolWorkspaceMutation(
        {
          phase: 'update',
          step: step({
            title: 'Write',
            input: JSON.stringify({ file_path: '/repo/docs/guide.md' }),
          }),
          rawPayload: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'toolu_1',
            status: 'completed',
          },
        },
        CWD,
      ),
    ).toEqual({
      scopes: ['git-status', 'fs'],
      dirs: ['docs'],
      paths: ['docs/guide.md'],
    });
  });

  it('detects Codex fileChange payloads and drops out-of-workspace paths', () => {
    expect(
      classifyToolWorkspaceMutation(
        {
          phase: 'update',
          step: step({
            title: 'fileChange',
            input: JSON.stringify({
              changes: [
                { path: '/repo/packages/a.ts' },
                { path: '/other/outside.ts' },
              ],
            }),
          }),
          rawPayload: { kind: 'edit', status: 'completed' },
        },
        CWD,
      ),
    ).toEqual({
      scopes: ['git-status'],
      dirs: ['packages'],
      paths: ['packages/a.ts'],
    });
  });

  it('ignores read-only shell commands and classifies mutators accurately', () => {
    expect(
      classifyToolWorkspaceMutation(
        {
          phase: 'update',
          step: step({ title: 'Run' }),
          rawPayload: { kind: 'execute', rawInput: { command: 'git status' } },
        },
        CWD,
      ),
    ).toBeUndefined();

    expect(
      classifyToolWorkspaceMutation(
        {
          phase: 'update',
          step: step({ title: 'Run' }),
          rawPayload: {
            kind: 'execute',
            rawInput: { command: 'git commit -m "feat: add detector"' },
          },
        },
        CWD,
      ),
    ).toEqual({
      scopes: ['git-status', 'git-history'],
      dirs: [],
      paths: [],
    });

    expect(
      classifyToolWorkspaceMutation(
        {
          phase: 'update',
          step: step({ title: 'Run' }),
          rawPayload: {
            kind: 'execute',
            rawInput: { command: 'git checkout main' },
          },
        },
        CWD,
      ),
    ).toEqual({
      scopes: ['fs', 'git-status', 'git-history'],
      dirs: [],
      paths: [],
    });

    expect(
      classifyToolWorkspaceMutation(
        {
          phase: 'update',
          step: step({ title: 'Bash', status: 'failed' }),
          rawPayload: {
            name: 'bash',
            rawInput: { command: 'touch tmp.txt && exit 1' },
          },
        },
        CWD,
      ),
    ).toEqual({
      scopes: ['fs', 'git-status'],
      dirs: [],
      paths: [],
    });
  });
});
