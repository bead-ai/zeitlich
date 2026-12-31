/** @module Explicit projection of failures into consumer-eligible data. */

import { isObj, readString } from '../obj.ts';
import { readNonEmptyString, truncateString } from '../string.ts';
import type { Failure, FieldIssue, PublicDetailValue } from './failure.ts';

import { z } from 'zod';

export const PUBLIC_FAILURE_LIMITS = {
  messageLength: 512,
  fieldLength: 128,
  detailKeys: 16,
  detailKeyLength: 64,
  detailValueLength: 256,
  issues: 50,
  issuePathLength: 128,
  issueMessageLength: 256,
} as const;

const FORBIDDEN_PUBLIC_KEY_FRAGMENTS = [
  'password',
  'secret',
  'token',
  'authorization',
  'cookie',
  'credential',
  'stack',
  'apikey',
  'api_key',
];

export function isForbiddenPublicDetailKey(key: string): boolean {
  const lower = key.toLowerCase();
  return FORBIDDEN_PUBLIC_KEY_FRAGMENTS.some((fragment) =>
    lower.includes(fragment),
  );
}

const PublicDetailValueSchema: z.ZodType<PublicDetailValue> = z.union([
  z.string().max(PUBLIC_FAILURE_LIMITS.detailValueLength),
  z.number().finite(),
  z.boolean(),
]);

const publicDetailKeySchema = z
  .string()
  .min(1)
  .max(PUBLIC_FAILURE_LIMITS.detailKeyLength)
  .refine((key) => !isForbiddenPublicDetailKey(key));

const PublicDetailsSchema = z
  .record(publicDetailKeySchema, PublicDetailValueSchema)
  .refine(
    (details) =>
      Object.keys(details).length <= PUBLIC_FAILURE_LIMITS.detailKeys,
  );

const FieldIssueSchema: z.ZodType<FieldIssue> = z.strictObject({
  path: z.string().max(PUBLIC_FAILURE_LIMITS.issuePathLength),
  message: z.string().max(PUBLIC_FAILURE_LIMITS.issueMessageLength),
});

export const PublicFailureDataSchema = z
  .strictObject({
    message: z
      .string()
      .min(1)
      .max(PUBLIC_FAILURE_LIMITS.messageLength)
      .optional(),
    field: z.string().min(1).max(PUBLIC_FAILURE_LIMITS.fieldLength).optional(),
    details: PublicDetailsSchema.optional(),
    issues: z
      .array(FieldIssueSchema)
      .max(PUBLIC_FAILURE_LIMITS.issues)
      .optional(),
  })
  .refine((publicData) => Object.keys(publicData).length > 0);

export type PublicFailureData = z.output<typeof PublicFailureDataSchema>;

function publicDetailsOf(
  failure: Failure,
): Record<string, PublicDetailValue> | undefined {
  if (failure.publicDetails === undefined) return undefined;
  const details: Record<string, PublicDetailValue> = {};
  let count = 0;
  for (const [key, value] of Object.entries(failure.publicDetails)) {
    if (count >= PUBLIC_FAILURE_LIMITS.detailKeys) break;
    if (
      key.length === 0 ||
      key.length > PUBLIC_FAILURE_LIMITS.detailKeyLength ||
      isForbiddenPublicDetailKey(key)
    ) {
      continue;
    }
    // no recursion of public details, ignore nullish values
    if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean'
    ) {
      continue;
    }
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    details[key] =
      typeof value === 'string'
        ? truncateString(value, PUBLIC_FAILURE_LIMITS.detailValueLength)
        : value;
    count++;
  }
  return count > 0 ? details : undefined;
}

function issuesOf(failure: Failure): FieldIssue[] | undefined {
  if (failure.kind !== 'business' || !Array.isArray(failure.issues)) {
    return undefined;
  }
  const issues: FieldIssue[] = [];
  const inspected = Math.min(
    failure.issues.length,
    PUBLIC_FAILURE_LIMITS.issues,
  );
  for (let index = 0; index < inspected; index++) {
    const issue: unknown = failure.issues[index];
    if (!isObj(issue)) continue;
    const path = readString(issue, 'path');
    const message = readString(issue, 'message');
    if (path === undefined || message === undefined) continue;
    issues.push({
      path: truncateString(path, PUBLIC_FAILURE_LIMITS.issuePathLength),
      message: truncateString(
        message,
        PUBLIC_FAILURE_LIMITS.issueMessageLength,
      ),
    });
  }
  return issues.length > 0 ? issues : undefined;
}

/**
 * Returns only data explicitly eligible for a consumer response. Internal
 * diagnostics, tags, retry metadata and arbitrary variant fields never enter.
 */
export function toPublicFailure(
  failure: Failure,
): PublicFailureData | undefined {
  const message =
    failure.kind === 'business'
      ? readNonEmptyString(
          failure.userMessage,
          PUBLIC_FAILURE_LIMITS.messageLength,
        )
      : undefined;
  const field =
    failure.kind === 'business'
      ? readNonEmptyString(failure.field, PUBLIC_FAILURE_LIMITS.fieldLength)
      : undefined;
  const details = publicDetailsOf(failure);
  const issues = issuesOf(failure);
  if (
    message === undefined &&
    field === undefined &&
    details === undefined &&
    issues === undefined
  ) {
    return undefined;
  }
  return PublicFailureDataSchema.parse({
    ...(message !== undefined && { message }),
    ...(field !== undefined && { field }),
    ...(details !== undefined && { details }),
    ...(issues !== undefined && { issues }),
  });
}
