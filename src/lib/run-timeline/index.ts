/** Workflow-safe surface of the timeline a run's stored messages compile to; the readers and caches are activity-side. */

export {
  capEntry,
  capText,
  type EntryCaps,
  type EntryText,
  type EntryTextField,
  entriesChars,
  entryTextFields,
  entryTexts,
  mapEntryTexts,
} from './entry-text.ts';
export {
  fnv1a32,
  stableStringify,
  toolCallFingerprint,
} from './fingerprint.ts';
export {
  collapseWhitespace,
  type FormatTimelineOptions,
  formatEntries,
  formatEntry,
  formatExpandResult,
  formatReadResult,
  formatRunCounts,
  formatRunHeader,
  formatTimelineForModel,
  UNTRUSTED_MARKERS,
  wrapUntrusted,
} from './format.ts';
export {
  DEFAULT_RETRIEVAL_MAX_CHARS,
  type ExpandEntriesArgs,
  type ExpandEntriesResult,
  expandEntries,
  expandEntriesArgsSchema,
  type ReadRunArgs,
  type ReadRunResult,
  readRunArgsSchema,
  readTimeline,
  type SearchRunArgs,
  type SearchRunHit,
  type SearchRunResult,
  searchRunArgsSchema,
  searchTimeline,
} from './retrieval.ts';
export {
  type CompileRunTimelineOptions,
  compileRunTimeline,
  emptyRunTimelineCounts,
  type RunTimelineThread,
} from './timeline.ts';
export {
  detectToolError,
  GENERIC_TOOL_ERROR_TEXT,
  INVALID_TOOL_CALL_ERROR_PREFIX,
  RAW_TRANSCRIPT_READER,
  selectReader,
  TRUNCATED_TOOL_CALL_ERROR_MARKER,
  type TranscriptReader,
  type TranscriptStep,
  UNKNOWN_TOOL_ERROR_PREFIX,
  unreadableStep,
} from './transcript.ts';
export {
  MAX_REPEAT_GROUPS,
  type RunTimeline,
  type RunTimelineCounts,
  type RunTimelineEntry,
  type RunTimelineEntryKind,
  type RunTimelineErrorHint,
  type RunTimelineRepeatedCall,
  type RunTimelineStats,
  type RunTimelineThreadStats,
} from './types.ts';
