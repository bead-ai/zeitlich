/** Real workflow/session/router code; only model, thread and tool IO are doubled. */
import { proxyAnthropicThreadOps } from '../../../adapters/thread/anthropic/proxy.ts';
import {
  appendedItems,
  createAgentStateManager,
  createSession,
  createTaskCreateHandler,
  defineSubagent,
  defineSubagentWorkflow,
  defineTool,
  defineWorkflow,
  newItemsBy,
  proxyRunAgent,
  proxyVirtualFsOps,
  type ToolHandlerResponse,
  taskCreateTool,
  type WorkflowInput,
} from '../../../workflow.ts';
import { proxyInMemorySandboxOps } from '../../in-memory-sandbox-proxy.ts';
import type { AnthropicMessage } from '../../messages.ts';

import { proxyActivities } from '@temporalio/workflow';
import { z } from 'zod';

const itemSchema = z.object({ id: z.string(), value: z.string() });
export type BehaviorItem = z.infer<typeof itemSchema>;
export interface BehaviorState {
  items: BehaviorItem[];
  notes: string[];
  decisions: string[];
  marker: string | null;
}

export interface BehaviorActivities {
  updateItem(args: BehaviorItem): Promise<ToolHandlerResponse<BehaviorItem>>;
}
const activities = proxyActivities<BehaviorActivities>({
  startToCloseTimeout: '30s',
  retry: { maximumAttempts: 1 },
});

const BEHAVIOR_SYSTEM_PROMPT = 'Exercise the documented Zeitlich contracts.';

const makeState = () =>
  createAgentStateManager<BehaviorState>({
    initialState: {
      items: [],
      notes: [],
      decisions: [],
      marker: null,
    },
    stateUpdateResolvers: {
      items: (current, incoming) => [
        ...new Map(
          [...current, ...incoming].map((item) => [item.id, item]),
        ).values(),
      ],
      notes: (current, incoming) => [...current, ...incoming],
      decisions: (current, incoming) => [...current, ...incoming],
    },
    localState: { items: newItemsBy((item) => item.id), notes: appendedItems },
  });

const sandboxProxy = (scope?: string) => proxyInMemorySandboxOps(scope);
const resultSchema = z.object({
  items: z.array(itemSchema),
  inheritedItems: z.array(itemSchema),
  notes: z.array(z.string()),
  inheritedNotes: z.array(z.string()),
  taskSubjects: z.array(z.string()),
  marker: z.string().nullable(),
});
export type BehaviorChildData = z.infer<typeof resultSchema>;

export const BehaviorLeaf = defineSubagentWorkflow(
  {
    name: 'BehaviorLeaf',
    description: 'Produce local findings.',
    resultSchema,
  },
  async (prompt, sessionInput) => {
    const stateManager = makeState();
    const session = await createSession({
      systemPrompt: BEHAVIOR_SYSTEM_PROMPT,
      ...sessionInput,
      maxTurns: 5,
      threadOps: proxyAnthropicThreadOps(),
      sandboxOps: sandboxProxy(),
      runAgent: proxyRunAgent<AnthropicMessage>(),
      buildContextMessage: () => [{ type: 'text' as const, text: prompt }],
      tools: {
        Add: defineTool({
          name: 'Add',
          description: 'Add a local finding.',
          schema: itemSchema,
          handler: (item) => ({
            toolResponse: `added ${item.id}`,
            data: null,
            stateUpdate: { items: [item], notes: [item.id] },
          }),
        }),
      },
    });
    const result = await session.runSession({ stateManager });
    const data = {
      items: stateManager.getLocal('items'),
      inheritedItems: stateManager.getInherited('items'),
      notes: stateManager.getLocal('notes'),
      inheritedNotes: stateManager.getInherited('notes'),
      taskSubjects: stateManager.getTasks().map((task) => task.subject),
      marker: stateManager.get('marker'),
    };
    return {
      toolResponse: `leaf ${prompt}`,
      data,
      threadId: result.threadId,
      stateUpdate: stateManager.toStateUpdate({
        items: data.items,
        notes: data.notes,
      }),
    };
  },
);

export const BehaviorChild = defineSubagentWorkflow(
  {
    name: 'BehaviorChild',
    description: 'Accumulate and return only local findings.',
    resultSchema,
  },
  async (prompt, sessionInput) => {
    const stateManager = makeState();
    const session = await createSession({
      systemPrompt: BEHAVIOR_SYSTEM_PROMPT,
      ...sessionInput,
      maxTurns: 10,
      actionLog: {
        kinds: ['session.start', 'session.end', 'tool.start', 'tool.end'],
      },
      threadOps: proxyAnthropicThreadOps(),
      sandboxOps: sandboxProxy(),
      runAgent: proxyRunAgent<AnthropicMessage>(),
      buildContextMessage: () => [{ type: 'text' as const, text: prompt }],
      subagents: [
        defineSubagent(BehaviorLeaf, {
          thread: 'fork',
          newThreadSource: 'from-parent',
          sandbox: { source: 'own', continuation: 'fork', proxy: sandboxProxy },
        }),
      ],
      tools: {
        Add: defineTool({
          name: 'Add',
          description: 'Add a local finding.',
          schema: itemSchema,
          handler: (item) => ({
            toolResponse: `added ${item.id}`,
            data: null,
            stateUpdate: {
              items: [item],
              notes: [item.id],
              marker: `child:${item.id}`,
            },
          }),
        }),
        TaskCreate: defineTool({
          ...taskCreateTool,
          handler: async (args, context) => {
            const result = await createTaskCreateHandler(stateManager)(
              args,
              context,
            );
            sessionInput.reportTask(result.data);
            return result;
          },
        }),
      },
    });
    const result = await session.runSession({ stateManager });
    const data = {
      items: stateManager.getLocal('items'),
      inheritedItems: stateManager.getInherited('items'),
      notes: stateManager.getLocal('notes'),
      inheritedNotes: stateManager.getInherited('notes'),
      taskSubjects: stateManager.getTasks().map((task) => task.subject),
      marker: stateManager.get('marker'),
    };
    return {
      toolResponse: `child ${prompt}`,
      data,
      threadId: result.threadId,
      stateUpdate: stateManager.toStateUpdate({
        items: data.items,
        notes: data.notes,
        marker: data.marker,
      }),
    };
  },
);

