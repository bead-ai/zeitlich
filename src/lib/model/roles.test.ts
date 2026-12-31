import { defineModelRoles } from './roles.ts';

import { describe, expect, it } from 'vitest';

const roles = defineModelRoles({
  agent: {
    models: ['claude-opus-5-5', 'gemini-4-neon'],
    default: {
      provider: 'anthropic',
      model: 'claude-opus-5-5',
      effort: 'high',
    },
  },
  sidecar: {
    models: ['claude-haiku-5-5'],
    default: { provider: 'anthropic', model: 'claude-haiku-5-5' },
    setsEffort: false,
  },
});

describe('defineModelRoles', () => {
  it("offers each model's efforts from the registry, and none to a role that sets none", () => {
    expect(roles.choices.agent).toEqual([
      {
        provider: 'anthropic',
        model: 'claude-opus-5-5',
        efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      },
      {
        provider: 'google',
        model: 'gemini-4-neon',
        efforts: ['low', 'medium', 'high', 'xhigh'],
      },
    ]);
    expect(roles.choices.sidecar).toEqual([
      { provider: 'anthropic', model: 'claude-haiku-5-5', efforts: [] },
    ]);
  });

  it('names the first role that cannot run', () => {
    expect(
      roles.problem({ agent: { provider: 'google', model: 'gemini-4-neon' } }),
    ).toBeUndefined();
    expect(
      roles.problem({
        sidecar: { provider: 'google', model: 'gemini-4-neon' },
      }),
    ).toBe("The sidecar can't run on google:gemini-4-neon.");
    expect(
      roles.problem({
        agent: { provider: 'google', model: 'gemini-4-neon', effort: 'max' },
      }),
    ).toBe('The agent on gemini-4-neon takes no "max" effort.');
    expect(
      roles.problem({
        sidecar: {
          provider: 'anthropic',
          model: 'claude-haiku-5-5',
          effort: 'low',
        },
      }),
    ).toBe('The sidecar on claude-haiku-5-5 takes no "low" effort.');
  });

  it('refuses a role the agent does not have', () => {
    expect(roles.schema.safeParse({ workers: {} }).success).toBe(false);
  });

  it('refuses defaults that cannot run', () => {
    expect(() =>
      defineModelRoles({
        agent: {
          models: ['claude-opus-5-5'],
          default: { provider: 'google', model: 'gemini-4-neon' },
        },
      }),
    ).toThrow("Default settings: The agent can't run on google:gemini-4-neon.");
  });

  it('lays the settings over the defaults', () => {
    const agent = { provider: 'google', model: 'gemini-4-neon' } as const;
    expect(roles.resolve({ agent })).toEqual({
      agent,
      sidecar: roles.defaults.sidecar,
    });
  });
});
