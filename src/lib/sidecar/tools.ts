import type { SidecarResponse } from '../model/sidecar.ts';
import type { SerializableToolDefinition } from '../types.ts';
import type { SidecarNoteFields } from './guidance.ts';
import {
  finalAnalysisSchemaFor,
  type SidecarAnswer,
  turnNoteSchemaFor,
} from './schema.ts';
import { RUN_FINDING_CATEGORY_IDS } from './taxonomy.ts';

import { z } from 'zod';

export const SIDECAR_NOTE_TOOL = 'sidecar_record_note';
export const SIDECAR_ANALYSIS_TOOL = 'sidecar_submit_analysis';

// Strict mode writes an object's required fields first and its optional ones
// after them, whatever order the instruction gives. With every field required
// the model writes them in the instruction's order; an empty text or list, or
// a turn 0, stands for none.
const requireEveryField = (node: unknown): unknown => {
  if (Array.isArray(node)) return node.map(requireEveryField);
  if (typeof node !== 'object' || node === null) return node;
  const copy = Object.fromEntries(
    Object.entries(node).map(([key, value]) => [key, requireEveryField(value)]),
  );
  return copy.type === 'object' && copy.properties
    ? { ...copy, required: Object.keys(copy.properties) }
    : copy;
};

const inputSchema = (schema: z.ZodType): Record<string, unknown> => {
  const { $schema: _, ...json } = z.toJSONSchema(schema, { io: 'input' });
  return requireEveryField(json) as Record<string, unknown>;
};

/**
 * The sidecar's own tools. An invoker sends both with every call, turn notes
 * and the final one alike, so each request starts the same and the cache
 * holds; which one to call is the instruction's to say. `categories` are the
 * ids a problem or finding may take, the built-in taxonomy by default, and
 * `noteFields` what a note adds to its built-in fields.
 */
export function sidecarTools(
  categories: readonly [string, ...string[]] = RUN_FINDING_CATEGORY_IDS,
  noteFields?: SidecarNoteFields,
): SerializableToolDefinition[] {
  return [
    {
      name: SIDECAR_NOTE_TOOL,
      description:
        "Record what happened in the assistant's turns the note covers.",
      schema: inputSchema(turnNoteSchemaFor(categories, noteFields)),
      strict: true,
    },
    {
      name: SIDECAR_ANALYSIS_TOOL,
      description:
        'Submit the report on the whole run once the assistant has finished.',
      schema: inputSchema(finalAnalysisSchemaFor(categories)),
      strict: true,
    },
  ];
}

export function sidecarAnswer(
  response: Pick<SidecarResponse, 'text' | 'toolCall'>,
  tool: string,
): SidecarAnswer {
  return {
    text: response.text,
    ...(response.toolCall?.name === tool && { input: response.toolCall.input }),
  };
}
