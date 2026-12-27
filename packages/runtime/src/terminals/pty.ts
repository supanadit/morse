import { createRequire } from 'node:module';
import type {
  IPty,
  IPtyForkOptions,
  IWindowsPtyForkOptions,
} from '@lydell/node-pty';

export type PtySpawnOptions = IPtyForkOptions | IWindowsPtyForkOptions;
export type PtySpawn = (
  file: string,
  args: string[] | string,
  options: PtySpawnOptions,
) => IPty;

const NODE_PTY_MODULE = '@lydell/node-pty';

/**
 * Loads `@lydell/node-pty` lazily at runtime.
 *
 * `@lydell/node-pty` ships prebuilt binaries via `optionalDependencies`, so a
 * fresh machine with only Node.js (`npm i -g @supanadit/morse-web`) needs no
 * C++/gcc/Python toolchain or `node-gyp`. If a host platform has no matching
 * prebuild, Morse still boots cleanly and reports `ptyAvailable === false`.
 */
let loadedSpawn: PtySpawn | undefined;
try {
  const req = createRequire(import.meta.url);
  const mod = req(NODE_PTY_MODULE) as { spawn?: PtySpawn };
  if (typeof mod?.spawn === 'function') {
    loadedSpawn = mod.spawn;
  }
} catch {
  // No prebuilt PTY binary available on this host.
}

export const ptyAvailable = loadedSpawn !== undefined;

export function spawnPty(
  file: string,
  args: string[] | string,
  options: PtySpawnOptions,
): IPty {
  if (!loadedSpawn) {
    throw new Error(
      'Interactive terminal is unavailable on this host (no prebuilt PTY binary found for this platform/architecture).',
    );
  }
  return loadedSpawn(file, args, options);
}

export type { IPty };
