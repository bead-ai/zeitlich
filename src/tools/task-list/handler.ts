import type {
  AgentStateManager,
  JsonSerializable,
} from '../../lib/state/index.ts';
import type { ToolHandler } from '../../lib/tool-router/index.ts';
import type { WorkflowTask } from '../../lib/types.ts';
import type { TaskListArgs } from './tool.ts';

/**
 * Creates a TaskList handler that returns all tasks.
 *
 * @param stateManager - State manager containing tasks state
 * @returns A ToolHandler for TaskList tool calls
 */
export function createTaskListHandler<
  TCustom extends JsonSerializable<TCustom>,
>(
  stateManager: AgentStateManager<TCustom>,
): ToolHandler<TaskListArgs, WorkflowTask[]> {
  return () => {
    const taskList = stateManager.getTasks();

    return {
      toolResponse: JSON.stringify(taskList, null, 2),
      data: taskList,
    };
  };
}
