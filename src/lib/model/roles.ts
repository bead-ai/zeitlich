import { type ModelId, modelEntry } from './registry.ts';
import {
  type ModelEffortType,
  type ModelProviderType,
  ModelSettings,
  type ModelSettingsType,
} from './settings.ts';

import { z } from 'zod';

export interface ModelRoleDefinition {
  /** The models the role may run on; the worker must build an invoker for each. */
  models: readonly ModelId[];
  default: ModelSettingsType;
  /** False for a role whose calls send no effort, so none can be chosen. */
  setsEffort?: boolean;
}

export interface ModelChoice {
  provider: ModelProviderType;
  model: ModelId;
  /** Empty when the role sets no effort for this model. */
  efforts: readonly ModelEffortType[];
}

type RoleShape<R extends string> = {
  [K in R]: z.ZodOptional<typeof ModelSettings>;
};

export type ModelRoleSettings<R extends string> = {
  [K in R]?: ModelSettingsType;
};

export interface ModelRoles<R extends string> {
  /** Strict, so a role the agent dropped is refused rather than ignored. */
  schema: z.ZodObject<RoleShape<R>, z.core.$strict>;
  choices: Readonly<Record<R, readonly ModelChoice[]>>;
  defaults: Readonly<Record<R, ModelSettingsType>>;
  choice(
    role: R,
    settings: Pick<ModelSettingsType, 'provider' | 'model'>,
  ): ModelChoice | undefined;
  /** Why the settings can't be run, or undefined when every role can. */
  problem(settings: ModelRoleSettings<R>): string | undefined;
  /** The settings over the defaults, which is what a run records. */
  resolve(settings: ModelRoleSettings<R>): Record<R, ModelSettingsType>;
}

/**
 * An agent's model roles (the agent, its workers, its sidecar), each picking
 * from the registry: the choices and the efforts each takes come from
 * {@link MODELS}, so a role can only offer what its model accepts.
 */
export function defineModelRoles<R extends string>(
  definitions: Record<R, ModelRoleDefinition>,
): ModelRoles<R> {
  const roles = Object.keys(definitions) as R[];

  const choices = byRole(roles, (role): readonly ModelChoice[] => {
    const { models, setsEffort = true } = definitions[role];
    return models.map((model) => {
      const entry = modelEntry(model);
      return {
        provider: entry.provider,
        model,
        efforts: setsEffort ? (entry.efforts ?? []) : [],
      };
    });
  });

  const choice: ModelRoles<R>['choice'] = (role, { provider, model }) =>
    choices[role].find(
      (candidate) =>
        candidate.provider === provider && candidate.model === model,
    );

  const problem: ModelRoles<R>['problem'] = (settings) => {
    for (const role of roles) {
      const chosen = settings[role];
      if (!chosen) continue;
      const found = choice(role, chosen);
      if (!found) {
        return `The ${role} can't run on ${chosen.provider}:${chosen.model}.`;
      }
      if (chosen.effort && !found.efforts.includes(chosen.effort)) {
        return `The ${role} on ${chosen.model} takes no "${chosen.effort}" effort.`;
      }
    }
    return undefined;
  };

  const defaults = byRole(roles, (role) => definitions[role].default);

  const defaultsProblem = problem(defaults);
  if (defaultsProblem) throw new Error(`Default settings: ${defaultsProblem}`);

  return {
    schema: z.object(byRole(roles, () => ModelSettings.optional())).strict(),
    choices,
    defaults,
    choice,
    problem,
    resolve: (settings) => ({ ...defaults, ...settings }),
  };
}

function byRole<R extends string, T>(
  roles: readonly R[],
  value: (role: R) => T,
): Record<R, T> {
  const result = {} as Record<R, T>;
  for (const role of roles) result[role] = value(role);
  return result;
}
