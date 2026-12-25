import type { EngineCapabilities } from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import { PiNative } from '../native/pi/index.js';
import { RpcEngine, type RpcEngineOptions } from './engine.js';

/**
 * Pi engine speaking native JSONL RPC (`pi --mode rpc`) directly without
 * requiring the `pi-acp` bridge, sharing {@link PiNative} for local config,
 * model catalog enrichment/fallback, session discovery, history, and compaction.
 */
export class EnginePiRpc extends RpcEngine {
  readonly id = 'pi';
  readonly name = 'Pi';
  readonly transport = 'rpc';
  readonly command = 'pi';
  override readonly args = ['--mode', 'rpc'];
  override readonly envs = ['BINARY_PATH_RPC_PI', 'BINARY_PATH_PI'];
  override readonly knownDirectories = ['.pi/agent/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: true,
    tui: true,
    nativeCompact: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  private readonly piNative: PiNative;

  constructor(options: RpcEngineOptions = {}) {
    const piNative = new PiNative();
    super(options, piNative);
    this.piNative = piNative;
  }

  protected override resolveSessionTarget(sessionId: string): string {
    return (
      this.piNative.resolveSessionFile(
        sessionId,
        undefined,
        this.executableEnv ?? process.env,
      ) ?? sessionId
    );
  }

  override getTuiActions(): EngineTuiAction[] {
    const command = this.executableCommand;
    return [
      {
        id: 'config',
        label: 'Pi config',
        description: 'Open Pi TUI to enable or disable package resources',
        slashCommand: 'config',
        command,
        args: ['config'],
      },
      {
        id: 'interactive',
        label: 'Pi TUI',
        description: 'Open interactive Pi CLI in a modal',
        command,
      },
      {
        id: 'auth',
        label: 'Pi auth',
        description: 'Manage Pi login credentials and provider readiness',
        slashCommand: 'auth',
        command,
        args: ['auth'],
      },
      {
        id: 'mcp',
        label: 'Pi MCP',
        description: 'Manage Pi MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp'],
      },
    ];
  }
}
