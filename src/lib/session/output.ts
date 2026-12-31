import type { z } from 'zod';

export type ParsedOutput =
  { success: true; data: unknown } | { success: false; problem: string };

/** Reads a final answer as JSON and checks it against the session's schema. */
export function parseFinalOutput(
  text: string | undefined,
  schema: z.ZodType,
): ParsedOutput {
  let json: unknown;
  try {
    json = JSON.parse(text ?? '');
  } catch {
    return { success: false, problem: 'The answer is not valid JSON.' };
  }
  const parsed = schema.safeParse(json);
  if (parsed.success) return { success: true, data: parsed.data };
  const issues = parsed.error.issues.map(
    (issue) =>
      `${issue.path.length > 0 ? issue.path.join('.') : '(root)'}: ${issue.message}`,
  );
  return {
    success: false,
    problem: `The answer does not match the required schema:\n${issues.join('\n')}`,
  };
}

export function outputCorrection(problem: string): string {
  return `${problem}\n\nReply again with only the JSON answer, matching the schema exactly.`;
}
