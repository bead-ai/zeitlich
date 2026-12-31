/**
 * Type-level + runtime fixture covering the capability-generic
 * {@link SandboxProvider} / {@link SandboxOps} contracts.
 *
 * The unused functions in this file are intentional: their bodies are
 * meaningful at compile time only — `tsc --noEmit` (run via the
 * project's `npm run typecheck` and the husky pre-commit hook) is what
 * enforces the type-level contract here. The runtime `expect` calls
 * pin the parts of the contract TypeScript can't enforce on its own
 * (the runtime `supportedCapabilities` set), so the file can't be
 * silently dropped from the suite without notice.
 *
 * The negative assertions use `// @ts-expect-error` so a regression in
 * the type-level gating (e.g. accidentally re-widening a narrowed
 * adapter) flips them from "expected" to "unexpected" and breaks the
 * type check.
 */

import { InMemorySandboxProvider } from '../../testing/in-memory-sandbox.ts';
import { SandboxManager } from './manager.ts';
import type {
  Sandbox,
  SandboxCapabilities,
  SandboxCapability,
  SandboxCreateOptions,
  SandboxCreateResult,
  SandboxOps,
  SandboxProvider,
  SandboxSnapshot,
} from './types.ts';

import { describe, expect, it } from 'vitest';

// ---------------------------------------------------------------------------
// Synthetic minimal-capability (`TCaps = never`) provider/ops fixture —
// exercises the "narrow adapter" contract that a real never-cap adapter
// (base create/get/destroy lifecycle only, no pause/snapshot/fork/resume)
// would need to satisfy, without depending on one.
// ---------------------------------------------------------------------------

class MinCapSandboxProvider implements SandboxProvider<
  SandboxCreateOptions,
  Sandbox,
  never
> {
  readonly id = 'minCap';
  readonly capabilities: SandboxCapabilities = {
    filesystem: true,
    execution: true,
    persistence: false,
  };
  readonly supportedCapabilities: ReadonlySet<never> = new Set();

  async create(_options?: SandboxCreateOptions): Promise<SandboxCreateResult> {
    throw new Error('not used in type-level fixture');
  }
  async get(_id: string): Promise<Sandbox> {
    throw new Error('not used in type-level fixture');
  }
  async destroy(_id: string): Promise<void> {
    /* not used */
  }
}

declare const proxyMinCapSandboxOps: (
  scope?: string,
) => SandboxOps<SandboxCreateOptions, unknown, never>;

// ---------------------------------------------------------------------------
// Positive: wide-cap providers expose the gated lifecycle methods
// ---------------------------------------------------------------------------

function _wideProviderCallsCompile(p: InMemorySandboxProvider): void {
  void p.pause('id');
  void p.resume('id');
  void p.snapshot('id');
  void p.deleteSnapshot({} as SandboxSnapshot);
  void p.restore({} as SandboxSnapshot);
  void p.fork('id');
}

function _wideOpsCallsCompile(ops: SandboxOps): void {
  void ops.createSandbox();
  void ops.destroySandbox('id');
  void ops.pauseSandbox('id');
  void ops.resumeSandbox('id');
  void ops.snapshotSandbox('id');
  void ops.deleteSandboxSnapshot({} as SandboxSnapshot);
  void ops.restoreSandbox({} as SandboxSnapshot);
  void ops.forkSandbox('id');
}

// ---------------------------------------------------------------------------
// Negative: narrowed (`TCaps = never`) adapters drop the gated methods
// ---------------------------------------------------------------------------

function _minCapCallsRejected(p: MinCapSandboxProvider): void {
  void p.create();
  void p.get('id');
  void p.destroy('id');
  // @ts-expect-error minCap declares `TCaps = never`, so `pause` is gone
  void p.pause('id');
  // @ts-expect-error minCap declares `TCaps = never`, so `resume` is gone
  void p.resume('id');
  // @ts-expect-error minCap declares `TCaps = never`, so `snapshot` is gone
  void p.snapshot('id');
  // @ts-expect-error minCap declares `TCaps = never`, so `restore` is gone
  void p.restore({} as SandboxSnapshot);
  // @ts-expect-error minCap declares `TCaps = never`, so `fork` is gone
  void p.fork('id');
  // @ts-expect-error minCap declares `TCaps = never`, so `deleteSnapshot` is gone
  void p.deleteSnapshot({} as SandboxSnapshot);
}

