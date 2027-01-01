import {
  installWorkflowRuntime,
  isCancellation,
  log,
  now,
  runInfo,
  setAttributes,
  sinks,
  steps,
  uuid4,
  type WorkflowRuntime,
} from './workflow.ts';

import { afterEach, describe, expect, it, vi } from 'vitest';

function fakeRuntime(): WorkflowRuntime {
  return {
    steps: vi.fn(() => ({})) as WorkflowRuntime['steps'],
    runInfo: vi.fn(() => ({
      workflowId: 'wf',
      runId: 'run',
      workflowType: 'Research',
      attributes: {},
    })),
    uuid4: vi.fn(() => '00000000-0000-4000-8000-000000000000'),
    now: vi.fn(() => 1_700_000_000_000),
    setAttributes: vi.fn(),
    sinks: vi.fn(() => ({})) as WorkflowRuntime['sinks'],
    isCancellation: vi.fn(() => true),
    log: {
      trace: vi.fn(),
      debug: vi.fn(),
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
}

describe('workflow runtime port', () => {
  let restore: WorkflowRuntime | undefined;

  afterEach(() => {
    if (restore) installWorkflowRuntime(restore);
    restore = undefined;
  });

  it('delegates every primitive to the installed runtime', () => {
    const runtime = fakeRuntime();
    restore = installWorkflowRuntime(runtime);
    const options = { startToCloseTimeout: '10s' } as const;
    const cancelled = new Error('cancelled');

    steps(options);
    setAttributes({ agentStatus: ['COMPLETED'] });
    sinks();

    expect(runtime.steps).toHaveBeenCalledWith(options);
    expect(runInfo().workflowType).toBe('Research');
    expect(uuid4()).toBe('00000000-0000-4000-8000-000000000000');
    expect(now()).toBe(1_700_000_000_000);
    expect(runtime.setAttributes).toHaveBeenCalledWith({
      agentStatus: ['COMPLETED'],
    });
    expect(runtime.sinks).toHaveBeenCalledOnce();
    expect(isCancellation(cancelled)).toBe(true);
    expect(runtime.isCancellation).toHaveBeenCalledWith(cancelled);
  });

  it('passes log calls through with the arguments they were given', () => {
    const runtime = fakeRuntime();
    restore = installWorkflowRuntime(runtime);

    log.warn('relay failed', { attempt: 2 });
    log.info('started');

    expect(runtime.log.warn).toHaveBeenCalledWith('relay failed', {
      attempt: 2,
    });
    // No trailing `undefined`: an engine may tell the two calls apart.
    expect(runtime.log.info).toHaveBeenCalledWith('started');
  });

  it('returns the runtime it replaces', () => {
    const first = fakeRuntime();
    const second = fakeRuntime();
    restore = installWorkflowRuntime(first);

    expect(installWorkflowRuntime(second)).toBe(first);
    uuid4();

    expect(second.uuid4).toHaveBeenCalledOnce();
    expect(first.uuid4).not.toHaveBeenCalled();
  });
});
