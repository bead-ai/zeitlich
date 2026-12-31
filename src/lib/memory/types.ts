/** An index file of an agent's memory, as loaded for one session. */
export interface MemoryFile {
  id: string;
  /** Where the agent's file tree shows the file. */
  path: string;
  /** Changes whenever the text does, so a thread is told only what changed. */
  version: string;
  text: string;
}

/** The index files a session shows its model, in the order shown. */
export interface MemorySet {
  files: MemoryFile[];
}

/** What a memory note tells a thread whose index files changed. */
export interface MemoryChanges {
  /** Files added since the thread was last told, or whose version changed. */
  changed: MemoryFile[];
  removed: Pick<MemoryFile, 'id' | 'path'>[];
}

export interface MemoryOps<TCtx = unknown> {
  loadMemory(ctx: TCtx): Promise<MemorySet>;
}

export type PrefixedMemoryOps<S extends string, TCtx = unknown> = {
  [
    K in keyof MemoryOps<TCtx> as `memory${Capitalize<S>}${Capitalize<K & string>}`
  ]: MemoryOps<TCtx>[K];
};

export interface MemoryConfig<TCtx = unknown> {
  /** From `proxyMemoryOps`. */
  ops: MemoryOps<TCtx>;
  /** Passed to every load. */
  ctx: TCtx;
  /** Text that shows the whole set. Defaults to `defaultMemoryBlock`. */
  formatBlock?: (set: MemorySet) => string;
  /** Text for what changed. Defaults to `defaultMemoryChanges`. */
  formatChanges?: (changes: MemoryChanges) => string;
}

/**
 * One time a thread was told its memory, as persisted with the thread. It
 * lists every file the thread knows as of `messageId`, so the last record is
 * what the thread says now.
 */
export interface MemoryNoticeRecord {
  messageId: string;
  files: Pick<MemoryFile, 'id' | 'path' | 'version'>[];
}