function _narrowOpsRejected(
  minCapOps: SandboxOps<{ id?: string }, unknown, never>,
): void {
  void minCapOps.createSandbox();
  void minCapOps.destroySandbox('id');
  // @ts-expect-error narrowed ops drop the gated method entirely
  void minCapOps.pauseSandbox('id');
  // @ts-expect-error narrowed ops drop the gated method entirely
  void minCapOps.snapshotSandbox('id');
  // @ts-expect-error narrowed ops drop the gated method entirely
  void minCapOps.forkSandbox('id');
  // @ts-expect-error narrowed ops drop the gated method entirely
  void minCapOps.restoreSandbox({} as SandboxSnapshot);
}

// ---------------------------------------------------------------------------
// Synthetic partial-cap fixture (`TCaps = "pause" | "resume"`)
//
// Mirrors the shape of a microVM adapter (pause and
// resume only) so the contract for partial-cap providers is pinned here.
// ---------------------------------------------------------------------------

const PAUSABLE_CAPS = [
  'pause',
  'resume',
] as const satisfies readonly SandboxCapability[];
type PausableCaps = (typeof PAUSABLE_CAPS)[number];

class FakePausableProvider implements SandboxProvider<
  SandboxCreateOptions,
  Sandbox,
  PausableCaps
> {
  readonly id = 'fakePausable';
  readonly capabilities: SandboxCapabilities = {
    filesystem: false,
    execution: false,
    persistence: false,
  };
  readonly supportedCapabilities: ReadonlySet<PausableCaps> = new Set(
    PAUSABLE_CAPS,
  );

  async create(_options?: SandboxCreateOptions): Promise<SandboxCreateResult> {
    throw new Error('not used in type-level fixture');
  }
  async get(_id: string): Promise<Sandbox> {
    throw new Error('not used in type-level fixture');
  }
  async destroy(_id: string): Promise<void> {
    /* not used */
  }
  async pause(_id: string, _ttlSeconds?: number): Promise<void> {
    /* not used */
  }
  async resume(_id: string): Promise<void> {
    /* not used */
  }
}

function _partialCapPositiveCalls(p: FakePausableProvider): void {
  void p.pause('id');
  void p.pause('id', 60);
  void p.resume('id');
  void p.create();
  void p.destroy('id');
}

function _partialCapNegativeCalls(p: FakePausableProvider): void {
  // @ts-expect-error TCaps = "pause" | "resume" omits "snapshot"
  void p.snapshot('id');
  // @ts-expect-error TCaps = "pause" | "resume" omits "deleteSnapshot"
  void p.deleteSnapshot({} as SandboxSnapshot);
  // @ts-expect-error TCaps = "pause" | "resume" omits "restore"
  void p.restore({} as SandboxSnapshot);
  // @ts-expect-error TCaps = "pause" | "resume" omits "fork"
  void p.fork('id');
}

function _partialCapOpsGating(
  ops: SandboxOps<SandboxCreateOptions, unknown, PausableCaps>,
): void {
  void ops.pauseSandbox('id');
  void ops.resumeSandbox('id');
  // @ts-expect-error TCaps = "pause" | "resume" omits "snapshot"
  void ops.snapshotSandbox('id');
  // @ts-expect-error TCaps = "pause" | "resume" omits "fork"
  void ops.forkSandbox('id');
}

// ---------------------------------------------------------------------------
// Type-level guard: the runtime `supportedCapabilities` set element type
// must be a subset of `TCaps`.
//
// The constraint on `SandboxProvider` is
// `ReadonlySet<TCaps & SandboxCapability>`. This block proves that an
// adapter declared with `TCaps = never` cannot smuggle "pause" through
// the runtime set.
// ---------------------------------------------------------------------------

function _runtimeSetCannotExceedTCaps(): void {
  // @ts-expect-error a never-cap provider cannot ship a non-empty set
  const _badSet: ReadonlySet<never> = new Set<SandboxCapability>(['pause']);
  // The well-typed empty case still works:
  const _goodSet: ReadonlySet<never> = new Set();
  void _badSet;
  void _goodSet;
}

