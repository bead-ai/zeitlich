import type {
  AgentStateManager,
  JsonSerializable,
} from '../../lib/state/index.ts';
import { getShortId } from '../../lib/thread/id.ts';
import type { ToolHandler } from '../../lib/tool-router/index.ts';
import type { WorkflowTask } from '../../lib/types.ts';
import type { TaskCreateArgs } from './tool.ts';

/**
 * Creates a TaskCreate handler that adds tasks to the workflow state.
 *
 * @param stateManager - State manager containing tasks state
 * @returns A ToolHandler for TaskCreate tool calls
 */
export function createTaskCreateHandler<
  TCustom extends JsonSerializable<TCustom>,
>(
  stateManager: AgentStateManager<TCustom, unknown>,
): ToolHandler<TaskCreateArgs, WorkflowTask> {
  return (args) => {
    const task: WorkflowTask = {
      id: getShortId(),
      subject: args.subject,
      description: args.description,
      activeForm: args.activeForm,
      status: 'pending',
      metadata: args.metadata ?? {},
      blockedBy: [],
      blocks: [],
    };

    stateManager.setTask(task);

    return {
      toolResponse: `Task ${task.id} created`,
      data: task,
    };
  };
}
