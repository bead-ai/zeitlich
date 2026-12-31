import type { SidecarNoteFields, SidecarRefKind } from './guidance.ts';
import { readNoteItems } from './items.ts';
import { dropMergedItems } from './merged-items.ts';
import { findingRefs } from './refs.ts';
import { RUN_FINDING_CATEGORY_IDS } from './taxonomy.ts';
import { readThinkingShares } from './thinking.ts';
import {
  MAX_DISMISSED_PROBLEMS,
  MAX_EVIDENCE_QUOTE_CHARS,
  MAX_FINDING_EVIDENCE,
  MAX_FINDING_SUBJECT_CHARS,
  MAX_FINDING_SUMMARY_CHARS,
  MAX_FINDINGS,
  MAX_NOTE_FOUND_CHARS,
  MAX_NOTE_ITEMS_CHARS,
  MAX_NOTE_PROBLEMS,
  MAX_NOTE_REF_CHARS,
  MAX_NOTE_REFS,
  MAX_NOTE_TEXT_CHARS,
  MAX_NOTE_THINKING_CHARS,
  MAX_NOTE_TOOLS,
  MAX_RESULT_CHARS,
  MAX_RESULT_DETAIL_CHARS,
  MAX_REVIEW_NOTES,
  MAX_SUMMARY_ABSTRACT_CHARS,
  MAX_SUMMARY_OUTCOME_CHARS,
  MAX_SUMMARY_PHASE_CHARS,
  MAX_SUMMARY_PHASES,
  MAX_SUMMARY_RESULTS,
  RUN_FINDING_SEVERITIES,
  RUN_FINDING_STANDINGS,
  RUN_RESULT_AGREEMENTS,
  type SidecarEntry,
} from './types.ts';
import { readWrittenEvidence } from './written-evidence.ts';

import { z } from 'zod';

const turn = z.number().int().min(1);
const phaseKind = z.enum(['explore', 'act', 'verify', 'report']);

export const runSummarySchema = z.object({
  abstract: z.string().min(1).max(MAX_SUMMARY_ABSTRACT_CHARS),
  outcome: z
    .string()
    .min(1)
    .max(MAX_SUMMARY_OUTCOME_CHARS)
    .describe(
      `How the run ended and whether that matched the ask, in at most ${MAX_SUMMARY_OUTCOME_CHARS - 20} characters.`,
    ),
  phases: z
    .array(
      z.object({
        kind: phaseKind,
        fromTurn: turn,
        toTurn: turn,
        text: z.string().min(1).max(MAX_SUMMARY_PHASE_CHARS),
      }),
    )
    .max(MAX_SUMMARY_PHASES),
});
export type SubmittedSummary = z.infer<typeof runSummarySchema>;

// The sidecar's tools ask for every field, an empty text standing for none.
const textOrEmpty = (max: number) =>
  z
    .string()
    .max(max)
    .transform((text) => text.trim() || undefined)
    .optional();

// Not `refs`, as a note's own list of what it worked on is: a model writes two
// fields of one name in one format.
const places = z.string().default('');

const resultSchema = z.object({
  item: z.string().min(1).max(MAX_FINDING_SUBJECT_CHARS),
  result: z.string().min(1).max(MAX_RESULT_CHARS),
  places,
  agreement: z.enum(RUN_RESULT_AGREEMENTS),
  detail: textOrEmpty(MAX_RESULT_DETAIL_CHARS),
});

const finalSummarySchema = runSummarySchema.extend({
  results: z.array(resultSchema).max(MAX_SUMMARY_RESULTS).default([]),
});

const severity = z.enum(RUN_FINDING_SEVERITIES);
// One verdict on what was written: `none` takes the problem back, and
// `misstates_result` is kept as high.
const verdict = z.enum(['none', ...RUN_FINDING_SEVERITIES, 'misstates_result']);
const summary = z.string().min(1).max(MAX_FINDING_SUMMARY_CHARS);
const subject = textOrEmpty(MAX_FINDING_SUBJECT_CHARS);
const standing = z.enum(RUN_FINDING_STANDINGS).optional();
// 0 stands for none.
const resolvedTurn = z.number().int().min(0).optional();
const evidenceItem = z.object({
  turn,
  quote: z.string().max(MAX_EVIDENCE_QUOTE_CHARS).optional(),
});
const evidence = z
  .array(z.preprocess(readWrittenEvidence, evidenceItem))
  .max(MAX_FINDING_EVIDENCE);
