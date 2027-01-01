import { toApplicationFailure } from '../../errors-temporal/index.ts';

import type { Sandbox } from '../sandbox/types.ts';
import { SandboxNotFoundError } from '../sandbox/types.ts';
import type { ToolResultConfig } from '../types.ts';
import { withAutoAppend } from './auto-append.ts';
import type { RouterContext, ToolHandlerResponse } from './types.ts';
import { withSandbox } from './with-sandbox.ts';

import { CancelledFailure } from '@temporalio/common';
import { MockActivityEnvironment } from '@temporalio/testing';
import { describe, expect, it, vi } from 'vitest';

describe('auto-append cancellation', () => {
  const ToolContext = {
    threadId: 'thread',
    toolCallId: 'call',
    toolName: 'Slow',
  };

  it('does not run a handler whose activity was already canceled', async () => {
    const env = new MockActivityEnvironment();
    const handler = vi.fn(async () => ({ toolResponse: 'late', data: null }));
    const append = vi.fn();
    env.cancel();
    await expect(
      env.run(withAutoAppend(append, handler), {}, ToolContext),
    ).rejects.toBeInstanceOf(CancelledFailure);
    expect(handler).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  });

  it.each(['CANCELLED', 'TIMED_OUT'] as const)(
    'does not save when a handler ignores %s and returns later',
    async (reason) => {
      const env = new MockActivityEnvironment({ heartbeatTimeoutMs: 100 });
      const append = vi.fn();
      let finish: () => void = () => undefined;
      const waiting = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let markStarted: () => void = () => undefined;
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const handler = withAutoAppend(append, async () => {
        markStarted();
        await waiting;
        return { toolResponse: 'late', data: null };
      });
      const result = env.run(handler, {}, ToolContext);
      const rejection = expect(result).rejects.toBeInstanceOf(CancelledFailure);
      await started;
      env.cancel(reason);
      finish();
      await rejection;
      expect(append).not.toHaveBeenCalled();
    },
  );
});

describe('withAutoAppend', () => {
  it('preserves original data and state update but replaces toolResponse', async () => {
    const threadHandler = async () => undefined;

    const innerHandler = async (): Promise<
      ToolHandlerResponse<{ large: string }>
    > => ({
      toolResponse: 'A'.repeat(10000),
      data: { large: 'summary' },
      stateUpdate: { queue: 'worker-1' },
    });

    const wrapped = withAutoAppend(threadHandler, innerHandler);

    const result = await wrapped(
      {},
      { threadId: 't', toolCallId: 'tc', toolName: 'BigTool' },
    );

    expect(result.toolResponse).toBe('Response appended via withAutoAppend');
    expect(result.data).toEqual({ large: 'summary' });
    expect(result.stateUpdate).toEqual({ queue: 'worker-1' });
    expect(result.resultAppended).toBe(true);
  });

  it('propagates handler errors without appending', async () => {
    const appendSpy = vi.fn();
    const threadHandler = appendSpy;

    const innerHandler = async (): Promise<ToolHandlerResponse<null>> => {
      throw new Error('handler failed');
    };

    const wrapped = withAutoAppend(threadHandler, innerHandler);

    await expect(
      wrapped({}, { threadId: 't', toolCallId: 'tc', toolName: 'Fail' }),
    ).rejects.toThrow('handler failed');

    expect(appendSpy).not.toHaveBeenCalled();
  });

  it('uses correct context fields for thread handler config', async () => {
    let capturedConfig: ToolResultConfig | null = null;
    const threadHandler = async (_id: string, config: ToolResultConfig) => {
      capturedConfig = config;
    };

    const innerHandler = async (): Promise<ToolHandlerResponse<null>> => ({
      toolResponse: 'result content',
      data: null,
    });

    const wrapped = withAutoAppend(threadHandler, innerHandler);

    await wrapped(
      {},
      {
        threadId: 'my-thread',
        toolCallId: 'my-tc',
        toolName: 'MyTool',
        sandboxId: 'sb-1',
      },
    );

    expect(capturedConfig).toEqual({
      threadId: 'my-thread',
      toolCallId: 'my-tc',
      toolName: 'MyTool',
      content: 'result content',
      overwrite: true,
    });
  });

  it('forwards threadKey when present in context', async () => {
    let capturedConfig: ToolResultConfig | null = null;
    const threadHandler = async (_id: string, config: ToolResultConfig) => {
      capturedConfig = config;
    };

    const innerHandler = async (): Promise<ToolHandlerResponse<null>> => ({
      toolResponse: 'content',
      data: null,
    });

    const wrapped = withAutoAppend(threadHandler, innerHandler);

    await wrapped(
      {},
      {
        threadId: 't-1',
        threadKey: 'custom-key',
        toolCallId: 'tc-1',
        toolName: 'Tool',
      },
    );

    expect(capturedConfig).toEqual({
      threadId: 't-1',
      threadKey: 'custom-key',
      toolCallId: 'tc-1',
      toolName: 'Tool',
      content: 'content',
      overwrite: true,
    });
  });
});

