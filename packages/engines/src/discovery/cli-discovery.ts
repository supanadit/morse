import {
  Engine,
  EngineCLI,
  EngineDiscovery,
  EngineDiscoveryBatch,
  type DiscoveredEngine,
} from '@morse/core';
import { EngineAntigravity } from '../engines/antigravity.js';
import { EngineClaude } from '../engines/claude.js';
import { EngineCodex } from '../engines/codex.js';
import { EngineCommandCode } from '../engines/command-code.js';
import { EngineOmp } from '../engines/omp.js';
import { EngineOpenCode } from '../engines/opencode.js';
import { EnginePi } from '../engines/pi.js';
import { CliProbe, type CliProbeOptions } from './cli-probe.js';

export const DEFAULT_CLI_ENGINES: readonly Engine[] = [
  new EngineOpenCode(),
  new EngineAntigravity(),
  new EnginePi(),
  new EngineOmp(),
  new EngineCommandCode(),
  new EngineCodex(),
  new EngineClaude(),
];

export interface CliDiscoveryOptions extends CliProbeOptions {
  override?: string;
  probe?: CliProbe;
}

export interface CliBatchDiscoveryOptions extends CliProbeOptions {
  engines?: readonly Engine[];
  overrides?: Readonly<Record<string, string>>;
  probe?: CliProbe;
}

/**
 * Discovers whether a CLI-backed {@link Engine} is installed and executable.
 */
export class CliEngineDiscovery extends EngineDiscovery {
  private readonly env: NodeJS.ProcessEnv;
  private readonly override?: string;
  private readonly probe: CliProbe;

  constructor(engine: Engine, options: CliDiscoveryOptions = {}) {
    super(engine);
    this.env = options.env ?? process.env;
    this.override = options.override;
    this.probe = options.probe ?? new CliProbe(options);
  }

  async resolve(): Promise<DiscoveredEngine> {
    const override = this.resolveOverride();
    const command = override ?? this.engine.command;
    const knownDirectories =
      this.engine instanceof EngineCLI
        ? this.engine.knownDirectories
        : undefined;
    const executablePath = await this.probe.resolve(command, knownDirectories);

    if (!executablePath) {
      if (override) {
        return {
          engine: this.engine,
          available: false,
          error: `Configured binary override is not executable: ${override}`,
        };
      }

      return { engine: this.engine, available: false };
    }

    return {
      engine: this.engine,
      available: true,
      executablePath,
    };
  }

  private resolveOverride(): string | undefined {
    const explicitOverride = this.override?.trim();
    if (explicitOverride) {
      return explicitOverride;
    }

    if (!this.engine.envs?.length) {
      return undefined;
    }

    for (const envName of this.engine.envs) {
      const envOverride = this.env[envName]?.trim();
      if (envOverride) {
        return envOverride;
      }
    }

    return undefined;
  }
}

/**
 * Discovers availability across a batch of CLI-backed engines.
 */
export class CliEngineDiscoveryBatch extends EngineDiscoveryBatch {
  constructor(options: CliBatchDiscoveryOptions = {}) {
    const probe = options.probe ?? new CliProbe(options);
    const engines = options.engines ?? DEFAULT_CLI_ENGINES;
    const overrides = options.overrides ?? {};

    super(
      engines.map(
        (engine) =>
          new CliEngineDiscovery(engine, {
            env: options.env,
            override: overrides[engine.id],
            probe,
          }),
      ),
    );
  }
}