// What the sidecar is asked for. A list of objects inside a list of objects
// takes the largest share of the strict grammar.
const writtenEvidence = z.array(z.string()).max(MAX_FINDING_EVIDENCE);

const entryRef = z.string().regex(/^e\d{1,7}$/);

// What an invoker adds to a quote it looked up; the sidecar is never asked
// for either.
const anchoredEvidence = z
  .array(
    z.preprocess(
      readWrittenEvidence,
      evidenceItem.extend({
        ref: entryRef.optional(),
        verified: z.boolean().optional(),
      }),
    ),
  )
  .max(MAX_FINDING_EVIDENCE);

type CategoryIds = readonly [string, ...string[]];
type EvidenceSchema =
  typeof writtenEvidence | typeof evidence | typeof anchoredEvidence;

const findingSchemaFor = <E extends EvidenceSchema>(
  categories: CategoryIds,
  evidenceSchema: E,
) =>
  // In the order it is written: the verdicts follow the text they judge.
  z.object({
    category: z.enum(categories),
    subject,
    summary,
    evidence: evidenceSchema,
    standing,
    resolvedTurn,
    severity: verdict,
    places,
    confidence: z.number().min(0).max(1).optional(),
  });

const reviewNoteSchemaFor = <E extends EvidenceSchema>(evidenceSchema: E) =>
  z.object({
    subject,
    severity,
    summary,
    evidence: evidenceSchema,
  });

const buildFinalAnalysisSchema = <E extends EvidenceSchema>(
  categories: CategoryIds,
  evidenceSchema: E,
) =>
  z.object({
    summary: finalSummarySchema,
    findings: z
      .array(findingSchemaFor(categories, evidenceSchema))
      .max(MAX_FINDINGS)
      .default([]),
    reviewNotes: z
      .array(reviewNoteSchemaFor(evidenceSchema))
      .max(MAX_REVIEW_NOTES)
      .default([]),
    dismissed: z
      .array(
        z.object({
          turn,
          category: z.enum(categories),
          subject,
          reason: summary,
        }),
      )
      .max(MAX_DISMISSED_PROBLEMS)
      .default([]),
  });

type FinalAnalysisSchema = ReturnType<
  typeof buildFinalAnalysisSchema<typeof writtenEvidence>
>;
type AnchoredFinalAnalysisSchema = ReturnType<
  typeof buildFinalAnalysisSchema<typeof anchoredEvidence>
>;

/** What the sidecar's final call answers with, its categories the built-in taxonomy and `categories`. */
export function finalAnalysisSchemaFor(
  categories: CategoryIds,
): FinalAnalysisSchema {
  return buildFinalAnalysisSchema(categories, writtenEvidence);
}

/** A final answer as read, with what an invoker's lookup added to its quotes. */
export type SubmittedFinalAnalysis = z.infer<AnchoredFinalAnalysisSchema>;

const noteProblemFor = (categories: CategoryIds) =>
  z.object({
    category: z.enum(categories),
    subject,
    summary,
    severity: verdict,
    places,
  });

const buildTurnNoteSchema = (categories: CategoryIds) =>
  z.object({
    text: z.string().min(1).max(MAX_NOTE_TEXT_CHARS),
    kind: phaseKind,
    tools: z.array(z.string().min(1)).max(MAX_NOTE_TOOLS).default([]),
    refs: z
      .array(z.string().min(1).max(MAX_NOTE_REF_CHARS))
      .max(MAX_NOTE_REFS)
      .default([]),
    found: textOrEmpty(MAX_NOTE_FOUND_CHARS),
    problems: z
      .array(noteProblemFor(categories))
      .max(MAX_NOTE_PROBLEMS)
      .default([]),
  });

type TurnNoteSchema = ReturnType<typeof buildTurnNoteSchema>;

/**
 * What the sidecar records after a turn; `fields` add what the turns'
 * reasoning was about and the items they worked toward. Each is one text,
 * not a list, since lists take the largest share of the strict grammar.
 */
