import { applyHookErrorPolicy } from './error-policy.ts';

import { describe, expect, it, vi } from 'vitest';

const boom = () => {
  throw new Error('boom');
};

describe('applyHookErrorPolicy', () => {
  it('rethrows when the policy fails the run', async () => {
    const hooks = applyHookErrorPolicy(
      { onTurnComplete: boom },
      () => 'fail',
      vi.fn(),
    );

    await expect(hooks.onTurnComplete()).rejects.toThrow('boom');
  });

  it('carries on past an ignored hook, reporting it', async () => {
    const onIgnored = vi.fn();
    const hooks = applyHookErrorPolicy(
      { onTurnComplete: boom },
      () => 'ignore',
      onIgnored,
    );

    await expect(hooks.onTurnComplete()).resolves.toBeUndefined();
    expect(onIgnored).toHaveBeenCalledWith(expect.any(Error), 'onTurnComplete');
  });

  it('skips the tool call when a blocked onPreToolUse fails', async () => {
    const hooks = applyHookErrorPolicy(
      { onPreToolUse: boom },
      () => 'block',
      vi.fn(),
    );

    await expect(hooks.onPreToolUse()).resolves.toEqual({
      skip: true,
      reason: 'Blocked: the onPreToolUse hook failed (boom).',
    });
  });

  it('fails a blocked hook that guards no action', async () => {
    const hooks = applyHookErrorPolicy(
      { onSessionEnd: boom },
      () => 'block',
      vi.fn(),
    );

    await expect(hooks.onSessionEnd()).rejects.toThrow('boom');
  });

  it('passes the hook name to the policy and leaves a working hook alone', async () => {
    const policy = vi.fn(() => 'ignore' as const);
    const hooks = applyHookErrorPolicy(
      { onTurnComplete: async () => 'ok', onSessionStart: boom },
      policy,
      vi.fn(),
    );

    await expect(hooks.onTurnComplete()).resolves.toBe('ok');
    await hooks.onSessionStart();
    expect(policy).toHaveBeenCalledWith(expect.any(Error), {
      hook: 'onSessionStart',
    });
  });
});
