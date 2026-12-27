import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discoverExternalPromptTemplates } from './discover.js';

describe('discoverExternalPromptTemplates', () => {
  let rootDir: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'morse-discover-'));
  });

  afterEach(() => {
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('discovers Pi and OpenCode prompt templates including nested files', () => {
    const piGlobal = join(rootDir, 'pi-global');
    const ocProject = join(rootDir, 'oc-project', 'team');
    mkdirSync(piGlobal, { recursive: true });
    mkdirSync(ocProject, { recursive: true });

    writeFileSync(
      join(piGlobal, 'commit-msg.md'),
      `---\ndescription: Draft a conventional commit message\nargument-hint: "<type> [scope]"\n---\nWrite commit for $1 (\${2:-none}).\n`,
      'utf8',
    );
    writeFileSync(
      join(ocProject, 'review.md'),
      `---\ndescription: Review code\n---\nReview $ARGUMENTS.\n`,
      'utf8',
    );

    const found = discoverExternalPromptTemplates({
      sources: [
        { dir: piGlobal, source: 'pi', scope: 'global' },
        { dir: join(rootDir, 'oc-project'), source: 'opencode', scope: 'project' },
      ],
    });

    expect(found).toHaveLength(2);
    expect(found[0]).toMatchObject({
      id: 'opencode:project:team/review',
      name: 'team/review',
      source: 'opencode',
      scope: 'project',
      description: 'Review code',
    });
    expect(found[1]).toMatchObject({
      id: 'pi:global:commit-msg',
      name: 'commit-msg',
      source: 'pi',
      scope: 'global',
      description: 'Draft a conventional commit message',
      argumentHint: '<type> [scope]',
    });
    expect(found[1]?.raw).toContain('${2:-none}');
  });

  it('returns empty list when directories do not exist', () => {
    expect(
      discoverExternalPromptTemplates({
        sources: [
          {
            dir: join(rootDir, 'missing'),
            source: 'pi',
            scope: 'global',
          },
        ],
      }),
    ).toEqual([]);
  });
});
