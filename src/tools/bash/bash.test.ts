import type {
  ExecResult,
  Sandbox,
  SandboxCreateOptions,
} from '../../lib/sandbox/types.ts';
import { SandboxManager } from '../../lib/sandbox/manager.ts';
import type { RouterContext } from '../../lib/tool-router/types.ts';
import { withSandbox } from '../../lib/tool-router/with-sandbox.ts';
import { InMemorySandboxProvider } from '../../testing/in-memory-sandbox.ts';
import { bashHandler } from './handler.ts';

import { describe, expect, it } from 'vitest';

// The in-memory sandbox does not run a real shell; `exec` is stubbed. These
// tests cover the handler's wiring and response formatting, not shell
// semantics.

const ctx = (id: string): RouterContext => ({
  sandboxId: id,
  threadId: 'test-thread',
  toolCallId: 'test-call',
  toolName: 'Bash',
});

async function setup(exec?: (command: string) => ExecResult) {
  const manager: SandboxManager<SandboxCreateOptions, Sandbox, 'inMemory'> =
    new SandboxManager(
      new InMemorySandboxProvider(exec ? { exec } : undefined),
    );
  const result = await manager.create();
  const sandboxId = (result as NonNullable<typeof result>).sandboxId;
  const handler = withSandbox(manager, bashHandler);
  return { manager, sandboxId, handler };
}

describe('bash handler with sandbox', () => {
  it('forwards the command to sandbox.exec and returns its result', async () => {
    let received: string | undefined;
    const { sandboxId, handler } = await setup((command) => {
      received = command;
      return { exitCode: 0, stdout: 'canned-out', stderr: 'canned-err' };
    });

    const { data } = await handler({ command: 'echo hi' }, ctx(sandboxId));

    expect(received).toBe('echo hi');
    expect(data?.exitCode).toBe(0);
    expect(data?.stdout).toBe('canned-out');
    expect(data?.stderr).toBe('canned-err');
  });

  it('propagates non-zero exit codes', async () => {
    const { sandboxId, handler } = await setup(() => ({
      exitCode: 1,
      stdout: '',
      stderr: 'boom',
    }));

    const { data } = await handler({ command: 'whatever' }, ctx(sandboxId));
    expect(data?.exitCode).toBe(1);
  });

  it('formats the toolResponse with exit code, stdout and stderr', async () => {
    const { sandboxId, handler } = await setup(() => ({
      exitCode: 0,
      stdout: 'the-output',
      stderr: '',
    }));

    const { toolResponse } = await handler(
      { command: 'echo test' },
      ctx(sandboxId),
    );
    expect(toolResponse).toContain('Exit code: 0');
    expect(toolResponse).toContain('stdout:');
    expect(toolResponse).toContain('the-output');
  });

  it('returns error when no sandboxId in context', async () => {
    const { handler } = await setup();
    const { toolResponse, data } = await handler(
      { command: 'echo hi' },
      {
        threadId: 'test-thread',
        toolCallId: 'test-call',
        toolName: 'Bash',
      },
    );
    expect(toolResponse).toContain('No sandbox configured');
    expect(data).toBeNull();
  });
});
