import { Daytona, type Sandbox as DaytonaSdkSandbox } from '@daytonaio/sdk';
import { toApplicationFailure } from '../../../errors-temporal/index.ts';
import type {
  Sandbox,
  SandboxCapabilities,
  SandboxCapability,
  SandboxCreateResult,
  SandboxProvider,
  ExecOptions,
  ExecResult,
} from '../../../lib/sandbox/types.ts';
import { SandboxNotFoundError } from '../../../lib/sandbox/types.ts';
import { DaytonaSandboxFileSystem } from './filesystem.ts';
import type {
  DaytonaSandbox,
  DaytonaSandboxConfig,
  DaytonaSandboxCreateOptions,
} from './types.ts';

// ============================================================================
// DaytonaSandbox
// ============================================================================

class DaytonaSandboxImpl implements Sandbox {
  readonly capabilities: SandboxCapabilities = {
    filesystem: true,
    execution: true,
    persistence: false,
  };

  readonly fs: DaytonaSandboxFileSystem;

  readonly id: string;
  private sdkSandbox: DaytonaSdkSandbox;

  constructor(
    id: string,
    sdkSandbox: DaytonaSdkSandbox,
    workspaceBase = '/home/daytona',
  ) {
    this.id = id;
    this.sdkSandbox = sdkSandbox;

    this.fs = new DaytonaSandboxFileSystem(sdkSandbox, workspaceBase);
  }

  async exec(command: string, options?: ExecOptions): Promise<ExecResult> {
    const response = await this.sdkSandbox.process.executeCommand(
      command,
      options?.cwd,
      options?.env,
      options?.timeout,
    );

    return {
      exitCode: response.exitCode ?? 0,
      stdout: response.result ?? '',
      stderr: '',
    };
  }

  async destroy(): Promise<void> {
    await this.sdkSandbox.delete(60);
  }
}

// ============================================================================
// DaytonaSandboxProvider
// ============================================================================

/**
 * Single source of truth for the Daytona adapter's capability set. Daytona
 * implements only base lifecycle (`create` / `get` / `destroy`); both the
 * type-level `TCaps` (`never`) and the runtime `supportedCapabilities`
 * set fall out of this empty array, so the two surfaces cannot drift.
 */
const DAYTONA_CAPS = [] as const satisfies readonly SandboxCapability[];
type DaytonaCaps = (typeof DAYTONA_CAPS)[number]; // → never

/**
 * Daytona implements only base sandbox lifecycle (`create` / `get` /
 * `destroy`). Snapshot, restore, fork, pause, and resume are not supported
 * — the type-level capability set is `never`, so calling any of those
 * methods on a Daytona provider, manager, or `SandboxOps` proxy is a
 * compile-time TypeScript error.
 */
export class DaytonaSandboxProvider implements SandboxProvider<
  DaytonaSandboxCreateOptions,
  DaytonaSandbox,
  DaytonaCaps
> {
  readonly id = 'daytona';
  readonly capabilities: SandboxCapabilities = {
    filesystem: true,
    execution: true,
    persistence: false,
  };
  readonly supportedCapabilities: ReadonlySet<DaytonaCaps> = new Set(
    DAYTONA_CAPS,
  );

  private client: Daytona;
  private readonly defaultWorkspaceBase: string;

  constructor(config?: DaytonaSandboxConfig) {
    this.client = new Daytona(config);
    this.defaultWorkspaceBase = config?.workspaceBase ?? '/home/daytona';
  }

  async create(
    options?: DaytonaSandboxCreateOptions,
  ): Promise<SandboxCreateResult> {
    const sdkSandbox = await this.client.create(
      {
        language: options?.language,
        snapshot: options?.snapshot,
        envVars: options?.env,
        labels: options?.labels,
        autoStopInterval: options?.autoStopInterval,
        autoArchiveInterval: options?.autoArchiveInterval,
        autoDeleteInterval: options?.autoDeleteInterval,
      },
      { timeout: options?.timeout ?? 60 },
    );

    const workspaceBase = options?.workspaceBase ?? this.defaultWorkspaceBase;

    const sandbox = new DaytonaSandboxImpl(
      sdkSandbox.id,
      sdkSandbox,
      workspaceBase,
    );

    if (options?.initialFiles) {
      await sandbox.fs.writeFiles(
        Object.entries(options.initialFiles).map(([path, content]) => ({
          path,
          content,
        })),
      );
    }

    return { sandbox };
  }

  async get(sandboxId: string): Promise<DaytonaSandbox> {
    try {
      const sdkSandbox = await this.client.get(sandboxId);
      return new DaytonaSandboxImpl(
        sdkSandbox.id,
        sdkSandbox,
        this.defaultWorkspaceBase,
      );
    } catch {
      throw toApplicationFailure(new SandboxNotFoundError(sandboxId));
    }
  }

  async destroy(sandboxId: string): Promise<void> {
    try {
      const sdkSandbox = await this.client.get(sandboxId);
      await this.client.delete(sdkSandbox);
    } catch {
      // Already gone
    }
  }
}

// Re-exports
export { DaytonaSandboxFileSystem } from './filesystem.ts';
export type {
  DaytonaSandbox,
  DaytonaSandboxConfig,
  DaytonaSandboxCreateOptions,
} from './types.ts';
