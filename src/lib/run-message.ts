/**
 * What a run writes into its agent's thread for the model alone goes in one
 * tag, so the model tells it from a person's words. What a reader is shown is
 * decided by the block's model-only mark (`model-only.ts`), not by the tag.
 */

const OPENER =
  'This is from the run, not from the user, and the user cannot see it.';

// The text cannot close its own tag early, so the model reads all of it as the run's.
const sealed = (text: string) => text.replace(/<\/(run_\w+)>/g, '</ $1>');

/** What the run tells its agent: a message of its own, or a note ahead of a person's. */
export const runMessage = (text: string): string =>
  `<run_message>${OPENER} ${sealed(text)}</run_message>`;
