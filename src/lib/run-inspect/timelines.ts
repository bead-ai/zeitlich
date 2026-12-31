import {
  type ReadThreadSnapshotOptions,
  type ReadThreadSnapshotResult,
  readThreadSnapshot,
} from '../run-reader/read-agent-run.ts';
import type { ReadGate } from '../run-reader/read-gate.ts';
import type { RunTimelineCache } from '../run-timeline/cache.ts';
import { fnv1a32 } from '../run-timeline/fingerprint.ts';
import { builtinTranscriptReaders } from '../run-timeline/readers.ts';
import { decodeMessages } from '../run-timeline/threads.ts';
import {
  compileRunTimeline,
  type RunTimelineThread,
} from '../run-timeline/timeline.ts';
import {
  RAW_TRANSCRIPT_READER,
  type TranscriptReader,
} from '../run-timeline/transcript.ts';
import { readRunAnalysis } from '../sidecar/stored-refs.ts';
import { memberAssistantMessageIds } from './locator.ts';
import type {
  MemberTimeline,
  MemberTimelineReader,
  RunGroupMember,
} from './types.ts';

export interface MemberTimelineReaderDeps extends ReadThreadSnapshotOptions {
  /** Defaults to the bundled adapters' readers. */
  readers?: TranscriptReader[];
  /** For a thread that recorded no adapter. */
  fallbackReader?: string;
  cache?: RunTimelineCache;
  /** Shared by every reader in the process, so their reads count against one bound. */
  gate?: ReadGate<MemberTimeline>;
}

/** A fork's thread begins with a copy of its parent's; its own turns are the range its writers recorded. */
const memberTurns = (member: RunGroupMember) =>
  member.source ? memberAssistantMessageIds(member.writers) : undefined;

const toMemberThread = (
  member: RunGroupMember,
  read: ReadThreadSnapshotResult,
): RunTimelineThread => {
  const scope = memberTurns(member);
  return {
    threadKey: member.threadKey,
    threadId: member.threadId,
    source: read.source,
    ...(read.snapshot?.adapter && { adapter: read.snapshot.adapter }),
    messages: decodeMessages(read.snapshot?.messages ?? []),
    ...(scope && { assistantMessageIds: scope }),
  };
};

/** Ready for `compileRunTimeline`, a fork cut to its own turns. */
export async function readMemberThread(
  member: RunGroupMember,
  tiers: ReadThreadSnapshotOptions,
): Promise<RunTimelineThread> {
  return toMemberThread(member, await readThreadSnapshot(member, tiers));
}

/** Per thread and per scope: a fork's range can be recorded after its timeline was first read. */
export const memberTimelineCacheKey = (member: RunGroupMember): string => {
  const scope = memberTurns(member);
  return `thread/${member.threadKey}/${member.threadId}/${scope ? `${scope.first}..${scope.last}` : 'all'}`;
};

/** Of the raw lines: a rewind can replace a turn without changing the count. */
export const rawMessagesFingerprint = (raw: readonly string[]): string =>
  `${raw.length}:${fnv1a32(raw.join('\n'))}`;

/**
 * Reads a member's thread and compiles its uncapped timeline, thinking kept,
 * with the sidecar's record from the same snapshot. A forked subagent's
 * thread holds a copy of its parent's, so it is cut to the range its own
 * writers recorded. The snapshot is read on every call, since a live thread
 * grows, except that concurrent calls through a gate share one; the decode
 * and compile are skipped when the cached timeline was built from the same
 * stored messages.
 */
export function createMemberTimelineReader(
  deps: MemberTimelineReaderDeps,
): MemberTimelineReader {
  const readers = deps.readers ?? builtinTranscriptReaders();
  const tiers = {
    ...(deps.coldStore && { coldStore: deps.coldStore }),
    ...(deps.hot && { hot: deps.hot }),
    ...(deps.snapshotGate && { snapshotGate: deps.snapshotGate }),
  };
  const readOnce = async (member: RunGroupMember): Promise<MemberTimeline> => {
    const read = await readThreadSnapshot(member, tiers);
    const stored = read.snapshot?.state?.sidecar;
    const sidecar = stored?.analysis
      ? { ...stored, analysis: readRunAnalysis(stored.analysis) }
      : stored;
    const requestPrefixes = read.snapshot?.state?.requestPrefixes;
    const withSidecar = (timeline: MemberTimeline['timeline']) => ({
      member,
      timeline,
      ...(sidecar && { sidecar }),
      ...(requestPrefixes && { requestPrefixes }),
    });
    const raw = read.snapshot?.messages ?? [];
    const fingerprint = rawMessagesFingerprint(raw);
    const key = memberTimelineCacheKey(member);
    const cached = await deps.cache?.get(key);
    if (cached && cached.stats.fingerprint === fingerprint) {
      return withSidecar(cached);
    }
    const compiled = compileRunTimeline([toMemberThread(member, read)], {
      readers,
      ...(deps.fallbackReader !== undefined && {
        fallbackReader: deps.fallbackReader,
      }),
      keepThinking: true,
      // An old or unrecognised thread still reads, one raw entry per message.
      unmatchedReader: RAW_TRANSCRIPT_READER,
    });
    const full = {
      ...compiled,
      stats: { ...compiled.stats, fingerprint },
    };
    await deps.cache?.set(key, full);
    return withSidecar(full);
  };
  return {
    read: async (member) => {
      if (!deps.gate) return readOnce(member);
      const shared = await deps.gate.run(memberTimelineCacheKey(member), () =>
        readOnce(member),
      );
      return { ...shared, member };
    },
  };
}
