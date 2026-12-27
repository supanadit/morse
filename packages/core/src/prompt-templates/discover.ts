import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import {
  isValidPromptTemplateName,
  type DiscoveredPromptTemplate,
  type PromptTemplateScope,
} from '@morse/protocol';
import { parseFrontmatter } from './normalize.js';

export interface DiscoverPromptTemplatesOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional explicit directories for testing. */
  sources?: Array<{
    dir: string;
    source: 'pi' | 'opencode';
    scope: PromptTemplateScope;
  }>;
}

function firstNonEmptyLine(body: string): string | undefined {
  for (const line of body.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

function resolvePiGlobalPromptsDir(env: NodeJS.ProcessEnv): string {
  const custom = env['PI_CODING_AGENT_DIR']?.trim();
  const base = custom || join(env['HOME']?.trim() || homedir(), '.pi', 'agent');
  return join(base, 'prompts');
}

function resolveOpenCodeGlobalCommandsDir(env: NodeJS.ProcessEnv): string {
  const xdg = env['XDG_CONFIG_HOME']?.trim();
  const base = xdg || join(env['HOME']?.trim() || homedir(), '.config');
  return join(base, 'opencode', 'commands');
}

function scanExternalDir(
  dir: string,
  source: 'pi' | 'opencode',
  scope: PromptTemplateScope,
): DiscoveredPromptTemplate[] {
  if (!existsSync(dir)) return [];
  const results: DiscoveredPromptTemplate[] = [];

  const visit = (currentDir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(currentDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = join(currentDir, entry);
      let stat;
      try {
        stat = statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        visit(fullPath);
        continue;
      }
      if (!stat.isFile() || !entry.endsWith('.md')) continue;
      const rel = relative(dir, fullPath)
        .split(sep)
        .join('/')
        .replace(/\.md$/, '');
      if (!isValidPromptTemplateName(rel)) continue;

      let raw: string;
      try {
        raw = readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }
      const parsed = parseFrontmatter(raw);
      const description = parsed.description ?? firstNonEmptyLine(parsed.body);

      results.push({
        id: `${source}:${scope}:${rel}`,
        name: rel,
        source,
        scope,
        ...(description ? { description } : {}),
        ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
        filePath: fullPath,
        raw,
      });
    }
  };

  visit(dir);
  return results;
}

/**
 * Discovers existing prompt templates / commands from supported external
 * engines (Pi and OpenCode) so users can browse and import them with one
 * click instead of hunting for files manually.
 */
export function discoverExternalPromptTemplates(
  options: DiscoverPromptTemplatesOptions = {},
): DiscoveredPromptTemplate[] {
  const env = options.env ?? process.env;
  const cwd = options.cwd?.trim();
  const sources =
    options.sources ??
    [
      ...(cwd
        ? [
            {
              dir: join(cwd, '.pi', 'prompts'),
              source: 'pi' as const,
              scope: 'project' as const,
            },
            {
              dir: join(cwd, '.opencode', 'commands'),
              source: 'opencode' as const,
              scope: 'project' as const,
            },
          ]
        : []),
      {
        dir: resolvePiGlobalPromptsDir(env),
        source: 'pi' as const,
        scope: 'global' as const,
      },
      {
        dir: resolveOpenCodeGlobalCommandsDir(env),
        source: 'opencode' as const,
        scope: 'global' as const,
      },
    ];

  const items: DiscoveredPromptTemplate[] = [];
  for (const src of sources) {
    items.push(...scanExternalDir(src.dir, src.source, src.scope));
  }

  return items.sort((a, b) => {
    if (a.scope !== b.scope) return a.scope === 'project' ? -1 : 1;
    if (a.source !== b.source) return a.source.localeCompare(b.source);
    return a.name.localeCompare(b.name);
  });
}
