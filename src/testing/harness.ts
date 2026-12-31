/**
 * A Temporal test server plus a worker for the workflows under test.
 *
 * Thin by design: the environment and worker are the SDK's own, exposed as
 * they are, and the helpers around them only remove the boilerplate every
 * agent test would otherwise repeat (bundling, the search attribute every
 * subagent writes, replay against the same bundle, orderly teardown).
 */

import type {
  Client,
  WorkflowHandle,
  WorkflowStartOptions,
} from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import {
  bundleWorkflowCode,
  Worker,
  type WorkerOptions,
} from '@temporalio/worker';
import { randomUUID } from 'node:crypto';

type BundlerOptions = NonNullable<WorkerOptions['bundlerOptions']>;
type WebpackConfigHook = NonNullable<BundlerOptions['webpackConfigHook']>;
export type WorkflowHistory = Awaited<
  ReturnType<WorkflowHandle['fetchHistory']>
>;

// Only then is there source to resolve to: the published harness is JavaScript,
// and its worker runs the published build.
const RUNS_FROM_SOURCE = import.meta.url?.endsWith('.ts') ?? false;

/**
 * Resolves zeitlich to its TypeScript source through the
 * `zeitlich-source` export condition, and nothing else: a Node builtin reaching
 * workflow code fails the bundle, which is the point of bundling it.
 */
export const sourceWebpackConfigHook: WebpackConfigHook = (config) => {
  config.resolve = {
    ...config.resolve,
    conditionNames: [
      'zeitlich-source',
      ...(config.resolve?.conditionNames ?? ['import', 'module', 'default']),
    ],
  };
  return config;
};

export type SearchAttributeType =
  'Keyword' | 'Text' | 'Int' | 'Double' | 'Bool' | 'Datetime' | 'KeywordList';

/**
 * Path to a `temporal` CLI to run the test server from instead of the SDK's
 * download. An explicit `server.executable` overrides it.
 */
const TEMPORAL_CLI_PATH_ENV = 'TEMPORAL_CLI_PATH';

type LocalTestWorkflowEnvironmentOptions = NonNullable<
  Parameters<typeof TestWorkflowEnvironment.createLocal>[0]
>;

/**
 * `TestWorkflowEnvironment.createLocal`, run from `TEMPORAL_CLI_PATH` when it
 * is set. The SDK deletes its cached download once it is a day old, so a CLI
 * installed ahead of time (a CI runner image) is only used when named.
 */
export function createLocalTestWorkflowEnvironment(
  options: LocalTestWorkflowEnvironmentOptions = {},
): Promise<TestWorkflowEnvironment> {
  const cliPath = process.env[TEMPORAL_CLI_PATH_ENV];
  return TestWorkflowEnvironment.createLocal({
    ...options,
    server: {
      ...(cliPath && { executable: { type: 'existing-path', path: cliPath } }),
      ...options.server,
      // At the default 20 polls/s, fast activities can wait 50 ms for the next workflow task.
      extraArgs: [
        '--dynamic-config-value',
        'history.transferProcessorMaxPollRPS=200',
        ...(options.server?.extraArgs ?? []),
      ],
    },
  });
}

export interface AgentTestEnvironmentOptions {
  /**
   * Custom search attributes to register on the dev server. `agentStatus`
   * is always registered as a Keyword: every subagent workflow upserts it
   * and the server rejects an unknown attribute.
   */
  searchAttributes?: Record<string, SearchAttributeType>;
  /**
   * Dev server options. `executable` defaults to the SDK's cached download,
   * or to `{ type: 'existing-path', path }` when `TEMPORAL_CLI_PATH` is set.
   */
  server?: LocalTestWorkflowEnvironmentOptions['server'];
}

export interface AgentTestWorkerOptions {
  workflowsPath: string;
  activities: WorkerOptions['activities'];
  /** Defaults to a unique queue per worker. */
  taskQueue?: string;
  /** Defaults to `sourceWebpackConfigHook` when zeitlich runs from its own source. */
  bundlerOptions?: BundlerOptions;
  sinks?: WorkerOptions['sinks'];
  interceptors?: WorkerOptions['interceptors'];
  /**
   * Further `Worker.create` options. The connection, task queue, bundle and
   * activities are the harness's own: `start` sends work to the queue the
   * harness chose, so a different queue here would leave every run waiting.
   */
  workerOptions?: Omit<
    Partial<WorkerOptions>,
    | 'connection'
    | 'taskQueue'
    | 'workflowBundle'
    | 'workflowsPath'
    | 'activities'
  >;
}

export type AgentTestStartOptions = Omit<
  WorkflowStartOptions,
  'taskQueue' | 'workflowId' | 'args'
> & {
  args?: unknown[];
  /** Defaults to `<workflowType>-<uuid>`. */
  workflowId?: string;
};

