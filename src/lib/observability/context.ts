import type { GroupRelation } from '../thread/lineage.ts';

/** Small, bounded dimensions shared by session events and model activities. */
export interface AgentObservabilityContext {
  /** Build ID captured when the session opens, never the closing worker's ID. */
  sessionRelease: string;
  /**
   * How this execution joined its run group. Absent until the session has
   * resolved its group.
   */
  relation?: GroupRelation;
  /** Set when the session redoes earlier output on feedback. */
  revision?: true;
  /**
   * What the agent does, as the host names it. Opaque to zeitlich; keep the
   * set small, since it becomes a metric tag. A call that analyses a run
   * rather than doing its work, such as the sidecar, reports `analysis`.
   */
  agentKind?: string;
}
