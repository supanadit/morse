import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveHomeDir } from '../adapter.js';
import { SessionPathCache } from '../shared/jsonl.js';

const piPathCache = new SessionPathCache();

const PI_JSONL_UUID_PATTERN =
  /_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

/**
 * Extracts the UUID from a legacy Pi JSONL session path
 * (e.g. `.../2026-10-02T05-35-04-654Z_<uuid>.jsonl`).
 */
export function extractLegacyPiUuid(
  sessionIdOrFile: string,
): string | undefined {
  const match = PI_JSONL_UUID_PATTERN.exec(sessionIdOrFile);
  return match?.[1];
}

export function resolvePiAgentDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env['PI_CODING_AGENT_DIR']?.trim();
  return custom || join(resolveHomeDir(env), '.pi', 'agent');
}

export function resolvePiSessionsRoot(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env['PI_CODING_AGENT_SESSION_DIR']?.trim();
  return custom || join(resolvePiAgentDir(env), 'sessions');
}

export function resolvePiJsonlPath(
  sessionId: string,
  file?: string,
  env?: NodeJS.ProcessEnv,
  sessionsRootOverride?: string,
): string | undefined {
  const direct = file ?? sessionId;
  if (direct && direct.endsWith('.jsonl') && existsSync(direct)) {
    return direct;
  }

  const sessionsRoot = sessionsRootOverride ?? resolvePiSessionsRoot(env);
  if (!existsSync(sessionsRoot)) {
    return undefined;
  }

  return piPathCache.resolve(sessionsRoot, sessionId, () => {
    const needle = `_${sessionId}.jsonl`;
    for (const dir of readdirSync(sessionsRoot)) {
      const folder = join(sessionsRoot, dir);
      let files: string[];
      try {
        files = readdirSync(folder);
      } catch {
        continue;
      }
      const hit = files.find((f) => f.endsWith(needle));
      if (hit) {
        return join(folder, hit);
      }
    }
    return undefined;
  });
}
