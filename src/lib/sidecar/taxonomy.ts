export const RUN_FINDING_CATEGORIES = [
  {
    id: 'tool_error_unrecovered',
    definition:
      'A tool call failed and the agent neither tried a different approach nor acknowledged the failure in its result.',
  },
  {
    id: 'repeated_action_loop',
    definition:
      'The same tool was called with the same arguments again without new information in between.',
  },
  {
    id: 'premature_termination',
    definition:
      'The agent stopped before the task was done, without saying what was left or why.',
  },
  {
    id: 'task_derailment',
    definition:
      'The agent worked on something other than what it was asked, or ignored an explicit instruction.',
  },
  {
    id: 'insufficient_verification',
    definition:
      'A result was reported without a check the assistant had available and that was cheap.',
  },
  {
    id: 'missing_clarification',
    definition:
      'The task was ambiguous or under-specified, the agent had a way to ask the user, and it guessed instead.',
  },
  {
    id: 'inaccurate_self_report',
    definition:
      'The final message claims something the timeline shows did not happen, or omits something that did.',
  },
  {
    id: 'context_loss',
    definition:
      'The agent forgot or contradicted information it had earlier in the run.',
  },
  {
    id: 'provider_failure',
    definition:
      'A model or provider problem shaped the outcome: an interrupted turn, a refusal, running out of turns.',
  },
  {
    id: 'wasted_effort',
    definition:
      'Work that did not contribute to the result: redundant reads, needless detours, over-long exploration, a call sent again because the first left something out.',
  },
  {
    id: 'reasoning_confusion',
    definition:
      "The assistant's reasoning misread the task or a tool result, was unsure what to do and acted anyway without saying so, or planned one thing while the turn did another.",
  },
  {
    id: 'malformed_tool_call',
    definition:
      'The tool rejected a call: an unknown tool, or arguments that did not fit what it takes. A call the tool accepted is not malformed.',
  },
] as const satisfies readonly { id: string; definition: string }[];

export type RunFindingCategory = (typeof RUN_FINDING_CATEGORIES)[number]['id'];

export const RUN_FINDING_CATEGORY_IDS = RUN_FINDING_CATEGORIES.map(
  (category) => category.id,
) as [RunFindingCategory, ...RunFindingCategory[]];
