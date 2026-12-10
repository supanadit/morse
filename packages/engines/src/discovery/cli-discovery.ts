import {
  EngineDiscovery,
  type DiscoveredEngine,
  type EngineDescriptor,
} from '@morse/core';
import { CliProbe, type CliProbeOptions } from './cli-probe.js';

export const DEFAULT_CLI_ENGINES: readonly EngineDescriptor[] = [
  {
    id: 'opencode',
    name: 'OpenCode',
    transport: 'acp',
    command: 'opencode',
    args: ['acp'],
    envVar: 'BINARY_PATH_ACP_OPENCODE',
  },
  {
    id: 'agy',
    name: 'Antigravity',
    transport: 'acp',
    command: 'agy',
    args: ['acp'],
    envVar: 'BINARY_PATH_ACP_ANTIGRAVITY',
  },
  {
    id: 'pi',
    name: 'Pi',
    transport: 'acp',
    command: 'pi-acp',
    envVar: 'BINARY_PATH_ACP_PI',
  },
];

export interface CliDiscoveryOptions extends CliProbeOptions {
  descriptors?: readonly EngineDescriptor[];
  overrides?: Readonly<Record<string, string>>;
  probe?: CliProbe;
}

/**
 * Discovers which configured CLI-backed engines are installed and executable.
 */
export class CliEngineDiscovery extends EngineDiscovery {
  private readonly descriptors: readonly EngineDescriptor[];
  private readonly env: NodeJS.ProcessEnv;
  private readonly overrides: Readonly<Record<string, string>>;
  private readonly probe: CliProbe;

  constructor(options: CliDiscoveryOptions = {}) {
    super();
    this.descriptors = options.descriptors ?? DEFAULT_CLI_ENGINES;
    this.env = options.env ?? process.env;
    this.overrides = options.overrides ?? {};
    this.probe = options.probe ?? new CliProbe(options);
  }

  async discover(): Promise<DiscoveredEngine[]> {
    return Promise.all(
      this.descriptors.map((descriptor) => this.probeEngine(descriptor)),
    );
  }

  private async probeEngine(
    descriptor: EngineDescriptor,
  ): Promise<DiscoveredEngine> {
    const override = this.resolveOverride(descriptor);
    const command = override ?? descriptor.command;
    const executablePath = await this.probe.resolve(command);

    if (!executablePath) {
      if (override) {
        return {
          descriptor,
          available: false,
          error: `Configured binary override is not executable: ${override}`,
        };
      }

      return { descriptor, available: false };
    }

    return {
      descriptor,
      available: true,
      executablePath,
    };
  }

  private resolveOverride(descriptor: EngineDescriptor): string | undefined {
    const explicitOverride = this.overrides[descriptor.id]?.trim();
    if (explicitOverride) {
      return explicitOverride;
    }

    if (!descriptor.envVar) {
      return undefined;
    }

    const envOverride = this.env[descriptor.envVar]?.trim();
    return envOverride || undefined;
  }
}