export function turnNoteSchemaFor(
  categories: CategoryIds,
  fields?: SidecarNoteFields,
): z.ZodObject {
  return buildTurnNoteSchema(categories).extend({
    ...(fields?.thinkingTopics && {
      thinking: z.string().max(MAX_NOTE_THINKING_CHARS),
    }),
    ...(fields?.items && { items: z.string().max(MAX_NOTE_ITEMS_CHARS) }),
  });
}

export type SubmittedTurnNote = z.infer<TurnNoteSchema>;

const cutTo = (max: number) => (text: string) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;

const cappedText = (max: number) =>
  z.string().trim().min(1).transform(cutTo(max));

const fittingItems = <T>(item: z.ZodType<T>, max: number) =>
  z.array(z.unknown()).transform((items) =>
    items
      .flatMap((candidate) => {
        const checked = item.safeParse(candidate);
        return checked.success ? [checked.data] : [];
      })
      .slice(0, max),
  );

const lenientEvidenceItem = z.object({
  turn,
  quote: z.string().transform(cutTo(MAX_EVIDENCE_QUOTE_CHARS)).optional(),
});
const lenientEvidenceFor = (anchored: boolean) =>
  fittingItems<z.infer<typeof anchoredEvidence>[number]>(
    z.preprocess(
      readWrittenEvidence,
      anchored
        ? lenientEvidenceItem.extend({
            ref: entryRef.optional().catch(undefined),
            verified: z.boolean().optional().catch(undefined),
          })
        : lenientEvidenceItem,
    ),
    MAX_FINDING_EVIDENCE,
  );
const lenientSummary = cappedText(MAX_FINDING_SUMMARY_CHARS);
const lenientText = (max: number) =>
  cappedText(max).optional().catch(undefined);
const lenientSubject = lenientText(MAX_FINDING_SUBJECT_CHARS);
const lenientPlaces = z.string().catch('');

/**
 * {@link finalAnalysisSchemaFor} as far as an answer can be read: text past
 * its limit is cut, and a phase, finding or note that does not fit is dropped,
 * so one bad item does not cost the rest. The summary's abstract and outcome
 * are still required.
 */
const lenientFinalAnalysisSchemaFor = (
  categories: CategoryIds,
  anchored: boolean,
) => {
  const lenientEvidence = lenientEvidenceFor(anchored);
  return z.object({
    summary: z.object({
      abstract: cappedText(MAX_SUMMARY_ABSTRACT_CHARS),
      outcome: cappedText(MAX_SUMMARY_OUTCOME_CHARS),
      phases: fittingItems(
        z.object({
          kind: z.enum(['explore', 'act', 'verify', 'report']),
          fromTurn: turn,
          toTurn: turn,
          text: cappedText(MAX_SUMMARY_PHASE_CHARS),
        }),
        MAX_SUMMARY_PHASES,
      ).catch([]),
      results: fittingItems(
        z.object({
          item: cappedText(MAX_FINDING_SUBJECT_CHARS),
          result: cappedText(MAX_RESULT_CHARS),
          places: lenientPlaces,
          agreement: z.enum(RUN_RESULT_AGREEMENTS).catch('unchecked'),
          detail: lenientText(MAX_RESULT_DETAIL_CHARS),
        }),
        MAX_SUMMARY_RESULTS,
      ).catch([]),
    }),
    findings: fittingItems(
      z.object({
        category: z.enum(categories),
        subject: lenientSubject,
        summary: lenientSummary,
        evidence: lenientEvidence.catch([]),
        standing: standing.catch(undefined),
        resolvedTurn: resolvedTurn.catch(undefined),
        severity: verdict,
        places: lenientPlaces,
        confidence: z.number().min(0).max(1).optional().catch(undefined),
      }),
      MAX_FINDINGS,
    ).catch([]),
    reviewNotes: fittingItems(
      z.object({
        subject: lenientSubject,
        severity,
        summary: lenientSummary,
        evidence: lenientEvidence.catch([]),
      }),
      MAX_REVIEW_NOTES,
    ).catch([]),
    dismissed: fittingItems(
      z.object({
        turn,
        category: z.enum(categories),
        subject: lenientSubject,
        reason: lenientSummary,
      }),
      MAX_DISMISSED_PROBLEMS,
    ).catch([]),
  }) satisfies z.ZodType<SubmittedFinalAnalysis>;
};