export interface BehaviorInput {
  prompt?: string;
  maxTurns?: number;
  background?: boolean;
  childThread?: 'new' | 'fork' | 'continue';
  /** Gives the session a virtual filesystem and the child `refreshFileTree`. */
  refreshFileTree?: boolean;
}

export const BehaviorAgent = defineWorkflow(
  { name: 'BehaviorAgent' },
  async (input: BehaviorInput, sessionInput) => {
    const stateManager = makeState();
    const events: string[] = [];
    const childResults: BehaviorChildData[] = [];
    // The tree a child hook saw, recorded only when the run refreshes it.
    const recordTree = (lane: string) => {
      if (!input.refreshFileTree) return;
      events.push(
        `child:${lane}-tree:${stateManager
          .getFileTree()
          .map((entry) => entry.path)
          .join(',')}`,
      );
    };
    const session = await createSession({
      systemPrompt: BEHAVIOR_SYSTEM_PROMPT,
      ...sessionInput,
      maxTurns: input.maxTurns ?? 20,
      actionLog: {
        kinds: [
          'session.start',
          'session.end',
          'turn.start',
          'turn.end',
          'tool.start',
          'tool.end',
          'subagent.start',
          'subagent.end',
        ],
      },
      threadOps: proxyAnthropicThreadOps(),
      sandboxOps: sandboxProxy(),
      runAgent: proxyRunAgent<AnthropicMessage>(),
      buildContextMessage: () => [
        { type: 'text' as const, text: input.prompt ?? 'Exercise the agent.' },
      ],
      subagentBackground: input.background,
      ...(input.refreshFileTree && {
        virtualFs: { ops: proxyVirtualFsOps(), ctx: {} },
      }),
      subagents: [
        defineSubagent(BehaviorChild, {
          refreshFileTree: input.refreshFileTree ?? false,
          thread: input.childThread ?? 'fork',
          newThreadSource: 'from-parent',
          sandbox: { source: 'own', continuation: 'fork', proxy: sandboxProxy },
          actionLog: { relay: 'on-complete' },
          stateUpdate: ({ args }) => ({
            marker: `derived-child:${args.prompt}`,
            decisions: [`child:${args.prompt}`],
          }),
          hooks: {
            onPreExecution: ({ turn }) => {
              events.push(`child:pre:${turn}`);
              return {};
            },
            onPostExecutionSuccess: ({
              args,
              result: executionResult,
              turn,
            }) => {
              events.push(`child:success:${turn}:${args.background === true}`);
              recordTree('success');
              if (executionResult) childResults.push(executionResult);
            },
            onExecutionFailure: ({ turn }) => {
              events.push(`child:failure:${turn}`);
              recordTree('failure');
              return {};
            },
          },
        }),
      ],
      hooks: {
        onPreToolUse: ({ toolCall }) =>
          toolCall.name === 'Update' &&
          (toolCall.args as BehaviorItem).id === 'skip'
            ? { skip: true }
            : {},
        onPostToolUseSuccess: ({ toolCall }) => {
          events.push(`success:${toolCall.name}:${stateManager.get('marker')}`);
        },
        onPostToolUseFailure: ({ toolCall }) => {
          events.push(`failure:${toolCall.name}`);
          return { fallbackContent: `failed ${toolCall.name}` };
        },
      },
      tools: {
        Update: defineTool({
          name: 'Update',
          description: 'Write an item through an activity.',
          schema: itemSchema,
          handler: activities.updateItem,
          stateUpdate: ({ args }) => ({
            marker: `registration:${args.id}`,
            decisions: [args.id],
          }),
          hooks: {
            onPostToolUseSuccess: () => {
              events.push(`local-success:${stateManager.get('marker')}`);
            },
          },
        }),
        Pause: defineTool({
          name: 'Pause',
          description: 'Wait for more user input.',
          schema: z.object({}),
          handler: () => {
            stateManager.waitForInput();
            return { toolResponse: 'paused', data: null };
          },
        }),
        Rewind: defineTool({
          name: 'Rewind',
          description: 'Retry this turn without applying its update.',
          schema: z.object({}),
          handler: () => ({
            toolResponse: 'ignored',
            data: null,
            rewind: true,
            stateUpdate: {
              marker: 'poison',
              items: [{ id: 'poison', value: 'poison' }],
            },
          }),
          stateUpdate: () => ({ notes: ['poison'], decisions: ['poison'] }),
        }),
        TaskCreate: defineTool({
          ...taskCreateTool,
          handler: createTaskCreateHandler(stateManager),
        }),
      },
    });
    const result = await session.runSession({ stateManager });
    return {
      ...result,
      localItems: stateManager.getLocal('items'),
      inheritedItems: stateManager.getInherited('items'),
      localNotes: stateManager.getLocal('notes'),
      inheritedNotes: stateManager.getInherited('notes'),
      events,
      childResults,
    };
  },
);

export type BehaviorResult = Awaited<ReturnType<typeof BehaviorAgent>>;
export type BehaviorWorkflowInput = WorkflowInput;
