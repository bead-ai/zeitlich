import { RUN_FINDING_CATEGORIES } from './taxonomy.ts';

export interface SidecarFindingCategory {
  /** snake_case, as the built-in ones. */
  id: string;
  definition: string;
}

/** A kind of place a finding or a result can point at, in what the agent produces or cites. */
export interface SidecarRefKind {
  /** snake_case, as `kind` of a reference. */
  id: string;
  /** What such a place is, how its id is written and what it is within. */
  definition: string;
  /**
   * A regular expression an id has to match, or its reference is dropped; its
   * first group, when it has one, is the id that is kept.
   */
  pattern?: string;
}

/** What the agent's reasoning in a turn can be about; turn notes share its thinking out among them. */
export interface SidecarThinkingTopic {
  /** snake_case. */
  id: string;
  definition: string;
}

/**
 * What an agent adds to what its sidecar is asked, for problems only that
 * agent can have. Kept with the thread's request prefix, so an analysis made
 * after the run asks the same.
 */
export interface SidecarGuidance {
  /** Added to every instruction: the turn notes and the final report. */
  instructions?: string;
  /** Problem and finding categories beside the built-in taxonomy. */
  categories?: readonly SidecarFindingCategory[];
  /** What `refs` may point at; without any, the sidecar is asked for none. */
  refKinds?: readonly SidecarRefKind[];
  /** What turn notes split the agent's reasoning into; without any, they are asked for no split. */
  thinkingTopics?: readonly SidecarThinkingTopic[];
  /**
   * What an item the run concludes on is and how a subject spells it, as
   * `a checklist entry, as "criterion <reference>"`. With it, each turn
   * note names the items its turns worked toward, so a result can be traced
   * back through the turns that reached it.
   */
  items?: string;
}

/** What a turn note asks for beyond its built-in fields; constant for a run, so the cache holds. */
export interface SidecarNoteFields {
  thinkingTopics?: readonly [string, ...string[]];
  items?: true;
}

/**
 * Derives what the sidecar should check about one call, from its args and
 * result: shown with the turn that made it, never to the agent. Nothing to
 * check is `null` or `undefined`.
 */
export type SidecarContext<TArgs = unknown, TResult = unknown> = (ctx: {
  args: TArgs;
  result: TResult;
}) => string | null | undefined;

/** Lowest first. */
export const SIDECAR_EFFORTS = [
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

export type SidecarEffort = (typeof SIDECAR_EFFORTS)[number];

/** How a turn note is asked for: unset fields keep the model's or invoker's own. */
export interface SidecarTurnSettings {
  effort?: SidecarEffort;
  /** Output tokens for the note, thinking included. */
  maxTokens?: number;
}

/**
 * A call's settings for the note on its turn: a value, or derived from the
 * call's args and result; `undefined` asks for nothing.
 */
export type SidecarTurnOption<TArgs = unknown, TResult = unknown> =
  | SidecarTurnSettings
  | ((ctx: {
      args: TArgs;
      result: TResult;
    }) => SidecarTurnSettings | undefined);

export function resolveSidecarTurn<TArgs, TResult>(
  option: SidecarTurnOption<TArgs, TResult> | undefined,
  ctx: { args: TArgs; result: TResult },
): SidecarTurnSettings | undefined {
  return typeof option === 'function' ? option(ctx) : option;
}

/** For one note over several calls' turns: the highest effort and the largest cap any asked for. */
export function mergeSidecarTurnSettings(
  settings: readonly (SidecarTurnSettings | undefined)[],
): SidecarTurnSettings | undefined {
  let effort: SidecarEffort | undefined;
  let maxTokens: number | undefined;
  for (const setting of settings) {
    if (
      setting?.effort &&
      (!effort ||
        SIDECAR_EFFORTS.indexOf(setting.effort) >
          SIDECAR_EFFORTS.indexOf(effort))
    ) {
      effort = setting.effort;
    }
    if (
      setting?.maxTokens !== undefined &&
      (maxTokens === undefined || setting.maxTokens > maxTokens)
    ) {
      maxTokens = setting.maxTokens;
    }
  }
  if (!effort && maxTokens === undefined) return undefined;
  return {
    ...(effort && { effort }),
    ...(maxTokens !== undefined && { maxTokens }),
  };
}

/** The built-in taxonomy, then the guidance's own categories; a repeated id keeps its first definition. */
export function sidecarCategories(
  guidance?: SidecarGuidance,
): SidecarFindingCategory[] {
  const categories: SidecarFindingCategory[] = [...RUN_FINDING_CATEGORIES];
  for (const category of guidance?.categories ?? []) {
    if (categories.some((known) => known.id === category.id)) continue;
    categories.push(category);
  }
  return categories;
}

export function sidecarCategoryIds(
  guidance?: SidecarGuidance,
): [string, ...string[]] {
  const [first, ...rest] = sidecarCategories(guidance).map(
    (category) => category.id,
  );
  return [first ?? RUN_FINDING_CATEGORIES[0].id, ...rest];
}

/** Guidance worth keeping: `undefined` when it adds nothing. */
export function effectiveSidecarGuidance(
  guidance: SidecarGuidance | undefined,
): SidecarGuidance | undefined {
  const instructions = guidance?.instructions?.trim();
  const categories = guidance?.categories ?? [];
  const refKinds = guidance?.refKinds ?? [];
  const thinkingTopics = guidance?.thinkingTopics ?? [];
  const items = guidance?.items?.trim();
  if (
    !instructions &&
    categories.length === 0 &&
    refKinds.length === 0 &&
    thinkingTopics.length === 0 &&
    !items
  ) {
    return undefined;
  }
  return {
    ...(instructions && { instructions }),
    ...(categories.length > 0 && { categories: [...categories] }),
    ...(refKinds.length > 0 && { refKinds: [...refKinds] }),
    ...(thinkingTopics.length > 0 && { thinkingTopics: [...thinkingTopics] }),
    ...(items && { items }),
  };
}

/** The guidance's thinking topics, a repeated id kept once; `undefined` without any. */
export function sidecarThinkingTopicIds(
  guidance?: SidecarGuidance,
): [string, ...string[]] | undefined {
  const [first, ...rest] = [
    ...new Set((guidance?.thinkingTopics ?? []).map((topic) => topic.id)),
  ];
  return first === undefined ? undefined : [first, ...rest];
}

/** `undefined` when the guidance asks a note for nothing beyond its built-in fields. */
export function sidecarNoteFields(
  guidance?: SidecarGuidance,
): SidecarNoteFields | undefined {
  const thinkingTopics = sidecarThinkingTopicIds(guidance);
  const items = Boolean(guidance?.items?.trim());
  if (!thinkingTopics && !items) return undefined;
  return {
    ...(thinkingTopics && { thinkingTopics }),
    ...(items && { items: true }),
  };
}