/** {@link turnNoteSchemaFor} read the same way; only the text is required. */
const lenientTurnNoteSchemaFor = (categories: CategoryIds) =>
  z.object({
    text: cappedText(MAX_NOTE_TEXT_CHARS),
    kind: phaseKind.optional().catch(undefined),
    tools: fittingItems(z.string().trim().min(1), MAX_NOTE_TOOLS).catch([]),
    refs: fittingItems(cappedText(MAX_NOTE_REF_CHARS), MAX_NOTE_REFS).catch([]),
    found: cappedText(MAX_NOTE_FOUND_CHARS).optional().catch(undefined),
    problems: fittingItems(
      noteProblemFor(categories).extend({
        subject: lenientSubject,
        summary: lenientSummary,
        places: lenientPlaces,
      }),
      MAX_NOTE_PROBLEMS,
    ).catch([]),
    thinking: z.string().optional().catch(undefined),
    items: z.string().optional().catch(undefined),
  });

/** The first JSON object in a model's answer, fences and prose around it dropped. */
export function parseJsonAnswer(text: string): unknown {
  const trimmed = text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/, '');
  const start = trimmed.indexOf('{');
  const end = trimmed.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('no JSON object in answer');
  return JSON.parse(trimmed.slice(start, end + 1));
}

export type JsonAnswerParse<T> =
  { ok: true; value: T } | { ok: false; complaint: string; issues: string };

const MAX_ISSUES_CHARS = 600;

function describeIssues(issues: readonly z.core.$ZodIssue[]): string {
  const text = issues
    .map((issue) =>
      issue.path.length === 0
        ? issue.message
        : `${issue.path.map(String).join('.')}: ${issue.message}`,
    )
    .join('; ');
  return text.length > MAX_ISSUES_CHARS
    ? `${text.slice(0, MAX_ISSUES_CHARS)}…`
    : text;
}

/** Parses and checks an answer; a failure carries what to tell the model so it answers again. */
export function parseJsonAnswerAs<T>(
  text: string,
  schema: z.ZodType<T>,
  jsonOnly: string,
): JsonAnswerParse<T> {
  const read = readJsonAnswer(text, jsonOnly);
  return read.ok ? checkAnswerAs(read.value, schema, jsonOnly) : read;
}

function readJsonAnswer(
  text: string,
  jsonOnly: string,
): JsonAnswerParse<unknown> {
  try {
    return { ok: true, value: parseJsonAnswer(text) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      complaint: `Your previous answer could not be read as JSON (${reason}). ${jsonOnly}`,
      issues: `not JSON: ${reason}`,
    };
  }
}

function checkAnswerAs<T>(
  answer: unknown,
  schema: z.ZodType<T>,
  jsonOnly: string,
): JsonAnswerParse<T> {
  const checked = schema.safeParse(answer);
  if (checked.success) return { ok: true, value: checked.data };
  const issues = describeIssues(checked.error.issues);
  return {
    ok: false,
    complaint: `Your previous answer did not fit the required shape: ${issues}. ${jsonOnly}`,
    issues,
  };
}

/**
 * A sidecar answer: its tool call's input when it made the call asked for,
 * otherwise its text.
 */
export interface SidecarAnswer {
  text: string;
  input?: unknown;
}

/** What the answer said, for keeping when it could not be read: the tool input when it made the call. */
export function sidecarAnswerText(answer: SidecarAnswer): string {
  return answer.input === undefined
    ? answer.text
    : JSON.stringify(answer.input);
}

export type FinalAnalysisParse =
  | {
      ok: true;
      value: SubmittedFinalAnalysis;
      /** What was cut or dropped to read it; absent when it fit as asked. */
      issues?: string;
      /** What to tell the model to get back the items that were dropped for running into one another. */
      complaint?: string;
    }
  | { ok: false; complaint: string; issues: string };