export interface AgentTestWorker {
  readonly worker: Worker;
  readonly taskQueue: string;
  start(
    workflowType: string,
    options?: AgentTestStartOptions,
  ): Promise<WorkflowHandle>;
  /** `start` and await the result; rejects with the workflow's failure. */
  execute<T>(
    workflowType: string,
    options?: AgentTestStartOptions,
  ): Promise<{ result: T; handle: WorkflowHandle }>;
  /** Replays a history against this worker's bundle; rejects on non-determinism. */
  replay(source: WorkflowHandle | WorkflowHistory): Promise<void>;
  shutdown(): Promise<void>;
}

export interface AgentTestEnvironment {
  readonly env: TestWorkflowEnvironment;
  readonly client: Client;
  /** Creates and runs a worker; it stays up until `shutdown` or `teardown`. */
  worker(options: AgentTestWorkerOptions): Promise<AgentTestWorker>;
  teardown(): Promise<void>;
}

export async function createAgentTestEnvironment(
  options: AgentTestEnvironmentOptions = {},
): Promise<AgentTestEnvironment> {
  const attributes: Record<string, SearchAttributeType> = {
    agentStatus: 'Keyword',
    ...options.searchAttributes,
  };
  const env = await createLocalTestWorkflowEnvironment({
    server: {
      ...options.server,
      extraArgs: [
        ...(options.server?.extraArgs ?? []),
        ...Object.entries(attributes).flatMap(([name, type]) => [
          '--search-attribute',
          `${name}=${type}`,
        ]),
      ],
    },
  });
  const workers: AgentTestWorker[] = [];

  const createWorker = async (
    workerOptions: AgentTestWorkerOptions,
  ): Promise<AgentTestWorker> => {
    const taskQueue =
      workerOptions.taskQueue ?? `zeitlich-test-${randomUUID().slice(0, 8)}`;
    const bundlerOptions = workerOptions.bundlerOptions ?? {
      ...(RUNS_FROM_SOURCE && { webpackConfigHook: sourceWebpackConfigHook }),
    };
    const workflowInterceptorModules =
      workerOptions.interceptors?.workflowModules;
    const workflowBundle = await bundleWorkflowCode({
      workflowsPath: workerOptions.workflowsPath,
      ...bundlerOptions,
      ...(workflowInterceptorModules && { workflowInterceptorModules }),
    });
    const worker = await Worker.create({
      ...workerOptions.workerOptions,
      ...(workerOptions.sinks && { sinks: workerOptions.sinks }),
      ...(workerOptions.interceptors && {
        interceptors: workerOptions.interceptors,
      }),
      connection: env.nativeConnection,
      taskQueue,
      workflowBundle,
      activities: workerOptions.activities,
    });
    const running = worker.run();
    let stopped = false;

    const start = (
      workflowType: string,
      startOptions: AgentTestStartOptions = {},
    ): Promise<WorkflowHandle> => {
      const { workflowId, args, ...rest } = startOptions;
      return env.client.workflow.start(workflowType, {
        ...rest,
        taskQueue,
        workflowId: workflowId ?? `${workflowType}-${randomUUID()}`,
        args: args ?? [],
      });
    };

    const testWorker: AgentTestWorker = {
      worker,
      taskQueue,
      start,
      async execute<T>(
        workflowType: string,
        startOptions?: AgentTestStartOptions,
      ) {
        const handle = await start(workflowType, startOptions);
        const result = (await handle.result()) as T;
        return { result, handle };
      },
      async replay(source) {
        const fromHandle = 'fetchHistory' in source;
        const history = fromHandle ? await source.fetchHistory() : source;
        // The same sinks and interceptors as the live worker: a replay
        // without them logs an error for every sink the workflow referenced.
        await Worker.runReplayHistory(
          {
            workflowBundle,
            ...(workerOptions.sinks && { sinks: workerOptions.sinks }),
            ...(workerOptions.interceptors && {
              interceptors: workerOptions.interceptors,
            }),
          },
          history,
          // The run's own id: a workflow that derives a child id from its own
          // replays only under it.
          fromHandle ? source.workflowId : undefined,
        );
      },
      async shutdown() {
        if (stopped) return;
        stopped = true;
        worker.shutdown();
        await running;
      },
    };
    workers.push(testWorker);
    return testWorker;
  };

  return {
    env,
    client: env.client,
    worker: createWorker,
    async teardown() {
      // Every worker is asked to stop and the server is always closed, so a
      // worker that fails to shut down does not leave the server behind.
      let failure: unknown;
      try {
        for (const worker of workers) {
          try {
            await worker.shutdown();
          } catch (error) {
            failure ??= error;
          }
        }
      } finally {
        await env.teardown();
      }
      if (failure !== undefined) throw failure;
    },
  };
}
