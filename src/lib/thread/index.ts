export type { ColdThreadStore, ThreadSnapshot } from './cold-store.ts';
export { getThreadMessageDedupKey, getThreadStateKey } from './keys.ts';
export { withLock, withThreadLock } from './lock.ts';
export { createThreadManager } from './manager.ts';
export type { ResolveThreadAdapterConfig } from './resolve-adapter.ts';
// Adapter pinning — which adapter's envelope a persisted thread holds
export { resolveThreadAdapter } from './resolve-adapter.ts';
export {
  type ThreadAnalysisWrite,
  withThreadRunAnalysis,
  writeHotThreadRunAnalysis,
} from './run-analysis.ts';
export {
  createS3ColdStore,
  type S3ColdStoreConfig,
  type S3LikeClient,
} from './s3-cold-store.ts';
export type {
  ApplySnapshotConfig,
  ClearHotTierConfig,
  EncodeSnapshotConfig,
} from './snapshot.ts';
// Low-level snapshot helpers (advanced — for custom cold stores or
// admin tooling that mirrors zeitlich's hot↔cold transitions).
export { applySnapshot, clearHotTier, encodeSnapshot } from './snapshot.ts';
export type {
  FlushOptions,
  TieredThreadManager,
  TieredThreadManagerConfig,
} from './tiered.ts';
// Tiered (Redis hot + pluggable cold) thread manager
export { createTieredThreadManager } from './tiered.ts';
export type {
  BaseThreadManager,
  ProviderThreadManager,
  ThreadManagerConfig,
  ThreadRedis,
} from './types.ts';