/**
 * Reads the sidecar's final answer, leniently when it breaks the requested
 * shape; only one without an object or without its summary fails. A finding
 * is held to the built-in taxonomy and `categories`, and an item whose text
 * runs on into another's fields is dropped.
 */
export function parseFinalAnalysis(
  answer: SidecarAnswer,
  jsonOnly: string,
  categories: CategoryIds = RUN_FINDING_CATEGORY_IDS,
): FinalAnalysisParse {
  // Only a tool call's input went through an invoker's lookup: a `ref` or
  // `verified` in prose would be the model's own.
  const anchored = answer.input !== undefined;
  const schema: z.ZodType<SubmittedFinalAnalysis> = buildFinalAnalysisSchema(
    categories,
    anchored ? anchoredEvidence : evidence,
  );
  let submitted = answer.input;
  if (submitted === undefined) {
    const read = readJsonAnswer(answer.text, jsonOnly);
    if (!read.ok) return read;
    submitted = read.value;
  }
  const { value, merged } = dropMergedItems(submitted);
  const mergedIssue =
    merged.length > 0
      ? `${merged.join(', ')}: dropped, its text runs on into another item`
      : undefined;
  const complaint = mergedIssue && {
    complaint: `In your previous answer an item's text ran on into the fields of the next (${merged.join(', ')}). Submit the whole report again, every item an object of its own whose texts hold prose only. ${jsonOnly}`,
  };
  const strict = checkAnswerAs(value, schema, jsonOnly);
  if (strict.ok) {
    return {
      ...strict,
      ...(mergedIssue && { issues: mergedIssue }),
      ...complaint,
    };
  }
  const lenient = lenientFinalAnalysisSchemaFor(categories, anchored).safeParse(
    value,
  );
  if (!lenient.success) return strict;
  return {
    ok: true,
    value: lenient.data,
    issues: [mergedIssue, strict.issues].filter(Boolean).join('; '),
    ...complaint,
  };
}

export type SidecarNote = Pick<
  SidecarEntry,
  | 'text'
  | 'kind'
  | 'tools'
  | 'refs'
  | 'found'
  | 'problems'
  | 'unreadProblems'
  | 'thinking'
  | 'items'
>;

/**
 * Reads a turn note from the tool call, as far as it fits; an answer in prose,
 * or a call without usable text, keeps the prose as the note. A problem the
 * sidecar itself took back once it had written it out is left out, and one
 * whose text runs on into another's fields is only counted. `refKinds` are the
 * kinds its problems' refs may be of; without any, they keep none.
 * `fields` are what the note was asked for beyond its built-in fields; it
 * keeps no thinking split or items it was not asked for.
 */
export function parseTurnNote(
  answer: SidecarAnswer,
  categories: CategoryIds = RUN_FINDING_CATEGORY_IDS,
  refKinds?: readonly SidecarRefKind[],
  fields?: SidecarNoteFields,
): SidecarNote {
  const { value, merged } = dropMergedItems(answer.input);
  const read = lenientTurnNoteSchemaFor(categories).safeParse(value);
  if (!read.success) return { text: answer.text.trim() };
  const { text, kind, tools, refs: workedOn, found } = read.data;
  const thinking = readThinkingShares(
    read.data.thinking,
    fields?.thinkingTopics,
  );
  const items = fields?.items ? readNoteItems(read.data.items) : [];
  const problems = read.data.problems.flatMap(
    (problem): NonNullable<SidecarNote['problems']> => {
      if (problem.severity === 'none') return [];
      const problemRefs = findingRefs(problem.places, refKinds);
      return [
        {
          category: problem.category,
          ...(problem.subject && { subject: problem.subject }),
          severity:
            problem.severity === 'misstates_result' ? 'high' : problem.severity,
          summary: problem.summary,
          ...(problemRefs.length > 0 && { refs: problemRefs }),
        },
      ];
    },
  );
  return {
    text,
    ...(kind && { kind }),
    ...(tools.length > 0 && { tools }),
    ...(workedOn.length > 0 && { refs: workedOn }),
    ...(found && { found }),
    ...(problems.length > 0 && { problems }),
    ...(merged.length > 0 && { unreadProblems: merged.length }),
    ...(thinking.length > 0 && { thinking }),
    ...(items.length > 0 && { items }),
  };
}
