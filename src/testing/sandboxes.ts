/**
 * In-memory sandboxes registered under a production provider's activity
 * names, so a workflow that proxies `e2b<Scope><Op>` runs against
 * memory with no change. The provider keeps each sandbox's files after the
 * session destroys it on exit, which is where a test reads what the agent
 * wrote.
 */

import {
  SandboxManager,
  type SandboxManagerHooks,
} from '../lib/sandbox/manager.ts';
import type { Sandbox, SandboxCreateOptions } from '../lib/sandbox/types.ts';
import type { JsonValue } from '../lib/state/types.ts';
import type {
  ActivityToolHandler,
  RouterContext,
  ToolHandlerResponse,
} from '../lib/tool-router/types.ts';
import {
  type WithSandboxOptions,
  withSandbox,
} from '../lib/tool-router/with-sandbox.ts';
import {
  type InMemoryCaps,
  type InMemorySandboxOptions,
  InMemorySandboxProvider,
} from './in-memory-sandbox.ts';

export interface InMemorySandboxesOptions<
  TId extends string,
> extends InMemorySandboxOptions {
  /** Provider id the activities register under. Defaults to `inMemory`. */
  id?: TId;
  hooks?: SandboxManagerHooks<SandboxCreateOptions, unknown>;
}

export interface InMemorySandboxes<TId extends string> {
  readonly provider: InMemorySandboxProvider<TId>;
  readonly manager: SandboxManager<
    SandboxCreateOptions,
    Sandbox,
    TId,
    unknown,
    InMemoryCaps
  >;
  /** `${id}<Scope><Op>` for every lifecycle op, as `proxy<Provider>SandboxOps(scope)` names them. */
  createActivities(scope: string): Record<string, unknown>;
  /** Text content by path of a sandbox, live or already destroyed; `undefined` for an unknown id. */
  files(sandboxId: string): Promise<Record<string, string> | undefined>;
  live(): string[];
  destroyed(): string[];
  /** A tool handler bound to the sandbox named in its router context. */
  withSandbox<TArgs, TResult, TToolResponse = JsonValue>(
    handler: (
      args: TArgs,
      context: RouterContext & { sandbox: Sandbox; sandboxId: string },
    ) => Promise<ToolHandlerResponse<TResult, TToolResponse>>,
    options?: WithSandboxOptions,
  ): ActivityToolHandler<
    TArgs,
    TResult | null,
    RouterContext,
    TToolResponse | string
  >;
}

export function createInMemorySandboxes<TId extends string = 'inMemory'>(
  options: InMemorySandboxesOptions<TId> = {},
): InMemorySandboxes<TId> {
  const { hooks, ...providerOptions } = options;
  const provider = new InMemorySandboxProvider<TId>(providerOptions);
  const manager = new SandboxManager<
    SandboxCreateOptions,
    Sandbox,
    TId,
    unknown,
    InMemoryCaps
  >(provider, hooks ? { hooks } : undefined);
  return {
    provider,
    manager,
    createActivities: (scope) => manager.createActivities(scope),
    files: (sandboxId) => provider.filesOf(sandboxId),
    live: () => provider.live(),
    destroyed: () => provider.destroyed(),
    withSandbox: (handler, withOptions) =>
      withSandbox(manager, handler, withOptions),
  };
}