describe('withSandbox', () => {
  function createMockSandbox(): Sandbox {
    return {
      id: 'mock-sandbox',
      capabilities: {
        filesystem: true,
        execution: true,
        persistence: false,
      },
      fs: {
        workspaceBase: '/',
        exists: async () => false,
        stat: async () => ({
          isFile: false,
          isDirectory: false,
          isSymbolicLink: false,
          size: 0,
          mtime: new Date(),
        }),
        readdir: async () => [],
        readdirWithFileTypes: async () => [],
        readFile: async () => '',
        readFileBuffer: async () => new Uint8Array(),
        writeFile: async () => undefined,
        appendFile: async () => undefined,
        mkdir: async () => undefined,
        rm: async () => undefined,
        cp: async () => undefined,
        mv: async () => undefined,
        readlink: async () => '',
        resolvePath: (base: string, path: string) => `${base}/${path}`,
      },
      exec: async () => ({ stdout: '', stderr: '', exitCode: 0 }),
      destroy: async () => undefined,
    };
  }

  it('returns error when no sandboxId is present', async () => {
    const manager = {
      getSandbox: vi.fn(),
    };

    const handler = async (): Promise<ToolHandlerResponse<string>> => ({
      toolResponse: 'should not run',
      data: 'nope',
    });

    const wrapped = withSandbox(manager, handler);

    const result = await wrapped(
      {},
      {
        threadId: 'thread-1',
        toolCallId: 'tc-1',
        toolName: 'Bash',
      },
    );

    expect(result.toolResponse).toContain('No sandbox configured');
    expect(result.toolResponse).toContain('Bash');
    expect(result.data).toBeNull();
    expect(manager.getSandbox).not.toHaveBeenCalled();
  });

  it('propagates SandboxNotFoundError by default (no translate option)', async () => {
    const manager = {
      getSandbox: async (): Promise<Sandbox> => {
        throw toApplicationFailure(new SandboxNotFoundError('sb-gone'));
      },
    };

    const handler = async (): Promise<ToolHandlerResponse<null>> => ({
      toolResponse: 'ok',
      data: null,
    });

    const wrapped = withSandbox(manager, handler);

    await expect(
      wrapped(
        {},
        {
          threadId: 't',
          toolCallId: 'tc',
          toolName: 'Bash',
          sandboxId: 'sb-gone',
        },
      ),
    ).rejects.toMatchObject({ type: 'sandbox.not_found' });
  });

  it('translates SandboxNotFoundError into a structured response when opted in', async () => {
    const manager = {
      getSandbox: async (): Promise<Sandbox> => {
        throw toApplicationFailure(new SandboxNotFoundError('sb-gone'));
      },
    };

    const innerCalled = vi.fn();
    const handler = async (): Promise<ToolHandlerResponse<null>> => {
      innerCalled();
      return { toolResponse: 'ok', data: null };
    };

    const wrapped = withSandbox(manager, handler, {
      translateSandboxNotFound: true,
    });

    const result = await wrapped(
      {},
      {
        threadId: 't',
        toolCallId: 'tc',
        toolName: 'Bash',
        sandboxId: 'sb-gone',
      },
    );

    expect(result.toolResponse).toContain('Bash');
    expect(result.toolResponse).toContain('execution environment');
    expect(result.toolResponse).toContain('no longer available');
    expect(result.toolResponse).toContain('could not be completed');
    expect(result.toolResponse).not.toContain('session cannot continue');
    expect(result.data).toBeNull();
    expect(innerCalled).not.toHaveBeenCalled();
  });

  it('uses sandboxNotFoundToolResponse as the tool response when set', async () => {
    const manager = {
      getSandbox: async (): Promise<Sandbox> => {
        throw toApplicationFailure(new SandboxNotFoundError('sb-gone'));
      },
    };

    const handler = async (): Promise<ToolHandlerResponse<null>> => ({
      toolResponse: 'ok',
      data: null,
    });

    const wrapped = withSandbox(manager, handler, {
      translateSandboxNotFound: true,
      sandboxNotFoundToolResponse:
        'El entorno de ejecución ya no está disponible. Reinicia el agente.',
    });

    const result = await wrapped(
      {},
      {
        threadId: 't',
        toolCallId: 'tc',
        toolName: 'Bash',
        sandboxId: 'sb-gone',
      },
    );

    expect(result.toolResponse).toBe(
      'El entorno de ejecución ya no está disponible. Reinicia el agente.',
    );
    expect(result.toolResponse).not.toContain('execution environment');
    expect(result.toolResponse).not.toContain('Bash');
    expect(result.data).toBeNull();
  });

  it('ignores sandboxNotFoundToolResponse when translateSandboxNotFound is not enabled', async () => {
    const manager = {
      getSandbox: async (): Promise<Sandbox> => {
        throw toApplicationFailure(new SandboxNotFoundError('sb-gone'));
      },
    };

    const handler = async (): Promise<ToolHandlerResponse<null>> => ({
      toolResponse: 'ok',
      data: null,
    });

    const wrapped = withSandbox(manager, handler, {
      sandboxNotFoundToolResponse: 'should not be used',
    });

    await expect(
      wrapped(
        {},
        {
          threadId: 't',
          toolCallId: 'tc',
          toolName: 'Bash',
          sandboxId: 'sb-gone',
        },
      ),
    ).rejects.toMatchObject({ type: 'sandbox.not_found' });
  });

  it('does not translate non-SandboxNotFoundError errors when translate option is set', async () => {
    const manager = {
      getSandbox: async (): Promise<Sandbox> => {
        throw new Error('network down');
      },
    };

    const handler = async (): Promise<ToolHandlerResponse<null>> => ({
      toolResponse: 'ok',
      data: null,
    });

    const wrapped = withSandbox(manager, handler, {
      translateSandboxNotFound: true,
    });

    await expect(
      wrapped(
        {},
        {
          threadId: 't',
          toolCallId: 'tc',
          toolName: 'Bash',
          sandboxId: 'sb-gone',
        },
      ),
    ).rejects.toThrow('network down');
  });

  it('passes all RouterContext fields through to inner handler', async () => {
    const mockSandbox = createMockSandbox();
    const manager = {
      getSandbox: async (id: string) => {
        expect(id).toBe('my-sandbox');
        return mockSandbox;
      },
    };

    let capturedCtx:
      | (RouterContext & { sandbox: Sandbox; sandboxId: string })
      | null = null;

    const handler = async (
      _args: unknown,
      ctx: RouterContext & { sandbox: Sandbox; sandboxId: string },
    ): Promise<ToolHandlerResponse<null>> => {
      capturedCtx = ctx;
      return { toolResponse: 'ok', data: null };
    };

    const wrapped = withSandbox(manager, handler);

    await wrapped(
      {},
      {
        threadId: 'my-thread',
        toolCallId: 'my-tc',
        toolName: 'MyTool',
        sandboxId: 'my-sandbox',
      },
    );

    expect(capturedCtx).toEqual(
      expect.objectContaining({
        threadId: 'my-thread',
        toolCallId: 'my-tc',
        toolName: 'MyTool',
        sandboxId: 'my-sandbox',
        sandbox: mockSandbox,
      }),
    );
  });

  it('handles sandboxId with empty string as falsy', async () => {
    const manager = { getSandbox: vi.fn() };

    const handler = async (): Promise<ToolHandlerResponse<null>> => ({
      toolResponse: 'nope',
      data: null,
    });

    const wrapped = withSandbox(manager, handler);

    const result = await wrapped(
      {},
      {
        threadId: 't',
        toolCallId: 'tc',
        toolName: 'Test',
        sandboxId: '',
      },
    );

    expect(result.toolResponse).toContain('No sandbox configured');
    expect(manager.getSandbox).not.toHaveBeenCalled();
  });
});
