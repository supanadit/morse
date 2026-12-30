import type { EngineCapabilities } from '@morse/core';
import { OmpNative } from '../native/omp/index.js';
import { RpcEngine, type RpcEngineOptions } from './engine.js';

/**
 * Oh My Pi (`omp --mode rpc`) communicating via Pi-family JSONL RPC over stdio,
 * sharing {@link OmpNative} for `~/.omp/agent` sessions, quota (`omp usage --json`),
 * history, and compaction.
 */
export class EngineOmpRpc extends RpcEngine {
  readonly id = 'omp';
  readonly name = 'Oh My Pi';
  readonly transport = 'rpc';
  readonly command = 'omp';
  override readonly args = ['--mode', 'rpc'];
  override readonly envs = ['BINARY_PATH_RPC_OMP', 'BINARY_PATH_OMP'];
  override readonly knownDirectories = ['.local/bin', 'AppData/Local/omp'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: true,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: true,
    quota: true,
    tui: true,
    nativeCompact: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  private readonly ompNative: OmpNative;

  constructor(options: RpcEngineOptions = {}) {
    const ompNative = new OmpNative();
    super(options, ompNative);
    this.ompNative = ompNative;
  }

  protected override resolveSessionTarget(sessionId: string): string {
    return (
      this.ompNative.resolveSessionFile(
        sessionId,
        undefined,
        this.executableEnv ?? process.env,
      ) ?? sessionId
    );
  }
}
