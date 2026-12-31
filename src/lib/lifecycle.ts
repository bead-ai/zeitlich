/**
 * How the execution joins a run group. `group: 'new'` opens one of its own
 * when the starter is not part of a group, e.g. a plain workflow that starts
 * an agent: without it the agent joins the starter's Temporal tree.
 */
export interface LineageInit {
  group: 'new';
}

/**
 * Thread initialization strategy.
 *
 * - `"new"` — start a fresh thread (optionally specify its ID).
 * - `"continue"` — append directly to an existing thread in-place.
 * - `"fork"` — copy all messages from an existing thread into a new one and
 *   continue there. When the adapter has `onForkPrepareThread` and/or
 *   `onForkTransform` hooks configured, they are applied once to the forked
 *   thread before the session starts. The optional `forkThreadId` names the
 *   new thread; without it the session mints one.
 *
 *   The optional `truncateAfterFork.fromMessageId` directs the session to
 *   call `truncateThread` on the freshly forked thread immediately after
 *   the fork, dropping that message and everything after, and to forget the
 *   file notices so the next turn tells the files again. Used by
 *   subagents that fork their parent's thread mid-tool-call to strip the
 *   orphan assistant `tool_use` block (the one whose `tool_result` will
 *   never arrive in the child's thread) so the first model call doesn't
 *   reject on an unmatched tool-use/tool-result pair.
 */
export type ThreadInit =
  | { mode: 'new'; threadId?: string }
  | { mode: 'continue'; threadId: string }
  | {
      mode: 'fork';
      threadId: string;
      forkThreadId?: string;
      truncateAfterFork?: { fromMessageId: string };
    };

/**
 * How a session's thread began, as resolved by `createSession` — the mode the
 * caller asked for, defaulted to `"new"` when it asked for nothing. Named
 * separately from {@link ThreadInit} because consumers that only report the
 * mode (session exit payloads, run bookkeeping) have no use for the ids and
 * fork options the init carries.
 */
export type ThreadMode = ThreadInit['mode'];

export interface OpenedThread {
  threadId: string;
  threadMode: ThreadMode;
  sourceThreadId?: string;
}

/**
 * How the host names and records the threads its sessions open. Without one
 * a session mints short ids and records nothing.
 */
export interface ThreadRegistry {
  newThreadId: () => string;
  /** Awaited once per session, before its first write to the thread. */
  onThreadOpen: (thread: OpenedThread) => Promise<void>;
}

import type { SandboxCreateOptions, SandboxSnapshot } from './sandbox/types.ts';

/**
 * Sandbox initialization strategy.
 *
 * - `"new"` — create a fresh sandbox. Optionally pass `ctx` to
 *   have the {@link SandboxManager}'s resolver produce creation options
 *   (e.g. initial files) from workflow arguments.
 * - `"continue"` — take ownership of an existing sandbox (paused or running).
 *   Paused sandboxes are automatically resumed. The shutdown policy applies
 *   on exit.
 * - `"fork"` — fork from an existing (or paused) sandbox; a new sandbox is
 *   created and owned by this session. `options` is an optional per-call
 *   override merged on top of the provider's static defaults.
 * - `"from-snapshot"` — restore a fresh sandbox from a previously captured
 *   {@link SandboxSnapshot}. The new sandbox is owned by this session.
 *   `options` is an optional per-call override merged on top of the
 *   provider's static defaults.
 * - `"inherit"` — use a sandbox owned by someone else (e.g. a parent agent).
 *   The session will **not** manage its lifecycle on exit.
 * - `"lazy"` — as `"new"`, but created by the first tool call that needs it
 *   (see `sandbox` on a tool) rather than with the session. It takes no
 *   base snapshot.
 */
export type SandboxInit =
  | { mode: 'new'; ctx?: unknown }
  | { mode: 'lazy'; ctx?: unknown }
  | { mode: 'continue'; sandboxId: string }
  | { mode: 'fork'; sandboxId: string; options?: SandboxCreateOptions }
  | {
      mode: 'from-snapshot';
      snapshot: SandboxSnapshot;
      options?: SandboxCreateOptions;
    }
  | {
      mode: 'inherit';
      sandboxId: string;
    };

/**
 * What to do with the sandbox when the session exits.
 *
 * - `"destroy"` — tear down the sandbox entirely.
 * - `"pause"` — pause the sandbox so it can be resumed later.
 * - `"keep"` — leave the sandbox running (no-op on exit).
 * - `"snapshot"` — capture a snapshot then destroy the sandbox. The snapshot
 *   is surfaced on the session result so the caller can reuse it to spawn
 *   future sandboxes.
 */
export type SandboxShutdown = 'destroy' | 'pause' | 'keep' | 'snapshot';

/**
 * Extended shutdown options available to subagent workflows.
 *
 * Includes all base {@link SandboxShutdown} values plus:
 * - `"pause-until-parent-close"` — pause the sandbox on exit, then wait for
 *   the parent workflow to signal when to destroy it.
 * - `"keep-until-parent-close"` — leave the sandbox running on exit, then
 *   wait for the parent workflow to signal when to destroy it.
 */
export type SubagentSandboxShutdown =
  SandboxShutdown | 'pause-until-parent-close' | 'keep-until-parent-close';

/**
 * Browser-session initialization strategy.
 *
 * Browser providers are minimal-cap (no fork/snapshot/pause), so the supported
 * modes are intentionally limited:
 *
 * - `"new"` — create a fresh browser session. Optionally pass `ctx` to have
 *   the provider's `onPreCreate` hook derive creation options.
 * - `"continue"` — take ownership of an existing, still-running session by id.
 *   The shutdown policy applies on exit.
 * - `"inherit"` — use a session owned by someone else (e.g. a parent agent).
 *   The session will **not** be torn down on exit.
 */
export type BrowserInit =
  | { mode: 'new'; ctx?: unknown }
  | { mode: 'continue'; browserSessionId: string }
  | { mode: 'inherit'; browserSessionId: string };

/**
 * What to do with the browser session when the owning session exits.
 *
 * - `"destroy"` — stop the browser session entirely (default).
 * - `"keep"` — leave the session running (no-op on exit).
 */
export type BrowserShutdown = 'destroy' | 'keep';

/**
 * Extended shutdown options available to subagent workflows, mirroring
 * {@link SubagentSandboxShutdown}.
 *
 * - `"keep-until-parent-close"` — leave the browser session running on
 *   exit; the parent's subagent handler destroys it later (see
 *   `SubagentBrowserConfig` in `src/lib/subagent/types.ts`).
 */
export type SubagentBrowserShutdown =
  BrowserShutdown | 'keep-until-parent-close';