// ---------------------------------------------------------------------------
// Runtime introspection: supportedCapabilities matches the type-level set
// ---------------------------------------------------------------------------

describe('SandboxCapability fixture — type ↔ runtime alignment', () => {
  it('InMemorySandboxProvider exposes the full capability set at runtime', () => {
    const inMem = new InMemorySandboxProvider();
    expect([...inMem.supportedCapabilities].sort()).toEqual(
      ['fork', 'pause', 'restore', 'resume', 'snapshot'].sort(),
    );
    expect(inMem.supportedCapabilities.size).toBe(5);
  });

  it("MinCapSandboxProvider's runtime supportedCapabilities is empty", () => {
    const minCap = new MinCapSandboxProvider();
    expect(minCap.supportedCapabilities.size).toBe(0);
    expect([...minCap.supportedCapabilities]).toEqual([]);
  });

  it("partial-cap provider's runtime set matches its declared TCaps", () => {
    const partial = new FakePausableProvider();
    expect([...partial.supportedCapabilities].sort()).toEqual(
      ['pause', 'resume'].sort(),
    );
    expect(partial.supportedCapabilities.size).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// SandboxManager constructor-time runtime consistency check
//
// Belt-and-suspenders for the type-level subset constraint: TS prevents
// the runtime set from containing capabilities not in `TCaps`, but it
// can't catch a provider that declares a cap and forgets to ship the
// matching method (or vice versa). The manager trips a loud failure at
// construction time for both shapes; this fixture pins that contract.
// ---------------------------------------------------------------------------

class _DriftedProvider implements SandboxProvider<
  SandboxCreateOptions,
  Sandbox,
  never
> {
  readonly id = 'drifted';
  readonly capabilities: SandboxCapabilities = {
    filesystem: false,
    execution: false,
    persistence: false,
  };
  // Force a runtime set that exceeds `TCaps = never`. We cast through
  // `unknown` because the type-level constraint already forbids this
  // shape — exactly the scenario the runtime guard is meant to catch.
  readonly supportedCapabilities: ReadonlySet<never> = new Set<unknown>([
    'pause',
  ]) as unknown as ReadonlySet<never>;

  async create(): Promise<SandboxCreateResult> {
    throw new Error('not used');
  }
  async get(): Promise<Sandbox> {
    throw new Error('not used');
  }
  async destroy(): Promise<void> {
    throw new Error('not used');
  }
}

class _ImplWithoutDeclProvider {
  readonly id = 'impl-without-decl';
  readonly capabilities: SandboxCapabilities = {
    filesystem: false,
    execution: false,
    persistence: false,
  };
  // Empty runtime set, but ships a `pause` method below — drift in the
  // opposite direction.
  readonly supportedCapabilities: ReadonlySet<SandboxCapability> = new Set();

  async create(): Promise<SandboxCreateResult> {
    throw new Error('not used');
  }
  async get(): Promise<Sandbox> {
    throw new Error('not used');
  }
  async destroy(): Promise<void> {
    throw new Error('not used');
  }
  async pause(_id: string): Promise<void> {
    throw new Error('not used');
  }
}

// ---------------------------------------------------------------------------
// SubagentSandboxConfig.proxy × continuation × adapter matrix
//
// `SubagentRequiredCaps` encodes the caps the chosen continuation
// **strategy** needs anywhere in the codebase (parent shutdown handler
// AND child session lifecycle), pinning the contract on the proxy
// field — which is structurally identical to the child's adapter type
// — so any `(continuation, adapter)` combination that can't execute
// at runtime fails to typecheck here:
//
//   continuation: "continue"  → no gated cap required (any adapter)
//   continuation: "fork"      → "fork" cap required (child calls forkSandbox)
//   continuation: "snapshot"  → "snapshot" | "restore" required
//                               (child calls snapshotSandbox + restoreSandbox;
//                                parent calls deleteSandboxSnapshot)
//
// The matrix is structured by (source × continuation × adapter), with
// expected pass/fail labelled per cell so a future regression that
// re-widens (over-reject) or re-narrows (under-reject) one cell trips
// the type check immediately.
// ---------------------------------------------------------------------------

import { proxyInMemorySandboxOps } from '../../testing/in-memory-sandbox-proxy.ts';
import type { SubagentSandboxConfig } from '../subagent/types.ts';

// Helper that pins the matrix cell type to `SubagentSandboxConfig` so
// `@ts-expect-error` directives consistently land on the call line. The
// helper is never invoked at runtime — the matrix is a pure
// type-level fixture wrapped in `_subagentMatrix()` below.
const subagentCfg = <T extends SubagentSandboxConfig>(c: T): T => c;

function _subagentMatrix(): void {
  // ===============================================================
  // own × continue
  // ===============================================================
  //
  // `mustSurvive=true` for `continuation: "continue"`. When the
  // user's shutdown isn't a survival value (`pause` / `keep` /
  // `pause-until-parent-close` / `keep-until-parent-close`), the
  // handler auto-injects `"pause"` (subsequent calls) or
  // `"pause-until-parent-close"` (creator first call). Each cell
  // below reflects the resulting required cap union.

  // shutdown omitted → auto-injected pause/pause-until-parent-close.
  // @ts-expect-error pauseSandbox/resumeSandbox missing — auto-injection on continue requires "pause" (and "resume" via pause-until-parent-close)
  subagentCfg({
    source: 'own',
    continuation: 'continue',
    proxy: proxyMinCapSandboxOps,
  });
  subagentCfg({
    source: 'own',
    continuation: 'continue',
    proxy: proxyInMemorySandboxOps,
  });

  // shutdown: "keep" → alreadySurvives, no auto-inject. All compile.
  subagentCfg({
    source: 'own',
    continuation: 'continue',
    shutdown: 'keep',
    proxy: proxyMinCapSandboxOps,
  });
  subagentCfg({
    source: 'own',
    continuation: 'continue',
    shutdown: 'keep',
    proxy: proxyInMemorySandboxOps,
  });

  // shutdown: "pause" → propagates → "pause" cap.
  subagentCfg({
    source: 'own',
    continuation: 'continue',
    shutdown: 'pause',
    // @ts-expect-error pauseSandbox missing — shutdown: "pause" requires "pause"
    proxy: proxyMinCapSandboxOps,
  });
  subagentCfg({
    source: 'own',
    continuation: 'continue',
    shutdown: 'pause',
    proxy: proxyInMemorySandboxOps,
  });

  // shutdown: "destroy" → NOT alreadySurvives, auto-injection applies.
  subagentCfg({
    source: 'own',
    continuation: 'continue',
    shutdown: 'destroy',
    // @ts-expect-error pauseSandbox missing — shutdown: "destroy" on continue still triggers pause auto-injection
    proxy: proxyMinCapSandboxOps,
  });

  // ===============================================================
  // own × fork × per-call (default init)
  // ===============================================================

  // not mustSurvive, no auto-inject, needs "fork" only.
  subagentCfg({
    source: 'own',
    continuation: 'fork',
    init: 'per-call',
    // @ts-expect-error forkSandbox missing — continuation: "fork" requires "fork"
    proxy: proxyMinCapSandboxOps,
  });
  subagentCfg({
    source: 'own',
    continuation: 'fork',
    init: 'per-call',
    proxy: proxyInMemorySandboxOps,
  });

  // ===============================================================
  // own × fork × once (mustSurvive → auto-inject pause)
  // ===============================================================

  subagentCfg({
    source: 'own',
    continuation: 'fork',
    init: 'once',
    // @ts-expect-error forkSandbox AND pauseSandbox missing — fork+once auto-injects pause and needs "fork"
    proxy: proxyMinCapSandboxOps,
  });
  subagentCfg({
    source: 'own',
    continuation: 'fork',
    init: 'once',
    proxy: proxyInMemorySandboxOps,
  });

  // ===============================================================
  // own × snapshot (overrides shutdown to "snapshot")
  // ===============================================================

  subagentCfg({
    source: 'own',
    continuation: 'snapshot',
    proxy: proxyInMemorySandboxOps,
  });
  subagentCfg({
    source: 'own',
    continuation: 'snapshot',
    // @ts-expect-error snapshotSandbox / restoreSandbox / deleteSandboxSnapshot missing
    proxy: proxyMinCapSandboxOps,
  });

  // ===============================================================
  // inherit × continue (mode = "inherit" → sandboxOwned=false)
  // ===============================================================
  //
  // No exit-shutdown caps fire regardless of the shutdown value.

  subagentCfg({
    source: 'inherit',
    continuation: 'continue',
    proxy: proxyMinCapSandboxOps,
  });
  subagentCfg({
    source: 'inherit',
    continuation: 'continue',
    shutdown: 'pause',
    proxy: proxyMinCapSandboxOps,
  });
  subagentCfg({
    source: 'inherit',
    continuation: 'continue',
    proxy: proxyInMemorySandboxOps,
  });

  // ===============================================================
  // inherit × fork (child runs mode: "fork" against parent's sandbox)
  // ===============================================================

  subagentCfg({
    source: 'inherit',
    continuation: 'fork',
    proxy: proxyInMemorySandboxOps,
  });
  subagentCfg({
    source: 'inherit',
    continuation: 'fork',
    // @ts-expect-error forkSandbox missing — inherit+fork still requires "fork"
    proxy: proxyMinCapSandboxOps,
  });

  // inherit + snapshot is structurally invalid (continuation domain).
  subagentCfg({
    source: 'inherit',
    // @ts-expect-error inherit + snapshot is invalid by design
    continuation: 'snapshot',
    proxy: proxyInMemorySandboxOps,
  });
}
void _subagentMatrix;

// --- Synthetic adapter coverage of the "snapshot strategy needs both
// `snapshot` and `restore`" half of the (B) invariant: a proxy that ships
// only `snapshot` (no `restore`) must still be rejected for snapshot
// continuations, otherwise the child session's restoreSandbox call would
// throw at runtime. The synthetic proxies use `declare const` so they
// only exist at compile time; the wrapping `_syntheticAdapterMatrix`
// function is never called, keeping these checks pure type-level.

declare const proxySnapshotOnly: (
  scope: string,
) => SandboxOps<SandboxCreateOptions, unknown, 'snapshot'>;
declare const proxyForkOnly: (
  scope: string,
) => SandboxOps<SandboxCreateOptions, unknown, 'fork'>;

function _syntheticAdapterMatrix(): void {
  const _ownSnapshotSnapshotOnly: SubagentSandboxConfig = {
    source: 'own',
    continuation: 'snapshot',
    // @ts-expect-error snapshot continuation needs `restore` too — proxy is missing restoreSandbox
    proxy: proxySnapshotOnly,
  };

  // Symmetric positive: a fork-only proxy is enough for fork continuation
  // (no snapshot/restore needed). Pins (B) — the strategy's required cap
  // set is the *minimum* the adapter must expose.
  const _ownForkForkOnly: SubagentSandboxConfig = {
    source: 'own',
    continuation: 'fork',
    proxy: proxyForkOnly,
  };

  void [_ownSnapshotSnapshotOnly, _ownForkForkOnly];
}
void _syntheticAdapterMatrix;

// ---------------------------------------------------------------------------
// SessionConfig.sandboxOps × (sandbox.mode × sandboxShutdown × adapter) matrix
//
// Mirror of the subagent matrix for `createSession`. The session's
// `sandboxOps` field is gated on the literal types of the surrounding
// `sandbox` and `sandboxShutdown` fields via `SessionRequiredCaps`:
//
//   sandbox.mode === "fork"            → "fork" cap
//   sandbox.mode === "from-snapshot"   → "restore" cap
//   sandbox.mode === "continue" +
//     sandboxShutdown ===
//     "pause-until-parent-close"       → "resume" cap
//   sandboxShutdown === "snapshot"     → "snapshot" cap
//   sandboxShutdown === "pause" |
//     "pause-until-parent-close"       → "pause" cap
//
// The default wide `TInit` / `TShutdown` resolve to the full union, so
// existing call sites that don't pin the literals still require the
// full cap set (current behaviour). The matrix here pins both
// directions: when literals are passed explicitly, narrow adapters
// satisfy safe combinations and are rejected on unsafe ones.
// ---------------------------------------------------------------------------

import type {
  SessionConfig,
  SessionRequiredCaps,
  ThreadOps,
} from '../session/types.ts';
import type { ToolMap } from '../tool-router/types.ts';

import type { ActivityInterfaceFor } from '@temporalio/workflow';

declare const fakeThreadOps: ActivityInterfaceFor<ThreadOps<string>>;
declare const fakeTools: ToolMap;

function _sessionMatrix(): void {
  // Common config slot — all the non-sandbox required fields.
  type Base = Omit<
    SessionConfig<ToolMap, unknown, string>,
    'sandboxOps' | 'sandbox' | 'sandboxShutdown'
  >;
  const base: Base = {
    agentName: 'a',
    runAgent: async () => ({ message: null, rawToolCalls: [] }),
    threadOps: fakeThreadOps,
    tools: fakeTools,
    buildContextMessage: () => '',
  };

  // --- mode: "new" + shutdown: "destroy" requires no caps. MinCap OK. -----
  const _newDestroyMinCap: SessionConfig<
    ToolMap,
    unknown,
    string,
    { mode: 'new' },
    'destroy'
  > = {
    ...base,
    sandbox: { mode: 'new' },
    sandboxShutdown: 'destroy',
    sandboxOps: proxyMinCapSandboxOps('scope'),
  };

  // --- mode: "fork" requires "fork" cap → minCap rejected. ----------------
  const _forkMinCap: SessionConfig<
    ToolMap,
    unknown,
    string,
    { mode: 'fork'; sandboxId: string },
    'destroy'
  > = {
    ...base,
    sandbox: { mode: 'fork', sandboxId: 'x' },
    sandboxShutdown: 'destroy',
    // @ts-expect-error mode: "fork" requires "fork" cap; minCap's proxy doesn't expose forkSandbox
    sandboxOps: proxyMinCapSandboxOps('scope'),
  };
  // A wide-cap adapter satisfies "fork".
  const _forkWideCap: SessionConfig<
    ToolMap,
    unknown,
    string,
    { mode: 'fork'; sandboxId: string },
    'destroy'
  > = {
    ...base,
    sandbox: { mode: 'fork', sandboxId: 'x' },
    sandboxShutdown: 'destroy',
    sandboxOps: proxyInMemorySandboxOps('scope'),
  };

  // --- mode: "from-snapshot" requires "restore". MinCap rejected. ---------
  const _fromSnapshotMinCap: SessionConfig<
    ToolMap,
    unknown,
    string,
    { mode: 'from-snapshot'; snapshot: SandboxSnapshot },
    'destroy'
  > = {
    ...base,
    sandbox: {
      mode: 'from-snapshot',
      snapshot: {} as SandboxSnapshot,
    },
    sandboxShutdown: 'destroy',
    // @ts-expect-error mode: "from-snapshot" requires "restore"; minCap doesn't have restoreSandbox
    sandboxOps: proxyMinCapSandboxOps('scope'),
  };

  // --- shutdown: "snapshot" requires "snapshot" cap. MinCap rejected. -----
  const _snapshotShutdownMinCap: SessionConfig<
    ToolMap,
    unknown,
    string,
    { mode: 'new' },
    'snapshot'
  > = {
    ...base,
    sandbox: { mode: 'new' },
    sandboxShutdown: 'snapshot',
    // @ts-expect-error shutdown: "snapshot" requires "snapshot" cap; minCap doesn't have snapshotSandbox
    sandboxOps: proxyMinCapSandboxOps('scope'),
  };

  // --- shutdown: "pause" requires "pause" cap. MinCap rejected. -----------
  const _pauseShutdownMinCap: SessionConfig<
    ToolMap,
    unknown,
    string,
    { mode: 'new' },
    'pause'
  > = {
    ...base,
    sandbox: { mode: 'new' },
    sandboxShutdown: 'pause',
    // @ts-expect-error shutdown: "pause" requires "pause" cap; minCap doesn't have pauseSandbox
    sandboxOps: proxyMinCapSandboxOps('scope'),
  };

  // --- mode: "continue" + shutdown: "pause-until-parent-close" requires
  // "resume" + "pause" caps. MinCap rejected. ------------------------------
  const _continueResumeMinCap: SessionConfig<
    ToolMap,
    unknown,
    string,
    { mode: 'continue'; sandboxId: string },
    'pause-until-parent-close'
  > = {
    ...base,
    sandbox: { mode: 'continue', sandboxId: 'x' },
    sandboxShutdown: 'pause-until-parent-close',
    // @ts-expect-error continue + pause-until-parent-close requires "resume" + "pause"
    sandboxOps: proxyMinCapSandboxOps('scope'),
  };

  // --- mode: "continue" + shutdown: "destroy" needs no gated cap.
  // MinCap accepted. -------------------------------------------------------
  const _continueDestroyMinCap: SessionConfig<
    ToolMap,
    unknown,
    string,
    { mode: 'continue'; sandboxId: string },
    'destroy'
  > = {
    ...base,
    sandbox: { mode: 'continue', sandboxId: 'x' },
    sandboxShutdown: 'destroy',
    sandboxOps: proxyMinCapSandboxOps('scope'),
  };

  // --- Annotated alias `SessionConfig<ToolMap>` (no literal pin on
  // `TInit` / `TShutdown`) is intentionally a broad shape: callers
  // may fill `sandbox` / `sandboxShutdown` with any variant later, so
  // `SessionRequiredCaps` resolves to the wide cap union and a narrow
  // adapter cannot satisfy it. To get narrow caps from an annotated
  // alias, pin the generics (see `_aliasPinnedMinCap` below). The
  // runtime-default-narrow path is reached at the `createSession()`
  // call site (where `TInit` infers from the literal argument).
  const _defaultWideCap: SessionConfig<ToolMap, unknown, string> = {
    ...base,
    sandboxOps: proxyInMemorySandboxOps('scope'),
  };
  const _defaultMinCap: SessionConfig<ToolMap, unknown, string> = {
    ...base,
    // @ts-expect-error broad alias requires wide caps; minCap is narrow. Pin generics to get narrow caps.
    sandboxOps: proxyMinCapSandboxOps('scope'),
  };
  // --- Annotated alias with pinned generics is the documented path
  // for narrow caps when type-annotating a reusable config. With
  // `{ mode: "new" }` + `"destroy"` pinned, no gated cap is required
  // and MinCap is accepted. ------------------------------------------------
  const _aliasPinnedMinCap: SessionConfig<
    ToolMap,
    unknown,
    string,
    { mode: 'new' },
    'destroy'
  > = {
    ...base,
    sandbox: { mode: 'new' },
    sandboxShutdown: 'destroy',
    sandboxOps: proxyMinCapSandboxOps('scope'),
  };

  // --- Annotated alias with `sandbox: { mode: "new" }` literal must
  // compile when `TInit` defaults to the wide union. Regression test
  // for the Codex P1 finding: the unpinned alias must accept any
  // valid `SandboxInit` variant for `sandbox` without forcing the
  // caller to spell out the 4th and 5th generic arguments. ----------------
  const _aliasWithLiteralSandbox: SessionConfig<ToolMap, unknown, string> = {
    ...base,
    sandbox: { mode: 'new' },
  };

  // --- Specifying `sandbox: { mode: "fork" }` only (no shutdown) tightens
  // to "fork" and rejects narrow adapters precisely. ----------------------
  const _forkOnlyMinCap: SessionConfig<
    ToolMap,
    unknown,
    string,
    { mode: 'fork'; sandboxId: string }
  > = {
    ...base,
    sandbox: { mode: 'fork', sandboxId: 'x' },
    // @ts-expect-error mode: "fork" requires "fork" cap; minCap is missing forkSandbox
    sandboxOps: proxyMinCapSandboxOps('scope'),
  };

  // --- Specifying only `sandboxShutdown: "pause"` (no sandbox) tightens
  // to "pause" and rejects narrow adapters. -------------------------------
  const _pauseOnlyMinCap: SessionConfig<
    ToolMap,
    unknown,
    string,
    undefined,
    'pause'
  > = {
    ...base,
    sandboxShutdown: 'pause',
    // @ts-expect-error shutdown: "pause" requires "pause" cap; minCap is missing pauseSandbox
    sandboxOps: proxyMinCapSandboxOps('scope'),
  };

  void [
    _newDestroyMinCap,
    _forkMinCap,
    _forkWideCap,
    _fromSnapshotMinCap,
    _snapshotShutdownMinCap,
    _pauseShutdownMinCap,
    _continueResumeMinCap,
    _continueDestroyMinCap,
    _defaultMinCap,
    _defaultWideCap,
    _forkOnlyMinCap,
    _pauseOnlyMinCap,
  ];
}

// A session whose sandbox may start lazily can end without one, so its result
// makes a caller check `sandboxId`; one that names no lazy mode keeps it set.
declare const createSessionOf: typeof import('../session/session.ts').createSession;
declare const lazyConfig: SessionConfig<
  ToolMap,
  unknown,
  string,
  { mode: 'lazy' } | { mode: 'continue'; sandboxId: string },
  'keep'
> & { sandboxOps: SandboxOps };
declare const newConfig: SessionConfig<
  ToolMap,
  unknown,
  string,
  { mode: 'new' },
  'destroy'
> & { sandboxOps: SandboxOps };

async function _lazySessionResult(): Promise<void> {
  type RunOf<S extends { runSession: (...args: never[]) => unknown }> = Awaited<
    ReturnType<S['runSession']>
  >;
  const _lazy = await createSessionOf(lazyConfig);
  const _fresh = await createSessionOf(newConfig);
  const lazyRun = null as unknown as RunOf<typeof _lazy>;
  const freshRun = null as unknown as RunOf<typeof _fresh>;
  // @ts-expect-error a lazy session may end without a sandbox
  const _lazyId: string = lazyRun.sandboxId;
  const _freshId: string = freshRun.sandboxId;
}
void _sessionMatrix;

// Sanity check that `SessionRequiredCaps` resolves to the expected
// literal cap unions for each (init, shutdown) combination — locks the
// type-level mapping independently of the call-site matrix above.

type _Eq<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

const _capsCheck: {
  newDestroy: _Eq<SessionRequiredCaps<{ mode: 'new' }, 'destroy'>, never>;
  fork: _Eq<
    SessionRequiredCaps<{ mode: 'fork'; sandboxId: string }, 'destroy'>,
    'fork'
  >;
  fromSnapshot: _Eq<
    SessionRequiredCaps<
      { mode: 'from-snapshot'; snapshot: SandboxSnapshot },
      'destroy'
    >,
    'restore'
  >;
  snapshotShutdown: _Eq<
    SessionRequiredCaps<{ mode: 'new' }, 'snapshot'>,
    'snapshot'
  >;
  pauseShutdown: _Eq<SessionRequiredCaps<{ mode: 'new' }, 'pause'>, 'pause'>;
  continueResume: _Eq<
    SessionRequiredCaps<
      { mode: 'continue'; sandboxId: string },
      'pause-until-parent-close'
    >,
    'resume' | 'pause'
  >;
  // No literals pinned → defaults to the runtime's `{mode:"new"} +
  // "destroy"`, which invokes no gated methods.
  defaultOmittedSafe: _Eq<SessionRequiredCaps, never>;
} = {
  newDestroy: true,
  fork: true,
  fromSnapshot: true,
  snapshotShutdown: true,
  pauseShutdown: true,
  continueResume: true,
  defaultOmittedSafe: true,
};
void _capsCheck;

describe('SandboxManager runtime cap consistency check', () => {
  it('rejects a provider that lists a capability it does not implement', () => {
    expect(() => new SandboxManager(new _DriftedProvider())).toThrow(
      /lists "pause" in supportedCapabilities but does not implement pause/,
    );
  });

  it('rejects a provider that implements a method without listing the cap', () => {
    expect(
      () =>
        new SandboxManager(
          new _ImplWithoutDeclProvider() as unknown as ConstructorParameters<
            typeof SandboxManager
          >[0],
        ),
    ).toThrow(
      /implements pause\(\) but does not list "pause" in supportedCapabilities/,
    );
  });
});
