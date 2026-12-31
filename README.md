[![npm version](https://img.shields.io/npm/v/zeitlich.svg?style=flat-square)](https://www.npmjs.org/package/zeitlich)
[![npm downloads](https://img.shields.io/npm/dm/zeitlich.svg?style=flat-square)](https://npm-stat.com/charts.html?package=zeitlich)
[![Ask DeepWiki](https://deepwiki.com/badge.svg)](https://deepwiki.com/bead-ai/zeitlich)

# Zeitlich

> **⚠️ Experimental Beta**: This library is under active development. APIs and interfaces may change between versions. Use in production at your own risk.

**Durable AI Agents for Temporal**

Zeitlich is an opinionated harness for building reliable, stateful AI agents using [Temporal](https://temporal.io). It provides the building blocks for creating agents that can survive crashes, handle long-running tasks, and coordinate with other agents—all with full type safety.

## Why Zeitlich?

Building production AI agents is hard. Agents need to:

- **Survive failures** — What happens when your agent crashes mid-task?
- **Handle long-running work** — Some tasks take hours or days
- **Coordinate** — Multiple agents often need to work together
- **Maintain state** — Conversation history, tool results, workflow state

Temporal solves these problems for workflows. Zeitlich brings these guarantees to AI agents.

## Features

- **Durable execution** — Agent state survives process restarts and failures
- **Thread management** — Redis-backed conversation storage with automatic persistence
- **Type-safe tools** — Define tools with Zod schemas, get full TypeScript inference
- **Lifecycle hooks** — Pre/post tool execution, session start/end
- **Subagent support** — Spawn child agents as Temporal child workflows
- **Skills** — First-class [agentskills.io](https://agentskills.io) support with progressive disclosure
- **Filesystem utilities** — E2B, Daytona, in-memory, virtual or custom providers for file operations
- **Run inspection** — An action log, a live stream, run maps and timelines, and a sidecar model that reviews a run as it happens
- **Model flexibility** — Framework-agnostic model invocation with adapters for Anthropic, OpenAI, Google GenAI and LangChain, or your own

## LLM Integration

Zeitlich's core is framework-agnostic — it defines generic interfaces (`ModelInvoker`, `ThreadOps`) that work with any LLM SDK. You choose a **thread adapter** (for conversation storage and model invocation) and a **sandbox adapter** (for filesystem operations), then wire them together.

### Thread Adapters

A thread adapter bundles two concerns:

1. **Thread management** — Storing and retrieving conversation messages in Redis
2. **Model invocation** — Calling the LLM with the conversation history and tools

Each adapter exposes the same shape: `createActivities(scope)` for Temporal worker registration, and a model invoker for model calls. Pick the one matching your preferred SDK:

| Adapter      | Import                                  | SDK                                                                             |
| ------------ | --------------------------------------- | ------------------------------------------------------------------------------- |
| Anthropic    | `zeitlich/adapters/thread/anthropic`    | `@anthropic-ai/sdk`, `@anthropic-ai/bedrock-sdk` and `@anthropic-ai/vertex-sdk` |
| OpenAI       | `zeitlich/adapters/thread/openai`       | `openai`                                                                        |
| Google GenAI | `zeitlich/adapters/thread/google-genai` | `@google/genai`                                                                 |
| LangChain    | `zeitlich/adapters/thread/langchain`    | `@langchain/core` + any provider package                                        |

Vercel AI SDK and other provider-specific adapters can be built by implementing the `ThreadOps` and `ModelInvoker` interfaces.

### Sandbox Adapters

A sandbox adapter provides filesystem access for tools like `Bash`, `Read`, `Write`, and `Edit`:

| Adapter    | Import                              | Use case                                                |
| ---------- | ----------------------------------- | ------------------------------------------------------- |
| Virtual FS | `zeitlich` / `zeitlich/workflow`    | Built-in virtual filesystem with custom resolvers       |
| Daytona    | `zeitlich/adapters/sandbox/daytona` | Remote Daytona workspaces                               |
| E2B        | `zeitlich/adapters/sandbox/e2b`     | E2B cloud sandboxes                                     |
| In-memory  | `zeitlich/testing`                  | `createInMemorySandboxes`, for [tests](#testing-agents) |

For any other provider, implement the `SandboxProvider` interface and register it with `SandboxManager`.

### Browser Adapters

A browser adapter gives tools a remote browser session. `withBrowser` resolves the session a tool call names and hands it to the handler:

| Adapter           | Import                                      | Use case                                                                  |
| ----------------- | ------------------------------------------- | ------------------------------------------------------------------------- |
| Bedrock AgentCore | `zeitlich/adapters/browser/agentcore`       | AWS Bedrock AgentCore Browser                                             |
| Kernel            | `zeitlich/adapters/browser/kernel/workflow` | Workflow-side proxy for a `BrowserProvider` you write over the Kernel SDK |

### MCP Adapter

Gives an agent the tools of a remote [MCP](https://modelcontextprotocol.io) server over Streamable HTTP. The listing comes from an activity at session start, so it is recorded in history and a replay builds the same tools; each schema is converted with `z.fromJSONSchema`, so the router validates the model's arguments before the call leaves the workflow.

```typescript
// Worker: one connection per activity attempt, so a short-lived token is
// minted fresh on every retry. `connection` is what the workflow sent; it is
// recorded in history, so it names who and what, never a credential.
import { createMcpActivities, createMcpClientOps } from 'zeitlich/adapters/mcp';

const mcp = createMcpClientOps({
  connect: ({ connection }) => ({
    url: 'https://example.internal/mcp',
    headers: { authorization: `Bearer ${mintToken(connection)}` },
  }),
});
const activities = {
  ...createMcpActivities('myAgentWorkflow', {
    listTools: mcp.listTools,
    // Optional: save large results from inside the activity.
    callTool: adapter.wrapHandler(mcp.callTool),
  }),
};

// Workflow
import { createMcpTools, proxyMcpOps } from 'zeitlich/adapters/mcp/workflow';

const ops = proxyMcpOps();
const connection = { userId };
const tools = createMcpTools({
  tools: await ops.listTools({ connection }),
  callTool: ops.callTool,
  connection,
  include: (tool) => tool.name !== 'whoami',
});
```

A JSON-RPC error or an `isError` result comes back to the model as the tool's text, so it can correct itself. A refused connection (HTTP 401/403) fails the activity with a non-retryable `mcp.connection_rejected`; network trouble retries under the activity's policy.

A retried `callTool` can reach a server that already ran the first attempt and only lost the response, so every call carries `_meta: { idempotencyKey }`, the same on each attempt of one tool call: `<workflowId>/<toolCallId>` by default, both fixed in workflow history. A server that records writes can store the key and answer a repeat with what it recorded the first time. Pass `idempotencyKey: ({ workflowId, context }) => …` to `createMcpClientOps` to derive it differently; returning `undefined` sends no `_meta`, which is also the default outside an activity.

### Example: LangChain Adapter

```typescript
import { ChatAnthropic } from '@langchain/anthropic';
import { createLangChainAdapter } from 'zeitlich/adapters/thread/langchain';
import { createRunAgentActivity } from 'zeitlich';
import type { WorkflowClient } from '@temporalio/client';

const adapter = createLangChainAdapter({
  redis,
  model: new ChatAnthropic({ model: 'claude-sonnet-4-6' }),
});

export function createActivities(client: WorkflowClient) {
  return {
    ...adapter.createActivities('myAgentWorkflow'),
    ...createRunAgentActivity(client, adapter.invoker, 'myAgentWorkflow'),
  };
}
```

LangChain threads are not read by run timelines, run maps, the sidecar or run inspection, which cover the Anthropic, OpenAI and Google GenAI adapters. An `outputSchema` is still validated and corrected by the session, but not sent to the model.

### Example: OpenAI Adapter

`provider` picks the route: `openai` for OpenAI's own API, with `apiKey` or `OPENAI_API_KEY`, or `bedrock-mantle` (the default) or `bedrock`, which sign requests with AWS credentials:

```typescript
import {
  createOpenAiAdapter,
  createOpenAiClient,
  createOpenAiModelInvoker,
} from 'zeitlich/adapters/thread/openai';

const adapter = createOpenAiAdapter({ redis });
const invoker = createOpenAiModelInvoker({
  redis,
  client: createOpenAiClient({ provider: 'openai' }),
  provider: 'openai',
  model: 'your-model-id',
});
```

### Example: Anthropic Adapter (Anthropic API, Bedrock or Vertex)

Claude is reachable over Anthropic's own API and the managed cloud routes, and the Anthropic model invoker drives any of them. The adapter itself holds the thread: `createAnthropicAdapter({ redis })` gives the thread activities and `wrapHandler`, and `createAnthropicModelInvoker` makes the model calls. `resolveAnthropicProvider()` reads the `ANTHROPIC_PROVIDER` env var (`anthropic`, `bedrock` — the default —, `bedrock-mantle` or `vertex`), so a deployment switches vendor by changing config rather than code.

```typescript
import {
  createAnthropicAdapter,
  createAnthropicClient,
  createAnthropicModelInvoker,
  resolveAnthropicProvider,
} from 'zeitlich/adapters/thread/anthropic';
import { createRunAgentActivity } from 'zeitlich';

const SONNET = {
  anthropic: 'claude-sonnet-4-6',
  bedrock: 'global.anthropic.claude-sonnet-4-6',
  vertex: 'claude-sonnet-4-6@20260115',
};

const provider = resolveAnthropicProvider();

const adapter = createAnthropicAdapter({ redis });
const invoker = createAnthropicModelInvoker({
  redis,
  client:
    provider === 'vertex'
      ? createAnthropicClient({
          provider,
          region: 'global',
          projectId: 'my-gcp-project',
        })
      : createAnthropicClient({ provider }),
  provider,
  model: SONNET,
});
```

`anthropic` takes an API key, from `apiKey` or `ANTHROPIC_API_KEY`:

```typescript
createAnthropicClient({ provider: 'anthropic' });
```

The managed routes take none. `bedrock` signs requests with the ambient AWS credential chain, so an ECS task role or a local SSO profile works with no extra configuration:

```typescript
createAnthropicClient({ provider: 'bedrock', awsRegion: 'us-east-1' });
```

`vertex` needs the GCP project and location, plus an optional pre-built `google-auth-library` client. Passing the same workload-identity-federation client used for other Vertex calls means one AWS→GCP credential exchange serves them all; omit `authClient` to fall back to Google's default application-credentials flow:

```typescript
createAnthropicClient({
  provider: 'vertex',
  region: 'global',
  projectId: 'my-gcp-project',
  authClient,
});
```

**Model ids are per provider.** The routes do not share a namespace and no id is derivable from another — Bedrock addresses inference profiles (`global.anthropic.claude-sonnet-4-6`) while Vertex addresses publisher models (`claude-sonnet-4-6@20260115`). So `model` accepts either a bare string, used verbatim, or a record keyed by provider. A record missing the active provider's entry throws when the invoker is created, rather than surfacing as an opaque 404 on the first call.

**Thinking and effort** are forwarded verbatim when set, and omitted from the request otherwise so the model's own defaults apply. Thinking tokens reported back in `usage.output_tokens_details` surface as the session's `reasonTokens` (see [Token usage](#token-usage)):

```typescript
const invoker = createAnthropicModelInvoker({
  redis,
  client,
  provider,
  model: SONNET,
  thinking: { type: 'adaptive' },
  outputConfig: { effort: 'max' },
});
```

**Beta features** are opted into per invoker with `betas`, sent as the `anthropic-beta` header. A thread may then carry what a beta permits — for instance a `role: "system"` message with empty content and an `output_config` that changes effort for the turns after it (beta `mid-conversation-output-config-2026-07-01`), which is stored and replayed like any other message so the cached prefix ahead of it keeps hitting.

**Context editing and compaction.** Set `contextManagement` on the invoker to have the server clear old tool uses (`clear_tool_uses_20250919`) or thinking (`clear_thinking_20251015`), or compact the conversation into a summary once it reaches a trigger (`compact_20260112`):

```typescript
createAnthropicModelInvoker({
  // ...
  contextManagement: {
    edits: [
      {
        type: 'clear_tool_uses_20250919',
        trigger: { type: 'input_tokens', value: 200_000 },
        clear_at_least: { type: 'input_tokens', value: 50_000 },
      },
      {
        type: 'compact_20260112',
        trigger: { type: 'input_tokens', value: 400_000 },
      },
    ],
  },
});
```

- The call goes through the beta Messages API with `context_management` and the betas the edits need (`context-management-2025-06-27`, `compact-2026-01-12`). Without `contextManagement` the request is unchanged.
- Clearing happens on the server, so the stored thread keeps every message. Give a clear edit a `clear_at_least` large enough that it doesn't clear, and so reset the prompt cache, on every turn. What the server cleared is stored beside the answer as `contextManagement`.
- A compaction comes back as a `compaction` block at the start of the answer. It is stored and sent back like any other block, and the server drops everything before it, so the thread stays append-only and keeps its full history. The turn never pauses for it (`pause_after_compaction` isn't offered).
- The compaction's own call counts in the turn's usage, and so in cost and budgets; the context size reported is the compacted one.
- The sidecar calls without these betas: it starts from the latest compaction's summary, sent as a user message. Run timelines show a compaction as a system step.

## Installation

```bash
npm install zeitlich redis zod @opentelemetry/api \
  @temporalio/activity @temporalio/client @temporalio/common \
  @temporalio/workflow @temporalio/workflow-streams
```

Everything zeitlich shares with your code is a peer dependency. Beside those above, install what the entry points you import need:

| You use                                     | Install                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| A worker                                    | `@temporalio/worker`                                                                             |
| `zeitlich/testing`                          | `@temporalio/worker @temporalio/testing`                                                         |
| `zeitlich/adapters/thread/anthropic`        | `@anthropic-ai/sdk @anthropic-ai/bedrock-sdk @anthropic-ai/vertex-sdk`                           |
| `zeitlich/adapters/thread/openai`           | `openai @aws-crypto/sha256-js @aws-sdk/credential-providers @aws-sdk/types @smithy/signature-v4` |
| `zeitlich/adapters/thread/google-genai`     | `@google/genai`                                                                                  |
| `zeitlich/adapters/thread/langchain`        | `@langchain/core` and a provider package                                                         |
| `zeitlich/adapters/sandbox/daytona`         | `@daytonaio/sdk`                                                                                 |
| `zeitlich/adapters/sandbox/e2b`             | `@e2b/code-interpreter`                                                                          |
| `zeitlich/adapters/browser/agentcore`       | `@aws-sdk/client-bedrock-agentcore @aws-sdk/signature-v4 @aws-crypto/sha256-js`                  |
| `zeitlich/adapters/mcp`, `zeitlich/inspect` | `@modelcontextprotocol/sdk`                                                                      |
| `createS3ColdStore`                         | `@aws-sdk/client-s3 @aws-sdk/lib-storage`                                                        |

The version ranges are in `peerDependencies`. All `@temporalio/*` packages have to resolve to one version: zeitlich's API surfaces their types, and two copies are two different types.

Running it needs Node.js 20.3 or later, a Temporal server (local dev: `temporal server start-dev`) and Redis.

## Entry points

Workflow code imports from `zeitlich/workflow` and the adapters' `*/workflow` proxies, which are safe for Temporal's V8 sandbox. Activity and worker code imports from `zeitlich`.

| Import                                                       | What it holds                                                                                      |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `zeitlich/workflow`                                          | Sessions, state, tools, subagents, conversations, prompts, run maps and timelines                  |
| `zeitlich`                                                   | Activities, sandbox and thread managers, tool handlers, reading a run back                         |
| `zeitlich/adapters/thread/*`                                 | Thread activities and model invokers                                                               |
| `zeitlich/adapters/sandbox/*`, `zeitlich/adapters/browser/*` | Sandbox and browser providers                                                                      |
| `zeitlich/adapters/mcp`                                      | Tools from a remote MCP server                                                                     |
| `zeitlich/adapters/*/workflow`                               | Workflow-side proxies, scoped to the current workflow                                              |
| `zeitlich/errors`                                            | Failures as values, and their mapping to and from Temporal                                         |
| `zeitlich/inspect`                                           | The [run inspection](#inspecting-a-run-group) tools, as an MCP server                              |
| `zeitlich/reader-view`, `zeitlich/run-message`               | What a [reader of a thread](#run-messages) is shown, with no dependencies, so a browser can use it |
| `zeitlich/testing`                                           | [Doubles and a test server](#testing-agents)                                                       |

## Examples

Runnable examples (worker, client, workflows) are in a separate repo: [zeitlich-examples](https://github.com/bead-ai/zeitlich-examples).

## Quick Start

### 1. Define Your Tools

```typescript
import { z } from 'zod';
import type { ToolDefinition } from 'zeitlich/workflow';

const searchSchema = z.object({
  query: z.string().describe('The search query'),
});

export const searchTool: ToolDefinition<'Search', typeof searchSchema> = {
  name: 'Search',
  description: 'Search for information',
  schema: searchSchema,
};
```

### 2. Create the Workflow

The workflow wires together a **thread adapter** (for conversation storage / model calls) and a **sandbox adapter** (for filesystem tools). Both are pluggable — swap the proxy import to switch providers.

```typescript
import { proxyActivities, workflowInfo } from '@temporalio/workflow';
import {
  createAgentStateManager,
  createSession,
  defineWorkflow,
  proxyRunAgent,
  askUserQuestionTool,
  bashTool,
  defineTool,
} from 'zeitlich/workflow';
import { searchTool } from './tools';
import type { MyActivities } from './activities';
import type Anthropic from '@anthropic-ai/sdk';

import { proxyAnthropicThreadOps } from 'zeitlich/adapters/thread/anthropic/workflow';
import { proxyE2bSandboxOps } from 'zeitlich/adapters/sandbox/e2b/workflow';

const runAgentActivity = proxyRunAgent<Anthropic.Messages.Message>();

const {
  searchHandlerActivity,
  bashHandlerActivity,
  askUserQuestionHandlerActivity,
} = proxyActivities<MyActivities>({
  startToCloseTimeout: '30m',
  retry: {
    maximumAttempts: 6,
    initialInterval: '5s',
    maximumInterval: '15m',
    backoffCoefficient: 4,
  },
});

export const myAgentWorkflow = defineWorkflow(
  { name: 'myAgentWorkflow' },
  async ({ prompt }: { prompt: string }, sessionInput) => {
    const { runId } = workflowInfo();

    const stateManager = createAgentStateManager({});

    const session = await createSession({
      systemPrompt: 'You are a helpful assistant.',
      maxTurns: 20,
      thread: { mode: 'new', threadId: runId },
      threadOps: proxyAnthropicThreadOps(),
      sandboxOps: proxyE2bSandboxOps(),
      runAgent: runAgentActivity,
      buildContextMessage: () => prompt,
      tools: {
        Search: defineTool({
          ...searchTool,
          handler: searchHandlerActivity,
        }),
        AskUserQuestion: defineTool({
          ...askUserQuestionTool,
          handler: askUserQuestionHandlerActivity,
          hooks: {
            onPostToolUseSuccess: () => {
              stateManager.waitForInput();
            },
          },
        }),
        Bash: defineTool({
          ...bashTool,
          handler: bashHandlerActivity,
        }),
      },
      ...sessionInput,
    });

    const result = await session.runSession({ stateManager });
    return result;
  },
);
```

### 3. Create Activities

Activities are factory functions that receive infrastructure dependencies (`redis`, `client`). The thread adapter and sandbox provider are configured here — swap imports to change LLM or sandbox backend.

```typescript
import type { ThreadRedis as Redis } from 'zeitlich';
import type { WorkflowClient } from '@temporalio/client';
import {
  bashHandler,
  SandboxManager,
  withSandbox,
  createAskUserQuestionHandler,
  createRunAgentActivity,
} from 'zeitlich';
import { E2bSandboxProvider } from 'zeitlich/adapters/sandbox/e2b';

import {
  createAnthropicAdapter,
  createAnthropicClient,
  createAnthropicModelInvoker,
} from 'zeitlich/adapters/thread/anthropic';

const sandboxProvider = new E2bSandboxProvider();
const sandboxManager = new SandboxManager(sandboxProvider);

export const createActivities = ({
  redis,
  client,
}: {
  redis: Redis;
  client: WorkflowClient;
}) => {
  const adapter = createAnthropicAdapter({ redis });
  const invoker = createAnthropicModelInvoker({
    redis,
    client: createAnthropicClient({ provider: 'anthropic' }),
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
  });

  return {
    ...adapter.createActivities('myAgentWorkflow'),
    ...sandboxManager.createActivities('myAgentWorkflow'),
    ...createRunAgentActivity(client, invoker, 'myAgentWorkflow'),
    searchHandlerActivity: async (args: { query: string }) => ({
      toolResponse: JSON.stringify(await performSearch(args.query)),
      data: null,
    }),
    bashHandlerActivity: withSandbox(sandboxManager, bashHandler),
    askUserQuestionHandlerActivity: createAskUserQuestionHandler(),
  };
};

export type MyActivities = ReturnType<typeof createActivities>;
```

### 4. Set Up the Worker

```typescript
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { createClient } from 'redis';
import { fileURLToPath } from 'node:url';
import { createActivities } from './activities';

async function run() {
  const connection = await NativeConnection.connect({
    address: 'localhost:7233',
  });
  const redis = createClient({ url: 'redis://localhost:6379' });
  await redis.connect();
  // Activities query the calling workflow for its state.
  const { workflow: client } = new Client({
    connection: await Connection.connect({ address: 'localhost:7233' }),
  });

  const worker = await Worker.create({
    connection,
    taskQueue: 'my-agent',
    workflowsPath: fileURLToPath(new URL('./workflows.ts', import.meta.url)),
    activities: createActivities({ redis, client }),
  });

  await worker.run();
}
```

## Core Concepts

### Agent State Manager

Manages workflow state with automatic versioning and status tracking. Registers the Temporal query/update handlers, and accepts an optional `initialState` for custom fields. The system prompt is a `createSession` option:

```typescript
import { createAgentStateManager } from 'zeitlich/workflow';

const stateManager = createAgentStateManager({
  initialState: {
    customField: 'value',
  },
});

// State operations
stateManager.set('customField', 'new value');
stateManager.get('customField'); // Get current value
stateManager.complete(); // Mark as COMPLETED
stateManager.waitForInput(); // Mark as WAITING_FOR_INPUT
stateManager.isRunning(); // Check if RUNNING
stateManager.isTerminal(); // Check if COMPLETED/FAILED/CANCELLED
stateManager.actionLog.note('Planned the work'); // Opt-in action log — see Observability
```

### Tools with Handlers

Define tools with their handlers inline in `createSession`:

```typescript
import { z } from 'zod';
import type { ToolDefinition } from 'zeitlich/workflow';

// Define tool schema
const searchTool: ToolDefinition<'Search', typeof searchSchema> = {
  name: 'Search',
  description: 'Search for information',
  schema: z.object({ query: z.string() }),
};

// In workflow - combine tool definition with handler using defineTool()
const session = await createSession({
  // ... other config
  tools: {
    Search: defineTool({
      ...searchTool,
      handler: handleSearchResult, // Activity that implements the tool
    }),
  },
});
```

#### Tool state updates

A tool handler can return `stateUpdate` to shallow-merge JSON-serializable
values into the current custom agent state without a post-execution hook:

```typescript
handler: async () => ({
  toolResponse: 'Selected a worker',
  data: null,
  stateUpdate: { workerQueue: 'worker-123' },
});
```

The router applies the update after the handler returns and before success
hooks run. Skipped, unknown, thrown, cancelled, and rewinding calls do not apply
updates. Parallel tools apply updates in completion order, so the last completed
tool wins when multiple updates contain the same key.

Named subagent tools follow the same contract. A child workflow can return
`stateUpdate`, and the subagent handler forwards it to the parent session's
router for application when the child completes.

#### Registration-site `stateUpdate` derivation

Sometimes the code that produces a result can't compute its own `stateUpdate`
— a `proxyActivities` handler is plain workflow-agnostic code, and a
subagent's result often comes back through a schema shared with its own
workflow body. For those cases, declare `stateUpdate` on the tool or subagent
registration instead of the handler:

```typescript
tools: {
  ExtractValues: defineTool({
    ...extractValuesTool,
    handler: handleExtractValuesToolResult, // an activity — can't shape parent state
    stateUpdate: ({ args, result, metadata }) =>
      result?.valuesUsed?.length
        ? { extractedValues: result.valuesUsed.map(mapToExtractedValue) }
        : undefined,
  }),
},
subagents: [
  defineSubagent(spreadsheetAgent, {
    stateUpdate: ({ result }) =>
      result?.valuesUsed?.length
        ? { extractedValues: result.valuesUsed.map(mapToExtractedValue) }
        : undefined,
  }),
],
```

The derivation runs only when the call actually returned data (not on
skip/unknown-tool/throw, and not on rewind or a terminal subagent failure —
same contract as the handler's own `stateUpdate`), and is shallow-merged
_over_ the handler's/child's own `stateUpdate` — the registration-site value
wins on a shared key, so a tool that reports its own update and a
registration that derives another key both land from the same call.

#### Per-key merge strategies (`stateUpdateResolvers`)

By default each key in a `stateUpdate` replaces whatever is in state. Pass
`stateUpdateResolvers` to `createAgentStateManager` to define how a given key
folds into its current value instead:

```typescript
const stateManager = createAgentStateManager<{
  findings: Finding[];
  spreadsheetQueue: string | null;
}>({
  initialState: { findings: [], spreadsheetQueue: null },
  stateUpdateResolvers: {
    // Accumulate across every tool call and subagent that reports findings
    findings: (current, incoming) => [...current, ...incoming],
    // Keep the pinned worker queue when an update carries no queue
    spreadsheetQueue: (current, incoming) => incoming ?? current,
  },
});
```

The resolver receives the value `get(key)` would return (`undefined` for a key
the initial state didn't seed) plus the incoming one, and returns what to store.
Keys without a resolver keep last-write-wins. Resolvers run only for inbound
updates — `set`, `mergeUpdate`, and thread rehydration on fork/continue still
write through unchanged, so a restored value isn't folded into itself.

#### Local vs. inherited state (`localState`, `getLocal`, `getInherited`)

Custom state is otherwise all global: it's persisted via `getPersistedSlice`
and rehydrated into every fork or continued thread. That's what lets a forked
subagent (`runTestingProceduresAgent`-style) see the parent's accumulated
state, but it also means "what did _this run_ produce" isn't the same
question as "what's in state now" — a fork's `get('testingProcedures')`
includes everything it inherited too.

Pass `localState` selectors to `createAgentStateManager` to answer that
question directly. Each selector takes `(inherited, current)` for the same key
and returns the slice this run produced:

```typescript
import { appendedItems, newItemsBy } from 'zeitlich/workflow';

const stateManager = createAgentStateManager<{
  extractedValues: ExtractedValue[];
  testingTableRows: TableRow[];
}>({
  initialState: { extractedValues: [], testingTableRows: [] },
  localState: {
    // Deduped by a stable id — order-independent, survives parallel calls.
    extractedValues: newItemsBy((v) => v.valueId),
    // No natural id, but only ever appended to within a run.
    testingTableRows: appendedItems,
  },
});
```

`markInherited()` snapshots the current value of every `localState` key as
the baseline; `getLocal(key)` runs the selector over `(baseline, current)`,
and `getInherited(key)` returns the baseline itself. `createSession`'s
`runSession` calls `markInherited()` once, right after thread rehydration —
so the baseline is exactly "what came in from the thread" on `fork`/`continue`
and the freshly-seeded initial state on `new`. A manager used outside a
session (e.g. a unit test) still answers correctly: it seeds its own baseline
at construction, so `getLocal` reflects whatever has changed since then.

`getLocal` throws for a key with no `localState` selector — there's no
last-write-wins default the way `stateUpdateResolvers` has one, since "local"
isn't well-defined for an arbitrary value.

`toStateUpdate` is a typed identity that narrows a partial custom-state object
to the `Record<string, JsonValue>` shape a `stateUpdate` return expects, so a
workflow can build one from `getLocal` results without an unsafe cast:

```typescript
const localProcedures = stateManager.getLocal('testingProcedures');
return {
  // ...
  stateUpdate: stateManager.toStateUpdate({
    testingProcedures: localProcedures,
  }),
};
```

### Messages During a Session (`sendMessage`)

A chat workflow takes the person's messages in its own update or signal
handler and hands them to the open session. Each says when it should reach
the model:

- `queue` (the default): once the agent has finished the answer it is giving.
  The session carries on with the message instead of completing.
- `interrupt`: before the next model call. A model call already running is
  cancelled and its response discarded, then made again with the message in
  the thread. Tool calls already running finish first, so every tool call
  keeps its result.

```typescript
const session = await createSession({
  // ...
  maxTurns: 40,
  // Each message taken adds this many turns, so it gets its own budget.
  turnsPerMessage: 40,
});

setHandler(sendMessageUpdate, ({ text, delivery }) => {
  // `false` once the session is ending: the message belongs to the next one.
  if (!session.sendMessage(text, { delivery })) pending.push(text);
});

const { undeliveredMessages } = await session.runSession({ stateManager });
// Taken but never delivered (it hit `maxTurns`, or parked waiting for input).
pending.unshift(...undeliveredMessages);
```

An interrupted call's activity is only told it was cancelled on its next
heartbeat, so it can still finish and write its response. The session does not
wait for it: it calls the `discardMessage` thread op on the call's assistant
id, which truncates from that id and makes the thread refuse the id from then
on, so a late write never lands. The turn is recorded in the action log as
`turn.end` with `outcome: "interrupted"`, and it still counts towards
`maxTurns`.

#### Stopping a session (`stop`)

`session.stop()` ends the session at the first safe point and parks it rather
than finishing it: the session exits `waiting_for_input`, so a later run can
continue the thread. Call it from the workflow's own update or signal handler.

- A model call already running is cancelled and its response discarded, as
  for `interrupt`, and no further model call starts. A stop that lands while
  the session is between turns is checked again right before the next model
  call, so it never costs one more call.
- Tool calls already running finish and keep their results. Calls the model
  asked for that have not started yet are skipped with `STOPPED_CALL_REASON`,
  before their `PreToolUse` hooks run. Every call of a turn passes that point
  before the first handler runs, so a handler that waits its turn behind
  another checks `session.isStopped()` again when it comes and returns
  `skipped: { reason }`, which the router records the same way.
- A final answer that had already arrived still ends the session `completed`,
  without asking `onBeforeComplete`.
- Subagents and tools at work in the background are waited for, as running
  calls are, before the session ends. `stop({ cancelBackground: true })`
  cancels them instead; nothing reports their results to the parked session.
- Messages still in the inbox are not delivered to a stopped session: they
  come back in `undeliveredMessages`, except those sent with
  `ownTurns: false`, which are dropped.
- `stop` returns `false` when it stopped nothing: once the session has stopped
  taking messages, and while an answer has ended and the messages queued
  behind it are being delivered, which the session then answers.

`stop` is not cancellation. A tool proxied to an activity with the default
`TRY_CANCEL` keeps running if its scope is cancelled, while the workflow
records no result for it; `stop` leaves running tools alone instead, so every
call keeps its result.

```typescript
let stopped = false;
const session = await createSession({
  // ...
  hooks: {
    onPreToolUse: () =>
      stopped ? { skip: true, reason: 'The person stopped the turn.' } : {},
  },
});
setHandler(stopUpdate, () => {
  stopped = session.stop();
});

const { exitReason } = await session.runSession({ stateManager });
// "waiting_for_input": a stop, or a tool that parked for input; `stopped` says which.
```

A conversation (`createConversation`) offers the same through its
`stopUpdate`: the update stops the session answering the message in hand,
cancelling its background work, and the messages still waiting are answered
next. A host that tells the model so asks `conversation.takeStopped()` as it
builds the next message: the flag is saved with the thread, so a later run
reads it too.

### Lifecycle Hooks

Add hooks for tool execution and session lifecycle. Three of them fire after a
tool call, and the name says when:

| hook                   | runs when                    | carries                                           |
| ---------------------- | ---------------------------- | ------------------------------------------------- |
| `onPostToolUseSuccess` | the handler returned         | `result`                                          |
| `onPostToolUseFailure` | the handler threw            | `error`, may suppress or supply `fallbackContent` |
| `onPostToolUse`        | the call settled, either way | `outcome`, `error?` — no result                   |

Reach for `onPostToolUse` only for work that has to happen whether or not the
call worked, such as re-reading state a half-finished handler may already have
changed. A call that a pre-hook skipped, that requested a rewind, or that was
cancelled never settles, so it reaches none of the three.

All three exist per-tool (on a tool's own `hooks`) and globally (on the session),
with the per-tool one running first. Subagents get the same shape under
`onPostExecutionSuccess` / `onExecutionFailure`.

Hooks are for reacting to events. To _record_ them for a live view, switch on
the [action log](#action-log) instead: the harness writes structured entries
for tool calls, turns and subagents itself, and a `describe` hook labels them.

```typescript
const session = await createSession({
  // ... other config
  hooks: {
    onPreToolUse: ({ toolCall }) => {
      console.log(`Executing ${toolCall.name}`);
      return {}; // Can return { skip: true } or { modifiedArgs: {...} }
    },
    onPostToolUseSuccess: ({ toolCall, result, durationMs }) => {
      console.log(`${toolCall.name} completed in ${durationMs}ms`);
      // Access stateManager here to update state based on results
    },
    onPostToolUseFailure: ({ toolCall, error }) => {
      return { fallbackContent: 'Tool failed, please try again' };
    },
    onPostToolUse: ({ toolCall, outcome }) => {
      // Runs either way, so there is no result to read
      console.log(`${toolCall.name} settled: ${outcome}`);
    },
    onSessionStart: ({ threadId, agentName }) => {
      console.log(`Session started: ${agentName}`);
    },
    onSessionEnd: ({ exitReason, turns }) => {
      console.log(`Session ended: ${exitReason} after ${turns} turns`);
    },
  },
});
```

`onBeforeComplete` runs when the model has answered without calling a tool,
just before the session completes. Return `{ continueWith: "..." }` to send that
message instead and keep going, for example to ask the agent to check its work.
Those extra turns count toward `maxTurns`.

A hook that throws fails the run. To decide otherwise, pass `onHookError`. It
receives the error and the hook's name and returns one of three decisions:

- `'fail'` keeps the default.
- `'ignore'` logs a warning and carries on.
- `'block'` skips the tool call, but only when the failing hook is
  `onPreToolUse`. On any other hook it acts like `'fail'`.

The Anthropic and OpenAI invokers also take `onPrepareRequest`. It sees the
whole request before it is sent and returns the one to send. For Anthropic that
is the system prompt, tools and messages, and the prompt cache is marked
afterwards. For OpenAI it is the instructions, tools and input.

### Structured final output

Give the session an `outputSchema` to have the final answer as typed data:

```typescript
const session = await createSession({
  // ... other config
  outputSchema: z.object({ passed: z.boolean(), reason: z.string() }),
});
const { output } = await session.runSession({ stateManager });
```

Where the provider supports it, the model is constrained to the schema:

- **Anthropic** sends it as `output_config.format`.
- **OpenAI** sends it as a strict `text.format`. The `null` that strict mode
  puts in optional fields is removed before the answer is checked.
- **Gemini** constrains the answer only when no tools are declared.

Every answer is then parsed as JSON and checked against the schema. One that
fails goes back to the model with what is wrong, up to `outputRetries` times
(2 by default). After that, the session fails with `llm.schema_invalid`. A valid
answer is returned as `output`.

### Subagents

Spawn child agents as Temporal child workflows. Use `defineSubagentWorkflow` to define the workflow with its metadata once, then `defineSubagent` to register it in the parent:

```typescript
// researcher.workflow.ts
import {
  createAgentStateManager,
  createSession,
  defineSubagentWorkflow,
  proxyRunAgent,
} from 'zeitlich/workflow';
import { proxyAnthropicThreadOps } from 'zeitlich/adapters/thread/anthropic/workflow';
import type Anthropic from '@anthropic-ai/sdk';

const runResearcherActivity = proxyRunAgent<Anthropic.Messages.Message>();

// Define the workflow — name, description (and optional resultSchema) live here
export const researcherWorkflow = defineSubagentWorkflow(
  {
    name: 'Researcher',
    description: 'Researches topics and gathers information',
  },
  async (prompt, sessionInput) => {
    const stateManager = createAgentStateManager({});

    const session = await createSession({
      ...sessionInput, // spreads agentName, thread, sandbox, sandboxShutdown
      systemPrompt: 'You are a researcher.',
      threadOps: proxyAnthropicThreadOps(), // auto-scoped to "Researcher"
      runAgent: runResearcherActivity,
      buildContextMessage: () => [{ type: 'text', text: prompt }],
    });

    const { finalMessage, threadId } = await session.runSession({
      stateManager,
    });
    return {
      toolResponse: finalMessage ? extractText(finalMessage) : 'No response',
      data: null,
      threadId,
    };
  },
);
```

In the parent workflow, register it with `defineSubagent` and pass it to `createSession`:

```typescript
// parent.workflow.ts
import { defineSubagent } from 'zeitlich/workflow';
import { researcherWorkflow } from './researcher.workflow';

// Metadata (name, description) comes from the workflow definition. Pass a
// second argument to override parent-specific config (thread, sandbox, hooks).
export const researcherSubagent = defineSubagent(researcherWorkflow, {
  thread: 'fork',
  sandbox: { source: 'own', continuation: 'fork' },
  hooks: {
    onPostExecutionSuccess: ({ result }) =>
      console.log('researcher done', result),
  },
});

const session = await createSession({
  // ... other config
  subagents: [researcherSubagent, codeReviewerSubagent],
});
```

When subagents are configured, the session exposes one named tool per subagent. Each named tool uses that agent's dedicated object schema, so required params stay required and `prompt` follows that agent's `requirePrompt`.

#### Background subagents

By default a subagent call blocks: the parent's turn does not finish until the
child reaches a terminal state. Set `subagentBackground: true` on `createSession`
to let the model launch subagents without waiting, keep taking turns, and pick up
the results later.

```typescript
const session = await createSession({
  // ... other config
  subagents: [researcherSubagent, codeReviewerSubagent],
  subagentBackground: true,
});
```

This adds an optional `background` field to every subagent's tool schema and
registers a companion `SubagentWait` tool. A background call returns immediately
with a task id:

```
Launched Researcher in the background as task Researcher-K3fd9Qa1. Its result
will arrive as a notification when it finishes, or call SubagentWait with
taskIds ["Researcher-K3fd9Qa1"] to wait for it.
```

The task id is the child's workflow id, so the same string identifies the run in
the model's context, the logs and the Temporal UI.

**Delivery.** A finished subagent reaches the model two ways:

- **Notification** — before the next model call, results that finished since the
  last one are appended to the thread as a `<subagent-notification>` block
  carrying the task id, agent name, description, status and result. Override the
  content with `buildSubagentNotification` when an adapter needs structured
  content. Nothing is delivered during a rewind retry: `runAgent` truncates the
  thread from the retried assistant message, so the results wait for the turn to
  commit.
- **`SubagentWait`** — blocks until the given `taskIds` finish, or until every
  running subagent finishes when called with none. A failed subagent comes back
  as a failed entry rather than failing the call, so one failure never hides its
  siblings' results. An unknown id is reported the same way. Asking for an id
  explicitly returns its result even if a notification already delivered it
  (flagged as such); a call with no ids skips what has already been delivered.

**The session waits for its subagents.** A turn that returns no tool calls while
background subagents are still running does not end the session: it waits for
them, delivers the results and takes another turn, so the model can act on what
came back. The turn already spent still counts, so `maxTurns` bounds this. The
same wait guards every other exit — `max_turns` and `waiting_for_input` included
— because a child that settles after the parent returned would strand the sandbox,
snapshot and browser bookkeeping the session drains on the way out. Each child is
bounded by its own `workflowRunTimeout` (1h by default). When a session fails or
is cancelled, outstanding children are cancelled instead, and whatever is still
running when the workflow closes is terminated by the default parent-close policy.
A cancelled child never hands its resources back, so any `*-until-parent-close`
sandbox or kept browser it had already reported through its readiness signal is
destroyed by the parent on its way out.

**Hook timing.** `onPreExecution` runs at launch as always. For a background
launch `onPostExecutionSuccess` and `onExecutionFailure` run when the child
finishes, with the original args (including `background: true`) and the turn the
launch happened in. Tool-level hooks (`onPostToolUseSuccess` and friends) observe
the launch call and its task id, not the child's result.

**Constraints.**

- `background` is a reserved key on the tool schema: a subagent whose
  `paramsSchema` declares it is rejected at registration, whether or not the
  session enables this feature.
- A subagent configured to _continue_ the parent's own thread cannot be launched
  in the background — the parent keeps writing to that thread while the child
  runs. Forking it (`thread: "fork"`) is fine.
- With `subagentBackground` off, each subagent tool's description and schema are
  byte-identical to a build without this feature, so an existing prompt cache is
  unaffected.

#### Sharing the prompt cache between subagents

Subagents launched in one turn start at the same moment, and a model cannot
read a prompt cache entry another request is still writing. Each of them then
writes what all of them open with: their tools, their system prompt and
whatever else their first requests share. `promptCacheLead` on the subagent's
registration sends one ahead:

```typescript
defineSubagent(unitWorker, {
  thread: 'new',
  promptCacheLead: { key: (args) => (args.fill ? 'fill' : 'report') },
});
```

- The first call of a kind starts at once. The others start once its first
  model response is back, when it ends, or after 45 seconds regardless.
- None waits while a subagent of the kind had a model response in the last
  four minutes, which is how long the cache is taken to stay warm.
- A call still waiting when its session is stopped is not started, and answers
  as a skipped call.
- Children whose tools or system prompt differ by call share nothing: `key`
  names the kind a call belongs to, and each kind is led apart.
- It applies to `thread: "new"` only: a fork opens with a thread of its own.
- The child tells its parent with the `childFirstModelResponse` signal, sent
  by `defineSubagentWorkflow` when the parent asked for it. A child written
  without it never reports, and the others start after the wait.

It pays where the children's first requests share a long cached prefix: a
cache point on the system prompt, or `promptCache.sharedOpening` on the
child's Anthropic invoker (below).

#### Background tools

Any tool handler can hand work to the session to finish after its call has
returned, through `runInBackground` on its router context:

```typescript
handler: async (args, context) => {
  const started = await startJob(args);
  const taskId = context.runInBackground?.({
    description: `Job ${started.id}`,
    run: () => awaitJob(started.id), // resolves to the text the model sees
  });
  return { toolResponse: `Started as background task ${taskId}.`, data: started };
},
```

The task id is `<toolName>-<toolCallId>`. The result is delivered the way a
background subagent's is: before the next model call, as a
`<background-task-notification>` block carrying the task id, tool,
description, status and result (a `run` that throws is reported as `failed`,
with its message). A turn that ends while work is still running waits for it
and takes another turn, and the work is cancelled when the session fails or is
cancelled. `run` executes in a scope created with the session, so a rewind
that cancels the tool batch does not cancel it. There is no wait tool: ending
the turn is how the model waits. `runInBackground` is absent when the router
is driven without a session.

#### Child workflow timeouts

Every subagent child workflow runs with a `workflowRunTimeout` of `1h` (exported as `DEFAULT_SUBAGENT_WORKFLOW_RUN_TIMEOUT`). This is a safety bound: without it, a child that fails to initialize or repeatedly fails workflow tasks is retried forever by Temporal and the parent's named-subagent tool call would hang indefinitely. With it, Temporal eventually terminates the child and the parent receives a structured `ChildWorkflowFailure` which the tool router surfaces to the LLM through the normal failure-hook pipeline (`onPostToolUseFailure`, per-subagent `onExecutionFailure`).

#### Search attributes

Every subagent child workflow inherits the parent's search attributes (`workflowInfo().searchAttributes`), so dashboards and queries can trace a child back to its parent.

#### Agent status search attribute

`agentStatus` is the one attribute that is **not** inherited: Temporal only ever sets it from inside the execution that owns it, via `upsertSearchAttributes`. `defineWorkflow` and `defineSubagentWorkflow` publish it on every exit path, so an execution is always visible to queries like `agentStatus = "FAILED"`:

| Outcome                                                                                                       | Published status                                          |
| ------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| Handler returns `status: "COMPLETED"` or `status: "FAILED"`                                                   | that status                                               |
| Session exited `COMPLETED`, `FAILED`, or `WAITING_FOR_INPUT`, and the handler did not return one of those two | the session status                                        |
| Session still `RUNNING`, or the handler returned with neither a session nor `COMPLETED` / `FAILED`            | `FAILED`                                                  |
| Handler threw                                                                                                 | `FAILED`, or `CANCELLED` when the error is a cancellation |

Return `status: "FAILED"` when the agent finished but produced no usable output — the session itself may well have completed. Return `status: "COMPLETED"` for a deliberate early success that never starts a session. The attribute must be registered as a `Keyword` on every namespace: `temporal operator search-attribute create --name agentStatus --type Keyword`.

#### Run-completion hook (`onRunComplete`)

Both `defineWorkflow` and `defineSubagentWorkflow` accept an `onRunComplete?: (run: AgentRunFacts) => Promise<void>` config field, awaited after the handler returns with the execution, named as the thread's lineage ledger and the sidecar's analysis name it (`AgentExecution`: `execution`, `workflowType`, `agentName`, `parent`, `root`, `groupRunId`, `groupRelation`), the last session's thread id/mode, agent status, exit reason and sidecar analysis, and the token usage of every session the handler ran (see [Token usage](#token-usage)). A session's `onSessionExit` hands that session's `SessionExit`, the same record before the sessions are folded together. It is not called when no session ran or the handler threw. Unlike `onSessionExit`, it fires exactly once per execution regardless of how many sessions ran inside it, which makes it the place to persist one row of bookkeeping per Temporal execution (e.g. an external run-history table) rather than a per-session hook.

### Skills

Zeitlich has first-class support for the [agentskills.io](https://agentskills.io) specification. Skills are reusable instruction sets that an agent can load on-demand via the built-in `ReadSkill` tool — progressive disclosure keeps token usage low while giving agents access to rich, domain-specific guidance.

#### Defining a Skill

Each skill is a `SKILL.md` file with YAML frontmatter:

```markdown
---
name: code-review
description: Review pull requests for correctness, style, and security issues
---

## Instructions

When reviewing code, follow these steps:

1. Read the diff with `Bash`
2. Search for related tests with `Grep`
3. ...
```

The frontmatter must carry `name` and `description`; other keys are ignored. Any other file in the skill's directory is a resource, which a skill carries in `resourceContents`, keyed by its path relative to the directory.

#### Loading Skills

Use `FileSystemSkillProvider` to load skills from a directory. It accepts any `SandboxFileSystem` implementation. `loadAll()` eagerly reads `SKILL.md` instructions **and** all resource file contents into each `Skill` object:

```typescript
import { FileSystemSkillProvider } from 'zeitlich';
import { E2bSandboxProvider } from 'zeitlich/adapters/sandbox/e2b';

const provider = new E2bSandboxProvider();
const { sandbox } = await provider.create({});

const skillProvider = new FileSystemSkillProvider(sandbox.fs, '/skills');
const skills = await skillProvider.loadAll();
// Each skill has: { name, description, instructions, resourceContents }
// resourceContents: { "resources/checklist.md": "...", ... }
```

**Loading from the local filesystem (activity-side):** Use `NodeFsSandboxFileSystem` to read skills from the worker's disk. This is the simplest option when skill files are bundled alongside your application code:

```typescript
import { NodeFsSandboxFileSystem, FileSystemSkillProvider } from 'zeitlich';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const fs = new NodeFsSandboxFileSystem(join(__dirname, 'skills'));
const skillProvider = new FileSystemSkillProvider(fs, '/');
const skills = await skillProvider.loadAll();
```

For lightweight discovery without reading file contents, use `listSkills()`:

```typescript
const metadata = await skillProvider.listSkills();
// SkillMetadata[] — name, description, location only
```

Where the text comes from somewhere else, such as a database, build each `Skill` with `parseSkillFile`:

```typescript
import { parseSkillFile, type Skill } from 'zeitlich/workflow';

function buildSkill(raw: string): Skill {
  const { frontmatter, body } = parseSkillFile(raw);
  return { ...frontmatter, instructions: body };
}
```

#### Passing Skills to a Session

Pass loaded skills to `createSession`. Zeitlich:

1. Registers a `ReadSkill` tool whose description lists all available skills — the agent discovers them through the tool definition and loads instructions on demand.
2. Makes `resourceContents` readable: a sandbox the session creates is seeded with them as `initialFiles`, and a virtual filesystem lists them in its tree.

```typescript
import { createSession } from 'zeitlich/workflow';

const session = await createSession({
  // ... other config
  skills, // Skill[]
});
```

The `ReadSkill` tool accepts a `skill_name` parameter (constrained to an enum of available names) and returns the full instruction body, with the paths of the skill's resources. The handler runs directly in the workflow — no activity needed.

#### Building Skills Manually

For advanced use cases, you can construct the tool and handler independently:

```typescript
import { createReadSkillTool, createReadSkillHandler } from 'zeitlich/workflow';

const tool = createReadSkillTool(skills); // ToolDefinition with enum schema
const handler = createReadSkillHandler(skills); // Returns skill instructions
```

### Thread & Sandbox Lifecycle

Every session has a **thread** (conversation history) and an optional **sandbox** (filesystem environment). Both are configured with explicit lifecycle types that control how they are initialized and torn down.

#### Thread Initialization (`ThreadInit`)

The `thread` field on `SessionConfig` (and `WorkflowInput`) accepts one of three modes:

| Mode                             | Description                                                                                                                                                      |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{ mode: "new" }`                | Start a fresh thread (default). Optionally pass `threadId` to choose the ID.                                                                                     |
| `{ mode: "fork", threadId }`     | Copy all messages from an existing thread into a new one and continue there. The original is never mutated. Optionally pass `forkThreadId` to choose the new ID. |
| `{ mode: "continue", threadId }` | Append directly to an existing thread in-place.                                                                                                                  |

```typescript
import { createSession } from 'zeitlich/workflow';

// First run — fresh thread
const session = await createSession({
  thread: { mode: 'new' },
  // ... other config
});

// Later — fork the previous conversation
const resumedSession = await createSession({
  thread: { mode: 'fork', threadId: savedThreadId },
  // ... other config
});

// Or append directly to the existing thread
const continuedSession = await createSession({
  thread: { mode: 'continue', threadId: savedThreadId },
  // ... other config
});
```

`getShortId()` produces compact, workflow-deterministic IDs (~12 base-62 chars) that are more token-efficient than UUIDs. A session mints them for new and forked threads unless its `threadRegistry` supplies `newThreadId`; the registry's `onThreadOpen` is awaited before the session first writes its thread.

#### Which Adapter Wrote a Thread

Messages are stored in an adapter-specific envelope, so only the adapter that created a thread can read it back — a thread's adapter is fixed for its lifetime. Every adapter records its `ADAPTER_ID` in the thread's meta key on `initialize()`, and the tiered manager carries that marker through the cold tier, so a deployment that can pick between adapters can look up which one a thread needs before choosing:

```typescript
import { resolveThreadAdapter } from 'zeitlich';
import { ANTHROPIC_ADAPTER_ID } from 'zeitlich/adapters/thread';

// In an activity — reads the hot tier, falls back to the cold archive.
const adapter = await resolveThreadAdapter({
  redis,
  threadKey,
  threadId,
  coldStore, // optional
});

const threadOps =
  adapter === ANTHROPIC_ADAPTER_ID ? anthropicOps : langChainOps;
```

`resolveThreadAdapter` returns `null` when the adapter cannot be determined — the thread does not exist, or it was written before adapters recorded their id (its meta key holds the legacy `LEGACY_META_MARKER` placeholder). Treat `null` as "whichever adapter this deployment used historically", not as an error. Forks inherit the source thread's adapter.

#### Saving thread state

A session's saves send only what differs from the slice already stored for its thread (`PersistedThreadStateChanges`), and the store applies them to its copy. Every Temporal payload is size-limited, and the slice grows with the run while most of it is already stored. The session knows what the store holds from the slice it loaded and from each save that succeeded (`markStored`, `preparePersist`). A custom value or the file notices change by item when they are arrays and the store still holds the array the change was made against. When another writer has rewritten one meanwhile, such as a subagent that continued the thread, the store refuses the save and the session sends that value whole. The action log sends only new entries, and request prefixes only new ones. Loads leave out what the session never reads back: `continue` and `fork` skip `requestPrefixes`, and `fork` skips the action log (`LoadThreadStateOptions.omit`). The whole slice still loads as one payload otherwise, so custom state is bounded by Temporal's payload limit on `continue` and `fork`.

#### Tiered Thread Storage (Redis hot + pluggable cold)

By default every thread lives in Redis with a 90-day TTL — both messages and the persisted state slice. For long-lived agents, that ties up hot memory for inactive conversations and ties durability to your Redis retention. Zeitlich's tiered storage moves cold threads to a durable archive (S3, R2, GCS, …) while keeping Redis as the hot tier only for the duration of a workflow run.

| Tier | Backend                     | Lifetime                                               |
| ---- | --------------------------- | ------------------------------------------------------ |
| Hot  | Redis                       | Only while a workflow run is active (configurable TTL) |
| Cold | Pluggable `ColdThreadStore` | Durable across runs                                    |

The session wiring is fully automatic:

- On entry — `mode: "continue"` and `mode: "fork"` call `hydrateThread`, which restores the latest cold-tier snapshot into Redis if Redis is cold. Idempotent (safe for Temporal activity retries).
- In `finally{}` — every exit path calls `flushThread` after `saveThreadState`, which writes the current Redis contents to the cold tier and (by default) deletes the Redis keys. A near-immediate `continue` re-hydrates in a single cold-tier read.

##### Wiring a cold store

The built-in S3 store archives each thread as one object, gzipped unless you say otherwise:

```typescript
import { S3Client } from '@aws-sdk/client-s3';
import { createS3ColdStore } from 'zeitlich';

const coldStore = createS3ColdStore({
  s3: new S3Client({ region: 'us-east-1' }),
  bucket: 'my-threads',
  prefix: 'prod/threads',
});
```

```typescript
import { createAnthropicAdapter } from 'zeitlich/adapters/thread/anthropic';

const adapter = createAnthropicAdapter({
  redis,
  coldStore, // any ColdThreadStore — see "Custom backends" below
  // Recommended: drop the Redis TTL to a small window when cold tiering
  // is enabled. The cold tier is the source of truth.
  ttlSeconds: 60 * 60 * 24, // 24h
});
```

That's the only change required — `createSession`, all `ThreadInit` modes, and every adapter activity are already wired for the lifecycle. When `coldStore` is omitted, the adapter behaves identically to the Redis-only baseline.

##### Thread lineage

Every session writes a **lineage ledger** into the thread's persisted state (`PersistedThreadState.lineage`): one entry per Temporal execution that wrote the thread, with how it opened it (`new`, `continue`, `fork`), its parent and root execution as `workflowInfo()` reports them, when it started and ended, how it exited, how many sessions it ran, and the range of assistant message ids it produced. A forked thread starts a fresh ledger that points at its `source`. The ledger travels with the snapshot into the cold tier, so it outlives the namespace's retention, and it is what [run groups](#inspecting-a-run-group) are built from. Execution handles are held to open them with the Temporal client, never parsed: a host picks workflow ids as it likes. The ledger keeps the last `MAX_LINEAGE_WRITERS` (200) writers and counts the rest in `dropped`. Saving a thread's state merges its ledger with the one stored when both describe the same thread (`mergeLineage`, `sameLineage`): a subagent that continues its parent's thread records itself while the parent waits, and the parent's own save at exit keeps that entry. A fork's first save replaces the ledger its copied state carried from the source. Each writer also names, by fingerprint, the system prompt and tool definitions its latest committed turn was sent with (`requestPrefix`); the prefixes sit once each in `PersistedThreadState.requestPrefixes`, are merged with the ledger on save, and are dropped with the last writer that names them. The agent never reads them back: they are there so the thread can be sent again as it was sent, once the execution is gone (see the sidecar's [After the run](#the-sidecar-analyser)).

Each writer also records the run group it joined: `groupRunId`, the run id of the execution that opened the group, and `groupRelation` (`group-root`, `child`, `fork` or `continuation`). `resolveRunGroup` decides it when the session starts. An execution joins the group its starter passed down. Otherwise it joins the group of the thread it forks or continues, so a fork by a top-level execution stays in its source's group. Failing both, it joins the root of its Temporal tree, or opens a group of its own. A starter that is not an agent, such as a plain workflow wrapping one, passes `lineage: { group: 'new' }` in the workflow input: the execution then skips its Temporal tree and opens a group of its own, or joins the group of the thread it continues. A host passes the group down by naming a registered Keyword search attribute as `groupSearchAttribute`. The session then sets that attribute to the group's id, and every execution it starts inherits it. The same attribute finds a group's members in visibility. `onRunComplete` reports both fields.

##### Anthropic prompt caching

The Anthropic model invoker enables 5-minute ephemeral prompt caching by default. Before each `messages.stream()` call, it adds an explicit block-level `cache_control: { type: "ephemeral", ttl: "5m" }` marker to the last cacheable message content block. Zeitlich intentionally uses the block-level shape instead of Anthropic's top-level automatic cache-control parameter so the same request body works across every Claude route, including Anthropic-on-Bedrock and Anthropic-on-Vertex.

```typescript
const invoker = createAnthropicModelInvoker({
  redis,
  client: anthropic,
  model: SONNET,
  // Optional: 5m is the default; set explicitly if you prefer clarity.
  promptCache: { ttl: '5m' },
});

// Disable if a model/provider route does not support prompt caching.
const uncachedInvoker = createAnthropicModelInvoker({
  redis,
  client: anthropic,
  model: SONNET,
  promptCache: false,
});
```

For threads that open alike, such as subagents that each get the same context followed by their own brief, `promptCache.sharedOpening` adds a marker before the last block of the first message. Every such thread then reads the tools, the system prompt and the blocks ahead of that one from one cache entry. Whatever differs between the threads has to be in that last block or after it, tool descriptions included.

A session that sends subagents or tools to the background may wait on them for longer than the default 5 minute TTL, and its next request then writes the whole thread again. `promptCache.ttlWhileBackgroundPending: '1h'` writes the thread at the 1 hour TTL in the requests made while such work is running, which the session marks with `backgroundPending` on the `runAgent` call. Only what each of those requests adds is written at the higher price. The provider refuses a 1 hour marker after a 5 minute one, so the option has no effect unless every marker ahead of the thread's (the system prompt's cache point, for one) is a 1 hour marker too. It does not cover a subagent the model waits on inside its tool call: the request before it was made with nothing running.

If you already provide your own `cache_control` markers, Zeitlich preserves them and skips its automatic marker when the request already has the provider maximum of four cache breakpoints.

##### Custom backends

`ColdThreadStore` is intentionally minimal:

```typescript
interface ColdThreadStore {
  read(threadKey: string, threadId: string): Promise<ThreadSnapshot | null>;
  write(
    threadKey: string,
    threadId: string,
    snapshot: ThreadSnapshot,
  ): Promise<void>;
  delete(threadKey: string, threadId: string): Promise<void>;
}
```

Any backend that can satisfy these three calls — Cloudflare R2, Google Cloud Storage, Postgres, the local filesystem — can plug into the same tiered manager. `ThreadSnapshot` is one JSON-friendly blob per thread; round-trip it however you like.

##### Trade-offs

- **Cold writes are session-boundary only.** No per-append S3 traffic. Long-running sessions are durable via Temporal workflow history + Redis TTL.
- **Single-writer assumed.** Two sessions started simultaneously on the same `threadId` would race on flush. Use distinct `threadId`s or coordinate at a layer above zeitlich.
- **`deleteHot: true` by default on flush.** Memory drops immediately; the next continue re-hydrates in one `GetObject`. Override per-call via the tiered manager if you want to keep the hot tier warm.
- **`mode: "new"` overwrites the cold archive for that `threadId`.** A session entered with `mode: "new"` skips `hydrateThread`; on exit `flushThread` writes the fresh snapshot back, silently replacing any prior cold-tier blob at the same `(threadKey, threadId)`. To resume a thread, use `mode: "continue"` or `mode: "fork"` — passing a previously-used `threadId` with `mode: "new"` is destructive by design.

##### Activity timeouts

`hydrateThread` and `flushThread` automatically get `startToCloseTimeout: "60s"` and `heartbeatTimeout: "15s"`. The S3 store heartbeats per upload part and per response chunk, so a stalled read or write trips `heartbeatTimeout` (15s) rather than waiting out `startToCloseTimeout` (60s). The Redis-only ops keep the tight `10s` baseline.

To override an individual op without inflating the rest:

```typescript
const threadOps = proxyGoogleGenAiThreadOps(undefined, {
  defaults: { startToCloseTimeout: '5s' }, // applied to every op
  perOp: {
    flushThread: { startToCloseTimeout: '180s' }, // overlays cold-tier defaults; heartbeatTimeout still inherited
  },
});
```

`perOp[op]` is layered shallow-rightmost over `defaults` and the built-in cold-tier overlays for `hydrateThread` / `flushThread` — so a partial override only replaces the fields you specify. A bare `ActivityOptions` object is also accepted and treated as `{ defaults: <that object> }`, with the cold-tier overlay still applied on top — to raise the cold-tier ceiling above `60s`, use `perOp.flushThread` / `perOp.hydrateThread`.

#### Sandbox Initialization (`SandboxInit`)

The `sandbox` field controls how a sandbox is created or reused:

| Mode                                  | Description                                                                                                     |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `{ mode: "new" }`                     | Create a fresh sandbox (default when `sandboxOps` is provided).                                                 |
| `{ mode: "continue", sandboxId }`     | Take ownership of an existing sandbox (paused or running). Paused sandboxes are automatically resumed.          |
| `{ mode: "fork", sandboxId }`         | Fork from an existing sandbox. A new sandbox is created and owned by this session.                              |
| `{ mode: "from-snapshot", snapshot }` | Restore a fresh sandbox from a previously captured `SandboxSnapshot`. The new sandbox is owned by this session. |
| `{ mode: "inherit", sandboxId }`      | Use a sandbox owned by someone else (e.g. a parent agent). Shutdown policy is ignored.                          |
| `{ mode: "lazy" }`                    | As `"new"`, but created by the first tool call that needs it. It takes no base snapshot.                        |

A tool says how it meets the sandbox with `sandbox`: `"start"` needs it, and with `{ mode: "lazy" }` starts it before the call; `"ordered"` changes files the sandbox mirrors, so it runs in turn with the session's other ordered calls and with a lazy start. Any other call runs at once, with a lazy sandbox only if one has started. A lazy start that fails is logged, the call runs without a `sandboxId`, and a later call tries again. A lazy session's result has `sandboxId` only when a call started one.

#### Syncing sandbox files (`virtualFs.syncSandbox`)

`virtualFs.syncSandbox` stores the files the agent's commands made in its sandbox as the session ends, on every exit, before the thread's state is saved. It runs an activity made with `createSandboxSyncActivity`, which lists what changed since the sandbox was staged (`markSandboxStaged`), stores each file in the folders its arguments name through the host's `store`, and names those it left. What it stored counts as the model's own writes, so no file notice repeats them. The files it left go to `virtualFs.fileChanges`, whose next notice names those the model was not told of, as `formatUnsynced` words them; a fork cut before the sync drops them. A tool that stores a file and copies it into the sandbox uses `copyStoredIntoSandbox` (or `markStoredInSandbox` for a file already there), so the sync skips it until a command changes it.

#### Sandbox Shutdown (`SandboxShutdown`)

The `sandboxShutdown` field controls what happens to the sandbox when the session exits:

| Value        | Description                                                                                                                                                            |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `"destroy"`  | Tear down the sandbox entirely (default).                                                                                                                              |
| `"pause"`    | Pause the sandbox so it can be resumed later.                                                                                                                          |
| `"keep"`     | Leave the sandbox running (no-op on exit).                                                                                                                             |
| `"snapshot"` | Capture a snapshot, then destroy the sandbox. The snapshot is surfaced on the session result as `snapshot` (plus `baseSnapshot` when the sandbox was freshly created). |

A destroy that fails is logged and the session still returns its result. A session that fails before its first turn destroys the sandbox it started, as one that fails later does.

Subagents also support two additional shutdown modes:

- `"pause-until-parent-close"` — pause on exit, then wait for the parent workflow to signal when to destroy it.
- `"keep-until-parent-close"` — leave the sandbox running on exit, then wait for the parent workflow to signal when to destroy it.

#### Subagent Thread & Sandbox Config

Subagents configure thread and sandbox strategies via `defineSubagent`:

```typescript
import { defineSubagent } from 'zeitlich/workflow';
import { researcherWorkflow } from './researcher.workflow';

// Fresh thread each time, no sandbox (defaults)
export const researcherSubagent = defineSubagent(researcherWorkflow);

// Allow the parent to continue a previous conversation via fork
export const researcherSubagent = defineSubagent(researcherWorkflow, {
  thread: 'fork',
});

// Own sandbox with pause-on-exit
export const researcherSubagent = defineSubagent(researcherWorkflow, {
  thread: 'fork',
  sandbox: { source: 'own', continuation: 'fork', shutdown: 'pause' },
});

// Inherit the parent's sandbox
export const researcherSubagent = defineSubagent(researcherWorkflow, {
  sandbox: { source: 'inherit', continuation: 'continue' },
});

// Own sandbox created once, reused across calls
export const codeRunnerSubagent = defineSubagent(codeRunnerWorkflow, {
  sandbox: { source: 'own', init: 'once', continuation: 'continue' },
});
```

##### Snapshot-driven continuation (adapters with `snapshot` + `restore` + `fork` caps)

`continuation: "snapshot"` avoids keeping a sandbox paused between invocations. Instead, each call boots a fresh sandbox from a stored snapshot, captures a new snapshot on exit, and destroys the sandbox inline:

```typescript
export const analystSubagent = defineSubagent(analystWorkflow, {
  thread: 'fork',
  sandbox: { source: 'own', init: 'once', continuation: 'snapshot' },
});
```

How it works:

- **First call** for a thread: session creates a fresh sandbox, snapshots it right after `createSandbox` returns, post-create hooks included (the **base snapshot**, kept per-agent with `init: "once"`), runs the agent, snapshots again on exit (the **thread snapshot**), and destroys the sandbox.
- **Same-thread follow-up**: session restores the thread's latest snapshot into a new sandbox, runs, snapshots on exit, destroys.
- **New thread, same agent** (`init: "once"`): session restores from the base snapshot, skipping the post-create bootstrap.
- `thread: "fork"` preserves the source thread's snapshot (the fork writes to a new key) so the source can still be continued later.

Snapshots are deleted by the **parent**, when its session exits, through each snapshot-producing subagent's `sandbox.proxy`. The proxy factory is invoked once per subagent with `scope = agentName`, so it resolves to the same activities the child used, and the parent needs no `sandboxOps` of its own for that provider.

Trade-off: cleanup is deferred to parent close (no eager GC of superseded thread snapshots). Extra cost is a few snapshot IDs held for the parent's lifetime — much cheaper than keeping sandboxes paused. Requires an adapter that implements the `snapshot`, `restore`, and `fork` capabilities. The in-memory adapter treats snapshots as opaque caller-held data (delete is a no-op); E2B supports all three; Daytona, which has no snapshot primitive, throws `SandboxNotSupportedError` for snapshot operations.

The `thread` field accepts `"new"` (default), `"fork"` or `"continue"`. With the last two, the parent agent can pass a `threadId` in a later call to resume that conversation: `"fork"` in a copy of the thread, `"continue"` in the thread itself. The subagent returns its `threadId` in the response (surfaced as `[Thread ID: ...]`), which the parent can use for continuation.

The `newThreadSource` field controls what to do when the parent's tool call omits `threadId`. It accepts `"new"` (default — start a fresh thread) or `"from-parent"` (fork the parent agent's own thread). Useful when you want a subagent that inherits the parent's conversation state by default without requiring the LLM to explicitly thread the id through:

```typescript
export const researcherSubagent = defineSubagent(researcherWorkflow, {
  thread: 'fork',
  newThreadSource: 'from-parent', // no threadId → fork the parent's thread
});
```

An explicit `threadId` from the parent's tool call always wins; `newThreadSource` only applies when none is provided. The field has no effect with `thread: "new"`.

#### Agent-specific params (`paramsSchema`)

A subagent that needs structured input beyond the prompt declares a `paramsSchema` on its definition. Its fields are merged into that agent's named tool schema as top-level args, validated at tool-call parse time, and forwarded to the child as one `params` object.

Declaring one also types the body's `sessionInput.params` as the schema's inferred shape, and drops the `?` — so read the fields directly rather than re-parsing:

```typescript
export const imageAnalystWorkflow = defineSubagentWorkflow(
  {
    name: "ImageAnalyst",
    description: "Reasons over one image at full resolution",
    paramsSchema: z.object({ filePath: z.string() }),
  },
  async (prompt, sessionInput) => {
    const image = await loadImage(sessionInput.params.filePath); // string
    ...
  },
);
```

That type is backed by a check, not asserted: `defineSubagentWorkflow` parses the incoming params against the same schema before calling the body, and a child whose params don't match fails with a non-retryable `ApplicationFailure` instead of handing the body an `undefined`. Anything spawning the child directly — an eval wrapper calling `executeChild`, say — therefore has to pass `params` just as the named tool would.

Because the schema is applied on both sides of the workflow boundary, keep it a plain validator: a `transform` whose output no longer satisfies its own input would pass on the parent and fail on the child.

#### Requiring or omitting the prompt per subagent

Each named subagent tool requires a `prompt` by default. `requirePrompt` is a per-subagent toggle: leave it unset (or `true`) to keep the prompt required, and set it to `false` on the specific subagents that get their task from `paramsSchema`, context, or a forked parent thread — the field then disappears from that agent's tool schema, so the model can't write a prompt that nothing reads:

```typescript
export const sheetsWorkflow = defineSubagentWorkflow(
  {
    name: "Sheets",
    description: "Reads spreadsheet cells by path",
    paramsSchema: z.object({ filePaths: z.array(z.string()).min(1) }),
    requirePrompt: false,
  },
  async (prompt, sessionInput) => {
    // `prompt` is `string | undefined` when the parent omits it
    ...
  },
);

// Or override at registration time
export const sheets = defineSubagent(sheetsWorkflow, {
  requirePrompt: false,
});
```

On each named tool, `prompt` is a required `z.string()`, or absent from the schema when that agent sets `requirePrompt: false`. The child workflow receives `string` when prompt is required and `string | undefined` when `requirePrompt` is `false`.

When `newThreadSource: "from-parent"` triggers a fork, the parent is mid-tool-call: its assistant message containing the named-subagent `tool_use` has been persisted, but the matching `tool_result` hasn't (the subagent is what will produce it). A verbatim fork would leave that orphan `tool_use` at the tail of the child thread — which most model APIs reject on the next call with "unmatched tool_use". The framework handles this automatically: the child session truncates the parent's last assistant message from the forked thread before the first model invocation, so the child sees a well-formed history. No user action is required.

The `sandbox` field accepts `"none"` (default) or an object with `source`, `continuation`, and optional `init`/`shutdown` fields:

- `source: "inherit"` — use the parent's sandbox. `continuation: "continue"` shares it directly; `"fork"` forks from it on every call.
- `source: "own"` — the child gets its own sandbox. `init: "per-call"` (default) creates fresh each call; `init: "once"` creates on the first call and stores it for subsequent calls. `continuation` controls whether subsequent calls reuse (`"continue"`) or fork from (`"fork"`) the stored sandbox.

The subagent workflow receives lifecycle fields via `sessionInput`:

```typescript
export const researcherWorkflow = defineSubagentWorkflow(
  {
    name: 'Researcher',
    description: 'Researches topics and gathers information',
  },
  async (prompt, sessionInput) => {
    const session = await createSession({
      ...sessionInput, // spreads agentName, thread, sandbox, sandboxShutdown
      threadOps: proxyAnthropicThreadOps(),
      // ... other config
    });

    const { threadId, finalMessage } = await session.runSession({
      stateManager,
    });
    return { toolResponse: extractText(finalMessage), data: null, threadId };
  },
);
```

#### Forking a main workflow into a subagent (`defineForkedSubagentWorkflow`)

Sometimes the subagent you want _is_ the main agent — same tools, same subagents, same logic — just spawned under a different Temporal workflow name with the caller's own thread forked in. Building that by hand means bridging two incompatible shapes: a main body is `(input, sessionInput: WorkflowSessionInput) => Promise<TResult>`, while a subagent body is `(prompt, sessionInput: SubagentSessionInput, context) => Promise<{ toolResponse, data }>`. `defineForkedSubagentWorkflow` does the bridging so you don't have to duplicate the body:

```typescript
import {
  defineForkedSubagentWorkflow,
  defineSubagent,
} from 'zeitlich/workflow';
import { z } from 'zod';
import { reviewAgentWorkflow } from './review-agent-workflow';

// Reuses reviewAgentWorkflow's own body — same tools, same subagents —
// under a new Temporal workflow name, forking the caller's thread by default.
export const reviewSubsetAgent = defineForkedSubagentWorkflow(
  {
    name: 'ReviewSubsetAgent', // distinct Temporal workflow type
    description: 'Finish the review of one subset.',
    paramsSchema: z.object({ subSet: z.string() }),
    resultSchema: z.string(),
    // defaults: thread: "fork", newThreadSource: "from-parent", maxDepth: 1
    buildInput: ({ prompt, params, context }) => ({
      ...context,
      prompt,
      subSet: params.subSet,
    }),
    toResult: ({ result }) => ({
      toolResponse: result.summary,
      data: result.summary,
    }),
  },
  reviewAgentWorkflow, // the existing main body, unchanged
);

// Registered exactly like any other subagent — thread/newThreadSource/maxDepth
// come from the definition, so only what's parent-specific needs configuring.
export const reviewSubsetSubagent = defineSubagent(reviewSubsetAgent, {
  context: { reviewId, reviewRunId },
});
```

`buildInput` adapts the named-subagent tool call (`prompt`, validated `params` — typed from `paramsSchema`, not read untyped off `sessionInput.params` — and resolved `context`) into the main body's own input type. `toResult` maps the main body's return value into the tool response; it's optional when there's no `resultSchema` (defaults to stringifying the result with `data: null`) and required once a `resultSchema` is declared.

**Typing `context`.** Nothing else in the config mentions the context type, so it falls back to `Record<string, unknown>` and every field reads as `unknown`. Annotate `buildInput`'s parameter with the exported `ForkedSubagentArgs` to give the inference a site. The annotation has to name the params schema, so hoist it out of the config:

```typescript
import { defineForkedSubagentWorkflow } from 'zeitlich/workflow';
import type { ForkedSubagentArgs } from 'zeitlich/workflow';
import { z } from 'zod';

const reviewSubsetParams = z.object({ subSet: z.string() });

interface ReviewSubsetContext extends Record<string, unknown> {
  reviewId: string;
  reviewRunId: string;
}

export const reviewSubsetAgent = defineForkedSubagentWorkflow(
  {
    name: 'ReviewSubsetAgent',
    description: 'Finish the review of one subset.',
    paramsSchema: reviewSubsetParams,
    buildInput: ({
      prompt,
      context,
    }: ForkedSubagentArgs<typeof reviewSubsetParams, ReviewSubsetContext>) => ({
      ...context, // typed, so it satisfies the body's own input type
      prompt,
    }),
  },
  reviewAgentWorkflow,
);
```

**Recursion guard.** A forked child re-runs the very same body, so it re-registers the very same subagent — without a bound, a session could keep forking into "itself" forever. `defineForkedSubagentWorkflow` tracks depth via a `forkDepths` map keyed by agent name (threaded transparently through `SubagentWorkflowInput` → `SubagentSessionInput` → `WorkflowSessionInput` → back into `SessionConfig`/`RouterContext`, so an ordinary body never has to touch it) and enforces each subagent's own `maxDepth` (default `1`) against its own entry in that map at subagent _registration_. Keying by name — rather than one scalar for "how many subagent hops deep are we" — means reaching one self-forking agent's limit never disables an unrelated subagent, including a _different_ self-forking one registered alongside it. A session that's already reached the limit for a given name never even offers that tool to the model — a hallucinated call falls through to the standard "Unknown subagent" error, not another fork:

```mermaid
flowchart LR
  Main["Main agent, forkDepths {}"] -->|"Named tool: ReviewSubsetAgent"| Fork["Same body as ReviewSubsetAgent, forkDepths { ReviewSubsetAgent: 1 }"]
  Fork -->|"maxDepth 1 reached for ReviewSubsetAgent: dropped from named tools"| Blocked["No grandchild"]
```

Override the default via `defineForkedSubagentWorkflow({ ..., maxDepth: 2 }, fn)` for deeper self-forking, or via `defineSubagent(def, { maxDepth: 2 })` per-registration (an explicit override always wins over the definition's own default — same as `thread` / `newThreadSource`).

**Keeping the prompt cacheable (`maxDepthMessage`).** Dropping the subagent removes its named tool, so the forked session's prompt prefix no longer matches the parent's it was forked from and the model re-reads the whole thing instead of hitting the cache. Set `maxDepthMessage` to enforce the bound at call time instead: the named tool stays byte-for-byte, and a call past the depth limit is answered with that string without spawning a child (and without running the subagent's own hooks, since no run happened). Word it so the model doesn't retry:

```typescript
export const reviewSubsetAgent = defineForkedSubagentWorkflow(
  {
    name: 'ReviewSubsetAgent',
    description: 'Finish the review of one subset.',
    maxDepthMessage: 'Only available to the main agent.',
    buildInput: ({ prompt }) => ({ prompt }),
  },
  reviewAgentWorkflow,
);
```

Also available per-registration as `defineSubagent(def, { maxDepthMessage: "..." })`.

**Two things a new agent name still costs** — neither can be automated by the helper, since both live outside `zeitlich`:

1. **Worker registration.** Temporal resolves child workflows by their function/type name, so the new name (`"ReviewSubsetAgent"` above) needs its own export from the worker's workflows barrel, even though it points at the same underlying function.
2. **Activity scope.** If the reused body scopes any of its own activities by agent name (e.g. `createActivities("ReviewAgent")`), it needs a second registration under the new name (`createActivities("ReviewSubsetAgent")`) so the forked run's activities resolve correctly.

**A reusable body must read its name from `sessionConfig.agentName`, not hardcode it.** Since the whole point is running the same body under two different names, anything the body does that's keyed by agent name (observability hooks, session logging, activity scoping) needs to come from the session config it's handed, not a literal string baked into the function.

### Filesystem Utilities

`toTree` generates a file tree string from a `SandboxFileSystem` instance:

```typescript
import { toTree } from 'zeitlich';

// In activities - generate a file tree string for agent context
export const createActivities = ({ redis, client }) => ({
  generateFileTreeActivity: async (sandboxId: string) => {
    const sandbox = await sandboxManager.getSandbox(sandboxId);
    return toTree(sandbox.fs);
  },
  // ...
});
```

Use the tree in `buildContextMessage` to give the agent filesystem awareness:

```typescript
// In workflow
const fileTree = await generateFileTreeActivity();

const session = await createSession({
  // ... other config
  buildContextMessage: () => [
    { type: 'text', text: `Files in the filesystem: ${fileTree}` },
    { type: 'text', text: prompt },
  ],
});
```

For file operations, use the built-in tool handlers, or your own, wrapped with `withSandbox` so they receive the session's sandbox:

```typescript
import {
  bashHandler,
  editHandler,
  globHandler,
  SandboxManager,
  withSandbox,
} from 'zeitlich';

const sandboxManager = new SandboxManager(provider);

export const createActivities = ({ redis, client }) => ({
  // scope auto-prepends the provider id (e.g. "e2b", "daytona", "virtual")
  ...sandboxManager.createActivities('MyAgentWorkflow'),
  globHandlerActivity: withSandbox(sandboxManager, globHandler),
  editHandlerActivity: withSandbox(sandboxManager, editHandler),
  bashHandlerActivity: withSandbox(sandboxManager, bashHandler),
});
```

#### Wiring the virtual filesystem

A virtual filesystem serves the agent's files from the host's own store through a
`FileResolver`. The workflow resolves the tree; tool activities read and write
through the resolver over that tree.

```typescript
// Workflow
const stateManager = createAgentStateManager<MyState, MyMeta>({ initialState });
const session = await createSession({
  // ...
  virtualFs: { ops: proxyVirtualFsOps<MyCtx, MyMeta>('View'), ctx },
});
await session.runSession({ stateManager });
stateManager.getFileTree(); // FileEntry<MyMeta>[], refreshed by `refreshFileTree`

// Worker
const viewFs = bindVirtualFs(client.workflow, resolver);
return {
  ...viewFs.activities('View'),
  handleReadFileToolResult: viewFs.wrap(async (args, { virtualFs }) => ({
    toolResponse: await virtualFs.readFile(args.path),
    data: null,
  })),
  // An activity that is not a tool handler: `await viewFs.resolve()`.
};
```

The tree lives in its own slot of the state manager, typed by its second type
argument, and is never persisted with the thread: each run resolves it again.
An activity bound with `bindVirtualFs` for a workflow whose session has no
`virtualFs` fails as a defect.

#### Telling the agent about virtual-fs files (`fileChanges`)

With `virtualFs.fileChanges`, the session tells the model which files it has and what changed, instead of each agent inlining a tree in `buildContextMessage`. A change is the tree as it is against what the model knows, and the model knows a file in two ways: a notice told it, or it wrote the file itself (see [the model's own writes](#the-models-own-writes)). Its own writes are never told back to it.

- **New thread:** the first message is prefixed with the tree (`formatVirtualFileTree` in `<available_files>` by default).
- **Continued or forked thread:** the first message is prefixed with what changed since the thread last saw the files. Every notice is persisted with the thread slice (`fileNotices`), keyed by the message that carried it. When an adapter's `onForkPrepareThread` cuts messages from a fork, `forkThread` reports the ids that survived, and whatever the cut notices told is told again.
- **During the run:** changes found by a refresh are prepended to the next tool result or user message (`<file_changes>` by default). Changes are matched by entry id and reported as added, removed, modified or moved. A file is modified when its `version` differs, or, unless both snapshots carry one, its `mtime` or `size`. The tree is refreshed before a batch's results are appended, so the batch's own changes land on its first result (parallel) or its last result (sequential). A batch whose last result is not appended by the workflow (a rewind, or `withAutoAppend`) leaves them for the next message.

```typescript
const session = await createSession({
  // ...
  virtualFs: {
    ops,
    ctx,
    fileChanges: {
      mode: 'auto', // default; or "manual"
      // Optional; defaults wrap formatVirtualFileTree / formatFileTreeChanges.
      formatFileTree: (entries) =>
        formatVirtualFileTree(entries, { label: (e) => e.metadata.note }),
      formatChanges: (changes) => formatFileTreeChanges(changes),
      skip: (entry) => entry.metadata.hidden === true,
    },
  },
});
```

In `manual` mode, changes are only told when something asks: a tool registered with `notifyFileChanges` (same shape as `refreshFileTree`), a subagent with `notifyFileChanges: true`, or `session.notifyFileChanges()`. The notice then covers every change since the model was last told. `initial: "tree"` always opens with the full tree, and `initial: "none"` opens with nothing.

Adapter `wrapHandler` saves ordinary tool results inside the activity by default. When file changes are enabled, it defers saving so the workflow can attach the notice. Explicit large-response `withAutoAppend` wrappers still save without a prefix, so their changes wait for the next message.

#### Memory (`memory`)

With `memory`, the session shows the model a set of index files it keeps across runs, such as rules learned from earlier corrections. zeitlich holds no storage: the worker loads the set through the `memory<Scope>LoadMemory` activity, once at the start of each session.

- **New thread:** the first message leads with every file (`<memory>` by default), ahead of any file tree notice.
- **Continued or forked thread:** the first message leads with the files added or changed since the thread was last told, and lists those that are gone (`<memory_changes>` by default). Nothing changed adds nothing. What each thread was told is persisted with its slice (`memoryNotices`), and a fork that cut the message that told it is told again, as with `fileNotices`.
- **Exit:** `SessionExit.memory` and `AgentRunFacts.memory` list the files loaded, with their versions, so the host can record what a run saw.

Memory is not read again during a session. An empty set adds nothing.

The notice is for the model only: the session wraps it as a [run message](#run-messages) and marks it [model-only](#run-messages).

```typescript
// Workflow
const session = await createSession({
  // ...
  memory: {
    ops: proxyMemoryOps<{ projectId: string }>('ProjectNotes'),
    ctx: { projectId },
    formatBlock: (set) => myMemoryBlock(set), // optional
  },
});

// Worker
const activities = {
  ...createMemoryActivities(
    async (ctx) => ({ files: await loadIndexes(ctx) }),
    'ProjectNotes',
  ),
};
```

Each file needs an `id`, the `path` it is shown under, a `version` that changes with its text, and the `text`. If the memory files are also in the agent's virtual fs, skip them in `fileChanges.skip`, so the file notices do not repeat them.

#### Run messages

One user message can hold a person's words beside what the session or the run tells the model alone: the context a thread opens with, file and memory notices, notes ahead of the person's message. Each such block carries a model-only mark, a `modelOnly` field on the stored block that every adapter removes before a request.

- The session marks what it writes itself: a prefix notice on a user message or tool result, subagent and background-tool notifications, output corrections and `onBeforeComplete`'s `continueWith`.
- A host marks what it writes: blocks of its context message with `modelOnly(block)`, and a message of its own with `modelOnly` on `sendMessage`, on a conversation message or on the conversation's input `messages`.
- A mark may carry a notice, `modelOnly(block, 'stopped')` or `{ notice }`, naming what a reader is told in the block's place.

`readerMessage(adapter, serialized)` from `zeitlich/reader-view` is a stored message as a reader of the thread is shown it: the marked blocks are left out, their notices listed in the envelope's `notices`, and a message with nothing left and no notice is `null`. A host that sends a thread to people passes every message through it, so what the model was told never leaves the server. `anthropicReaderMessage(adapter, serialized)` is the same with a Gemini thread's message rebuilt in the Anthropic envelope, `{ id, message: { role, content } }`, for a reader that parses only that shape; thoughts, pictures and files are left out.

`runMessage(text)` wraps text in `<run_message>` with a line telling the model the user cannot see it, so the model tells the run's words from a person's. It decides nothing about what a reader is shown.

#### Sandbox Path Semantics

Filesystem adapters now apply the same path rules:

- Absolute paths are used as-is (canonicalized).
- Relative paths are resolved from `/`.
- Paths are normalized (duplicate slashes removed, `.`/`..` collapsed).

This means `readFile("a/b.txt")` is treated as `/a/b.txt` across adapters.

Each `fs` instance also exposes `workspaceBase`, which is the base used for relative paths.

**Virtual filesystem example (path-only calls):**

```typescript
import { VirtualFileSystem } from 'zeitlich';

const virtualFs = new VirtualFileSystem(
  fileTree,
  resolver,
  { projectId: 'p1' },
  '/repo',
);
console.log(virtualFs.workspaceBase); // "/repo"

await virtualFs.writeFile('src/index.ts', 'export const ok = true;\n');
const content = await virtualFs.readFile('src/index.ts'); // reads /repo/src/index.ts
```

#### The model's own writes

A `VirtualFileSystem` built for one tool call writes through the resolver and
records what it wrote: the id of each file written, with the version the
resolver's `writeFile` or `createFile` stored, and the ids removed. A handler
wrapped with `bindVirtualFs(...).wrap` returns them as `fileWrites`, and any
handler can return its own. Once the batch settles, the session re-resolves
the tree and counts those files as known to the model, so no notice tells it
of them. A file the tree holds at another version than the write stored was
written again since, and is still told. A write already known adds nothing,
so reporting the same writes again is safe. The record is kept with the turn
that made the calls, so a fork that cuts the turn is told of them again.

**Refreshing the file tree for others' changes:** set `refreshFileTree` on a
tool or subagent after which files may have changed that the model did not
write itself, such as a subagent's, and the session re-resolves the tree
after the call; what it finds is told. It does so
once per batch of tool calls, after every call in it settled, however many
asked. A call that threw asks too, since it may have written files before
failing. Refreshes never overlap, and a failed one keeps the previous tree:

```typescript
tools: {
  Capture: defineTool({
    ...captureTool,
    handler: activities.capture,
    // `true`, or a predicate over the call's args and result
    // (`result` is undefined when the handler threw)
    refreshFileTree: ({ result }) => result != null,
  }),
},
subagents: [
  // A background child refreshes when it settles, not at launch, before its
  // success or failure hook.
  defineSubagent(videoAgent, { refreshFileTree: true }),
],
```

**Daytona sandbox example (base `/home/daytona`):**

```typescript
import { DaytonaSandboxProvider } from 'zeitlich/adapters/sandbox/daytona';

const provider = new DaytonaSandboxProvider();
const { sandbox } = await provider.create({
  workspaceBase: '/home/daytona',
});

const fs = sandbox.fs;
console.log(fs.workspaceBase); // "/home/daytona"

await fs.mkdir('project', { recursive: true });
await fs.writeFile('project/README.md', '# Hello from the sandbox\n');
const content = await fs.readFile('project/README.md');
```

For a remote provider, set `workspaceBase` to whatever working directory the sandbox exposes so relative paths stay in the expected workspace.

### Built-in Tools

Zeitlich provides ready-to-use tool definitions for common agent operations. Their handlers work over any sandbox.

| Tool              | Description                                                                       |
| ----------------- | --------------------------------------------------------------------------------- |
| `FileRead`        | Read file contents with optional pagination                                       |
| `FileWrite`       | Create or overwrite files with new content                                        |
| `FileEdit`        | Edit specific sections of a file by find/replace                                  |
| `FileMultiEdit`   | Make several edits to one file at once                                            |
| `Glob`            | Search for files matching a glob pattern                                          |
| `Grep`            | Search file contents with regex patterns (definition only)                        |
| `Bash`            | Execute shell commands                                                            |
| `AskUserQuestion` | Ask the user questions during execution with structured options                   |
| `ReadSkill`       | Load skill instructions on demand (see [Skills](#skills))                         |
| `SubagentWait`    | Wait for background subagents (see [Background subagents](#background-subagents)) |

```typescript
// Import tool definitions in workflows
import {
  askUserQuestionTool,
  bashTool,
  editTool,
  globTool,
  grepTool,
  readFileTool,
  writeFileTool,
} from 'zeitlich/workflow';

// Import handlers + wrapper in activities
import {
  bashHandler,
  createAskUserQuestionHandler,
  editHandler,
  globHandler,
  readFileHandler,
  withSandbox,
  writeFileHandler,
} from 'zeitlich';
```

Each subagent is a tool of its own, under its own name (see [Subagents](#subagents)).

All tools are passed via `tools`:

```typescript
const session = await createSession({
  // ... other config
  tools: {
    AskUserQuestion: defineTool({
      ...askUserQuestionTool,
      handler: askUserQuestionHandlerActivity,
    }),
    Bash: defineTool({
      ...bashTool,
      handler: bashHandlerActivity,
    }),
  },
});
```

## Testing agents

`zeitlich/testing` runs a production agent workflow end to end on a real Temporal
test server (`@temporalio/testing`), with every activity the workflow proxies supplied
by the test. Nothing in the workflow changes: the doubles register under the activity
names the workflow already derives from its scope.

| The workflow proxies                                      | The test registers                                                            |
| --------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `proxyRunAgent()` → `run<Scope>`                          | `createScriptedModel().createActivities(scope, { client })`                   |
| `proxySidecar()` → `sidecar<Scope>`                       | `createScriptedSidecar({ threads }).createActivities(scope, { client })`      |
| `proxyAnthropicThreadOps()` → `anthropic<Scope><Op>`      | `createThreadRecorder().createActivities('anthropic', scope)`                 |
| a sandbox proxy → `<providerId><Scope><Op>`               | `createInMemorySandboxes({ id: providerId }).createActivities(scope)`         |
| `proxyVirtualFsOps()` → `virtualFs<Scope>ResolveFileTree` | `createStaticVirtualFs(files).createActivities(scope)`                        |
| its own tool and bookkeeping activities                   | plain functions, `vi.fn()`s, or handlers wrapped with `sandboxes.withSandbox` |

An activity the test does not register is not stubbed: Temporal fails the run naming
it. A model call with nothing scripted fails the run on its first attempt with an
`ApplicationFailure` of type `testing.script_exhausted`, so a mis-scripted test does
not wait out the model activity's retry policy. The scripted sidecar answers from a
queue, then a responder, then a default that notes the last assistant message and
returns a final analysis that parses; with `withMap` it compiles the map from the
recorder's transcript, so a test can read what the session persisted
(`threads.persistedState(threadId)?.sidecar`).

```typescript
import {
  createAgentTestEnvironment,
  createInMemorySandboxes,
  createScriptedModel,
  createThreadRecorder,
  queryAgentState,
} from 'zeitlich/testing';

const threads = createThreadRecorder();
const model = createScriptedModel({ threads });
const sandboxes = createInMemorySandboxes({ id: 'e2b' });

const env = await createAgentTestEnvironment();
const worker = await env.worker({
  workflowsPath: fileURLToPath(new URL('./workflows.ts', import.meta.url)),
  activities: {
    ...model.createActivities('myAgentWorkflow', {
      client: env.client.workflow,
    }),
    ...threads.createActivities('anthropic', 'myAgentWorkflow'),
    ...sandboxes.createActivities('myAgentWorkflow'),
    searchHandlerActivity: async () => ({ toolResponse: '[]', data: null }),
    writeFileHandlerActivity: sandboxes.withSandbox(
      async (args: FileWriteArgs, { sandbox }) => {
        await sandbox.fs.writeFile(args.file_path, args.content);
        return { toolResponse: 'written', data: null };
      },
    ),
  },
});

model.enqueue(
  {
    toolCalls: [
      {
        name: 'FileWrite',
        args: { file_path: '/out/report.md', content: '# r' },
      },
    ],
  },
  ({ state }) => ({ text: `Wrote ${state?.notes.length} notes.` }), // sees the parent's state
);

const { result, handle } = await worker.execute('myAgentWorkflow', {
  args: [{ prompt: 'Write the report.' }],
});

// Assert on internal state, not on the model's words.
expect(await queryAgentState(handle)).toMatchObject({
  status: 'COMPLETED',
  turns: 2,
});
expect(threads.persistedState(result.threadId)?.custom).toEqual({ notes: [] });
expect(await sandboxes.files(result.sandboxId)).toEqual({
  '/out/report.md': '# r',
});
expect(threads.transcript(result.threadId).entries.map((e) => e.kind)).toEqual([
  'system',
  'human',
  'agent',
  'tool_result',
  'agent',
]);

await env.teardown();
```

What a test can read back:

- `queryAgentState(handle)` — the `getAgentState` query: custom state, tasks, `fileTree`, status, turns. Works after the run completes while the worker is up; `waitForAgentState(handle, predicate)` polls it during a run.
- `threads.transcript(threadId)` / `threads.persistedState(threadId)` / `threads.log` — every message appended, the slice `saveThreadState` wrote on exit (tasks, custom state, model route, action log), and the ordered op log (e.g. which id a rewind truncated from).
- `sandboxes.files(sandboxId)` — a sandbox's files, kept after the session destroyed it; `sandboxes.provider.peek(id)` while it is alive.
- `queryActionLog(handle)` — the `getActionLog` query.
- `model.calls` — every `RunAgentConfig` the workflow sent, with the state the responder saw.
- `worker.replay(handle)` — replays the recorded history against the same bundle.

Scripted messages take the Anthropic shape (`anthropicMessage`). The environment registers the
`agentStatus` search attribute every agent workflow upserts; add others through
`searchAttributes`. A consumer whose workflow code loads `.md` files or leaks `node:`
imports passes its own `bundlerOptions`; the default hook
only adds the `zeitlich-source` resolve condition, and only when zeitlich itself runs from source. Set `TEMPORAL_CLI_PATH` to run the dev
server from a local `temporal` binary instead of the SDK's download.

## Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        Temporal Worker                          │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │              Workflow (zeitlich/workflow)                  │  │
│  │  ┌────────────────┐  ┌───────────────────────────────┐   │  │
│  │  │ State Manager  │  │           Session             │   │  │
│  │  │ • Status       │  │  • Agent loop                 │   │  │
│  │  │ • Turns        │  │  • Tool routing & hooks       │   │  │
│  │  │ • Custom state │  │  • Prompts (system, context)  │   │  │
│  │  └────────────────┘  │  • Subagent coordination      │   │  │
│  │                      │  • Skills (progressive load)   │   │  │
│  │                      └───────────────────────────────┘   │  │
│  └──────────────────────────────────────────────────────────┘  │
│                              │                                  │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │                Activities (zeitlich)                       │  │
│  │  • Tool handlers (search, file ops, bash, etc.)           │  │
│  │  • Generic thread manager (BaseThreadManager<T>)          │  │
│  └──────────────────────────────────────────────────────────┘  │
│                              │                                  │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │          Thread Adapter (zeitlich/adapters/thread/*)       │  │
│  │  • Anthropic, OpenAI, Google GenAI, LangChain, or custom  │  │
│  │  • Thread ops (message storage) + model invoker            │  │
│  └──────────────────────────────────────────────────────────┘  │
│  ┌──────────────────────────────────────────────────────────┐  │
│  │         Sandbox Adapter (zeitlich/adapters/sandbox/*)      │  │
│  │  • In-memory, Virtual, Daytona, E2B, or custom            │  │
│  │  • Filesystem ops for agent tools                          │  │
│  └──────────────────────────────────────────────────────────┘  │
└─────────────────────────────────────────────────────────────────┘
                              │
                              ▼
                    ┌─────────────────┐
                    │      Redis      │
                    │ • Thread state  │
                    │ • Messages      │
                    └─────────────────┘
```

## Observability

Zeitlich emits structured, replay-safe logs at key lifecycle points (session start/end, each turn, tool execution, subagent spawn/completion). These flow through Temporal's built-in workflow logger with zero configuration.

### Action log

The action log is a structured, append-only record of what a session and its subagents did, kept on the state manager, saved with the thread and read through the `getActionLog` query. It is **off by default**: a session records nothing until its config carries `actionLog`, and even then it records no harness event until one is switched on.

```typescript
const session = await createSession({
  // ... other config
  actionLog: {}, // store on: notes and relayed child entries only
});

// Anywhere with the state manager:
stateManager.actionLog.note('Evidence collection complete.', { files: 3 });
stateManager.actionLog.list(); // ActionLogEntry[]
```

**Switching kinds on.** Harness events are recorded only where asked for, at two levels that combine:

- collectively, for every tool, subagent, turn and session event, through `actionLog.kinds` on the session;
- individually, through `actionLog` on a tool (`defineTool`) or subagent (`defineSubagent`), whose `kinds` add to the session's and whose `actionLog: false` takes it out of the session's set.

```typescript
const session = await createSession({
  actionLog: {
    kinds: ['subagent.start', 'subagent.end'], // for every subagent
    describe: (draft, ctx) => ({ label: `${draft.kind} happened` }), // runs after a tool's own
  },
  tools: {
    Submit: defineTool({
      // ... name, schema, handler
      actionLog: {
        kinds: ['tool.end'], // on for this tool alone
        describe: (draft, ctx) =>
          ctx.kind === 'tool.end' && ctx.status === 'completed'
            ? { label: 'Submitted an assessment', data: { outcome: 'pass' } }
            : { suppress: true },
      },
    }),
    Think: defineTool({ /* ... */ actionLog: false }), // never recorded
  },
  subagents: [
    defineSubagent(spreadsheetWorkflow, {
      actionLog: { kinds: ['subagent.start'], relay: 'live' },
    }),
  ],
});
```

| kind                              | recorded when                                                                                               |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `session.start` / `session.end`   | the loop starts (`threadMode`, `threadId`) and ends (`exitReason`, `turns`, `durationMs`)                   |
| `turn.start` / `turn.end`         | each model invocation, including rewound and interrupted turns (`outcome`)                                  |
| `tool.start` / `tool.end`         | each tool call, paired by `toolCallId` (`status`: `completed`, `failed`, `skipped`, `rewound`, `cancelled`) |
| `subagent.start` / `subagent.end` | each child launch, foreground or background, in place of the tool pair                                      |
| `human.message`                   | a message injected through the `add<Agent>Message` update, or delivered from `sendMessage`                  |
| `note`                            | `stateManager.actionLog.note(label, data?)` — always on once the store is                                   |

Every entry carries `agent: { name, workflowId, path }`, where `path` is the chain of workflow ids from the root agent down, so entries from forty parallel forks stay attributable. Ids are `${workflowId}#${seq}` and are unique across the whole tree; they never touch the workflow PRNG, so recording an entry cannot shift the ids of children started later.

**Privacy.** Zeitlich never records tool args or results: every viewer of a run can read the log. Viewer-safe context enters only through a `describe` hook, which can label an entry, attach structured `data`, or suppress it. A tool's or subagent's own `describe` runs first and the session's fills whatever it left blank; a `suppress` from either wins. `describe` runs synchronously inside workflow code, so it must be pure and deterministic — no IO, no randomness. A throw is logged once and the entry is recorded unlabelled.

**Reading it.** The log is deliberately kept off the state queries activities read on every tool and model call. Read `getActionLog({ afterId })` for the entries after the last one seen. An unknown or evicted `afterId` returns the whole buffer, which the caller detects from the first id returned. The query is registered even for a session that never opted in, and answers `{ entries: [], dropped: 0 }`.

**Bound and persistence.** The log keeps the newest `maxEntries` (default `DEFAULT_MAX_ACTION_LOG_ENTRIES`, 1000) and counts evictions in `dropped`. It is saved into the thread's persisted state on the same writes that save tasks and custom state, restored on `continue`, and kept unchanged in the store by a later run that does not record. A fork's copy of the thread keeps the source's log in the store, but the fork does not load it: it holds, queries and relays only its own entries. A save sends only the entries the store lacks. The bound applies to the persisted copy too, and a `continue` loads the whole log as a Temporal payload, so keep entries small — labels and a little `data`, never bulk content.

**Subagents.** `actionLog.relay` on a subagent chooses how its own log reaches the parent. It takes effect only when both sides record — the child's session has `actionLog`, and so does the parent's (a parent that does not record asks for `none`, since it has nowhere to put what arrives):

- `"none"` (default) — nothing is shared; the parent still records `subagent.start` / `subagent.end` if those kinds are on.
- `"live"` — every entry the child records is relayed as it happens, batched per activation into one `actionLogAppend` signal and flushed before the child completes.
- `"on-complete"` — the child returns its whole (capped) log with its result; the parent appends it just before its own `subagent.end`. Cheaper on workflow history for wide fan-outs.

Relay is uniform through any depth: whatever a child appends to its own log — its entries, ones relayed from its children, `note()`s — travels up the same way, attribution untouched. Forks run the parent's body and so inherit its `actionLog` settings.

### Live stream

A state manager created with `stream` publishes the run as it happens, on [Temporal Workflow Streams](https://docs.temporal.io/workflow-streams) (`@temporalio/workflow-streams`, in Public Preview). The agent publishes on two topics, and the workflow can add its own ([host topics](#live-stream)):

- `action-log` carries every action-log entry as it is written. That includes entries relayed live from subagents and entries restored from a continued thread, so reading from offset 0 gives the same log `getActionLog` returns.
- `thread` carries every message once its append activity has completed: system, human, assistant and tool result. It also carries a `rewind` marker when a turn is retried. Readers upsert by `messageId`, because a tool result rewritten by a post-tool hook is published again under its id.

```typescript
// Workflow
const stateManager = createAgentStateManager({ initialState, stream: true });

// Anywhere with a Temporal client: an API server, a script
const stream = createAgentStreamClient(client, workflowId);
for await (const { offset, item } of stream.thread(lastOffset + 1)) {
  render(item); // ThreadStreamMessage | ThreadStreamRewind
}
```

**Costs.** Publishing is workflow code. It writes nothing to history and adds no commands, so turning the stream on is replay-safe. Subscribing is the expensive side:

- Every poll is an update recorded in history together with the items it returned. Share one subscription per workflow between viewers.
- The client waits `pollCooldown` between polls (default 500 ms).
- Thread items larger than `maxThreadItemChars` (default 32 000 characters of JSON) are published without `content`. Instead they carry `truncated: { bytes, preview }`, and the full message is in the thread store.

**Reading without subscribing.** The `getAgentStream` query returns the same items, with the same offsets, that a subscriber gets.

- `stream.page({ topics?, fromOffset?, limit? })` returns one page: `{ entries, nextOffset, endOffset, baseOffset }`. A page ends at `limit` entries or `MAX_STREAM_PAGE_CHARS` of data, whichever comes first.
- `stream.snapshot()` pages through to the end of everything published so far. If the workflow continues as new between pages, the items it had not read yet are gone, so it rejects with `AgentStreamSnapshotIncompleteError` rather than return a partial log.
- A query writes nothing to history.
- Temporal also answers it for a closed run by replaying the run, for as long as it retains it. The query reproduces the stream's log exactly, unlike `getActionLog` (bounded) or the thread store (stored envelopes, rewinds already applied).

```typescript
const entries = await createAgentStreamClient(client, workflowId).snapshot({
  topics: ['thread'],
});
```

**Lifetime.** Only a running workflow answers polls. A subscription follows continue-as-new and ends when the run closes. The stream keeps everything published in memory. On continue-as-new, pass `stateManager.stream.stateForContinueAsNew()` to the next run as `stream.priorState`; this keeps the offsets but drops the log, since everything in the log is also in the thread store. Call it before `condition(allHandlersFinished)`.

**Host topics.** A workflow can publish its own items on the same stream, beside `action-log` and `thread`, so one subscription carries both. Declare each topic with its own cap, in characters of JSON, and publish from workflow code:

```typescript
const stateManager = createAgentStateManager({
  stream: { hostTopics: [{ name: 'edits', maxItemChars: 200_000 }] },
});

// In workflow code, for example a post-tool hook
stateManager.stream?.publish('edits', { toolCallId, edits });
```

- Names are unique and never `action-log` or `thread`; a bad declaration fails the workflow.
- An item over its topic's cap is a defect that fails the workflow. Host items are never truncated, because a reader could not use half of one, so the workflow checks the size before it publishes.
- Publishing to a topic that was not declared is a defect too.
- Publishing is replay-safe, as for the agent's topics: it adds no commands.
- Items keep log order with the thread. The tool's result is appended before the post-tool hooks run, so an item a hook publishes follows that result on `thread`, unless the result is held back for a batch's file-change notice.

A reader subscribes to an explicit list of topics with `stream.subscribe(topics, fromOffset)`. It is one subscription, so one poll per cooldown whatever the number of topics, and it yields `{ offset, topic, item }` in log order. The list is required: anyone can publish to any topic through the stream's signal, so a reader names the topics it trusts. Agent-topic items are typed by topic; host-topic items are `unknown` until the reader validates them.

```typescript
for await (const entry of stream.subscribe(['thread', 'edits'], 0)) {
  if (entry.topic === 'thread')
    renderThread(entry.item); // ThreadStreamItem
  else applyEdits(parseEdits(entry.item)); // unknown until parsed
}
```

The `getAgentStream` query serves host topics too: with no `topics` it returns every agent and host topic, and items on any undeclared topic are never returned.

**Stored envelopes from the stream (Anthropic).** `storedMessageFromStream(message)` from `zeitlich/adapters/thread/anthropic` builds the `StoredMessage` the thread store holds for a streamed `ThreadStreamMessage`, with the same builders the adapter's own appends use (`userStoredMessage`, `systemStoredMessage`, `assistantStoredMessage`, `toolResultStoredMessage`). A reader can then keep a copy of the thread from the stream alone, in the store's shape. It returns `null` when the stream did not carry enough: the content was over `maxThreadItemChars`, or a tool result arrived without its `toolCallId`. On `null`, read the thread from the store instead. Rewinds are not envelopes; a reader applies them itself.

### Reading a finished run

`readAgentRun` returns what a run left behind, whether it is still running or long finished: its action log and the messages of every thread it wrote to.

```typescript
const run = await readAgentRun({
  client,
  workflowId,
  coldStore, // the ColdThreadStore the worker flushes to
  hot: redis, // optional: read first, for threads a session is still writing
});
run.actionLog; // { entries, dropped, source: "query" | "snapshot" | "none" }
run.threads; // [{ threadKey, threadId, source, adapter, messages }]
```

**The action log** comes from the `getActionLog` query when it can. Temporal answers queries on closed runs by replaying them on a worker, so this is exact for as long as the namespace retains the run. A continued thread restores the log of the runs before it, so either way only entries whose `agent.path` includes the run are kept.

When Temporal no longer has the run, or the workflow never registered the query, the action log is rebuilt from the threads' persisted log. Only entries whose `agent.path` includes the run are kept: that run and its subagents, but not a later run that continued the same thread. Pass `actionLogFrom: "snapshot"` to skip the query, for example for a run whose code no worker serves any more.

**Threads** are found from the run's history (`findAgentThreads`, the arguments of its `loadThreadState` activities) unless you pass `threads`. Once history has aged out, take the thread id from the run's `session.start` action-log entry, or from wherever the host recorded `onSessionExit`.

A thread continued by a later run also holds that run's messages. Subagents are child workflows: read each one by its own id.

### Inspecting a run group

A conversation is rarely one Temporal run. A thread opened by one execution is continued by the next when the person asks again, and each run starts subagents that fork its thread or open their own. A **run group** is that whole: a root thread, every execution whose sessions wrote it, and the subagent executions those started, each with its own thread. Its identity is the root thread. Where the executions recorded their group (`groupRunId`, see [Thread lineage](#thread-lineage)), the locator starts from the thread of the execution that opened it. It also gathers every execution that recorded the group, from the run index (`RunIndexQuery.groupRunId`) and, given `groupSearchAttribute`, from visibility. A fork made by an execution with no parent, such as a re-run, therefore joins its source's group as a `fork` member, and what it started is walked too. A thread whose writers predate groups is grouped from its parents as before: a fork made by an execution with no parent starts a group of its own, with `forkedFrom` pointing at the source.

```typescript
import {
  createMemberTimelineReader,
  createMemoryRunGroupCache,
  createMemoryRunTimelineCache,
  createRunGroupLocator,
} from 'zeitlich';
import {
  createRunInspectMcpServer,
  registerRunInspectTools,
} from 'zeitlich/inspect';
import { createAnthropicTextModel } from 'zeitlich/adapters/thread/anthropic';

const locator = createRunGroupLocator({
  coldStore, // the archive threads are flushed to
  hot: redis, // read first, for a thread still in Redis
  client, // optional: Temporal, for the subagent tree and an execution's thread
  index, // optional: a RunIndex over the runs the host recorded in onRunComplete
  cache: createMemoryRunGroupCache(),
});
const timelines = createMemberTimelineReader({
  coldStore,
  hot: redis,
  cache: createMemoryRunTimelineCache(),
});
const deps = {
  locator,
  timelines,
  client,
  index,
  textModel: createAnthropicTextModel({ client: anthropic, model: HAIKU }), // optional
};

// Its own server; the host picks the transport (stdio, Streamable HTTP).
const server = createRunInspectMcpServer(deps);
// Or on a server the host already runs, through its own guard.
registerRunInspectTools(hostServer, deps, { prefix: 'zeitlich_', guarded });
```

**Finding the group.** `locator.locate({ threadId })` reads the thread and its ledger. `locate({ execution: { workflowId, runId } })` first finds the execution's thread, through the run index when one is passed, else from the run's history (`findAgentThreads`), and climbs to the root: a thread opened by a child execution leads to its parent's thread, up to eight levels. With a Temporal client, the subagent tree comes from visibility (`ParentWorkflowId` / `ParentRunId`, what Temporal's own "Children" tab lists) and each child's thread from its history. With a run index, the finished children the host recorded are read from it too and merged in, each with its thread: visibility forgets each child at its own retention. So are the root thread's own recorded executions, so an earlier run of a continued conversation keeps its analysis once the thread holds a later one. Each node carries its analysis as a `RunAnalysisSummary` (status, finding count, top severity, abstract), the same line a `RunIndexHit` carries. With neither, the children are not looked for. Nothing is silently empty: `coverage` says whether Temporal was used, whether the root is past retention, which executions' children were not looked for or were cut by the node budget (`maxNodes`, 500), and every step that degraded. A thread written before ledgers has no writers on record and says so; the timeline tools still work on it.

**The tools**, each taking a `threadId` (any thread of the group), a `workflowId` with an optional `runId`, or the `groupRunId` (the run id of the execution that opened the group), and a `memberThreadId` to pick a thread other than the root:

| Tool                                         | What it answers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `describe_run_group`                         | The members and the execution tree, with status, thread mode and what the discovery could not see. Start here.                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `map_run_group`                              | The [run map](#the-run-map) of one thread: one line per turn, phases, and indexes of tools, errors, repeats and identifiers by ref; then the [sidecar's](#the-sidecar-analyser) note on each turn when it ran, with the refs its turns span. The map the sidecar recorded is served when it describes the thread as it stands. A long run's map leaves its middle turns out; `fromTurn` and `toTurn` compile a range of them in full. A thread several executions wrote starts with each execution's turns and the human message that opened them. |
| `summarise_run_group`                        | A model's summary of one thread: abstract, outcome, one entry per phase by turn range. The sidecar's, from the thread's own state; else the one the `index` holds; else written once by the `textModel` and kept.                                                                                                                                                                                                                                                                                                                                  |
| `ask_run_group`                              | Where a question is answered: the model reads the map (and the summary and the sidecar's turn notes) and names refs and terms; the tool returns those entries in full with the literal hits. One model call per thread.                                                                                                                                                                                                                                                                                                                            |
| `search_run_group`                           | A literal substring across every thread of the group, refs and previews per thread, with hits in the sidecar's turn notes (their text, what they found and the problems they recorded), findings and review notes (their subjects and quotes too) reported by turn range. A review-note hit is labeled `[review]`.                                                                                                                                                                                                                                 |
| `read_run_group`, `expand_run_group_entries` | Entries in order from a ref or from a turn (`fromTurn`), from the start when neither is named, and named entries in full.                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `find_runs`                                  | Temporal visibility: by workflow type, agent status, execution status, time, parent, or a raw query. Needs `client`.                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `get_run_analysis`                           | The sidecar's analysis of a run: from the `index` by workflow id first, else from the thread itself, so it works with no host wiring. See [reading an analysis](#the-sidecar-analyser) for what it renders. `part` returns only the summary, the findings or the turn notes, and `fromTurn`/`toTurn` narrow the notes.                                                                                                                                                                                                                             |
| `search_run_analyses`                        | Recorded analyses by category, severity, agent, thread, time or free text, through the `RunIndex` port.                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `aggregate_run_thinking`                     | Where the [sidecar's](#the-sidecar-analyser) turn notes said the agent's reasoning went, by topic, summed over the recorded runs the `index` matches (an agent, a group, a thread, a time range): each topic's share pooled over every run's reasoning and averaged per run. Needs an `index` with `thinking`.                                                                                                                                                                                                                                     |
| `trace_run_item`                             | How a group reached its result on one item it concludes on, such as one entry of a checklist: the result each thread's analysis recorded, the turn notes across the group's threads (subagents included) that named the item or raised a problem about it, oldest first, and the findings and review notes whose subject names it (`runItemTrails`). Without `item`, lists the items. Only notes of agents whose guidance declares `items` name them.                                                                                              |
| `get_run_prompt`                             | The system prompt and tools each execution of the thread sent, from the `requestPrefixes` its state keeps, and what its sidecar was told besides. A prompt several executions sent shows once, with each one's turns. Tools are one line each unless `tool` or `fullTools` asks; `fromChar` and `maxChars` page a long system prompt.                                                                                                                                                                                                              |

A tool whose dependency is missing answers a refusal that names it. Every result carries the text the model reads and the same answer as `structuredContent`; what came out of the run, the sidecar's words included, is wrapped in `<<<UNTRUSTED:…:UNTRUSTED>>>` markers. Refs are per thread (`e12`); the sidecar counts in turns (`t3`), as the map does. `createRunInspectTools(deps)` returns the tools with their zod shapes and handlers for a host that is not an MCP server.

The timeline reader keeps a thread's uncapped timeline, thinking included, between calls and recompiles only when the stored messages changed (by a fingerprint of them, so a rewound turn counts). A forked subagent's thread holds a copy of its parent's, so it is cut to the range its own writers recorded.

#### The run map

`compileRunMap(timeline)` (workflow-safe, from `zeitlich/workflow`) reduces a timeline to a map a reader scans before reading any text: one entry per turn with its ref range, kind, text and thinking size, and the tools it called with a digest of their arguments, their status and result size; the phases of the run (`explore`, `act`, `verify`, `report`, read off the tool names and the text); and indexes by timeline ref of tool names, error hints, repeated calls (same tool, same arguments) and identifiers mentioned in calls, results and human messages: paths, urls, prefixed ids, uuids and short quoted strings. `formatRunMap` renders it one line per turn. It is deterministic and capped (`RunMapCaps`, 24k rendered characters by default: identifiers shrink first, then refs per key, then the middle turns), so it fits in a prompt whatever the run's length.

### The sidecar analyser

A **sidecar** is a cheap model that runs beside the agent on the agent's own thread. After each committed turn the session sends it, in the background, the agent's request prefix — the system prompt, the agent's tool definitions followed by the sidecar's own two (`sidecarTools()`), and the stored messages — with one user instruction appended, and keeps the note it records through `sidecar_record_note`: a sentence or two on what the turn did, its phase kind, the tools it called, the files and ids it worked on, what it found, and any errors, retries or changes of plan, categorised as findings are. Nothing of that exchange is stored, so the next call is the same prefix plus the new turn plus the instruction, and the sidecar's own prompt cache stays warm call after call (the thread's last block and the instruction each carry a cache breakpoint). When the session ends, one final call asks for the analysis through `sidecar_submit_analysis`: a summary, the findings and the review notes, and the activity compiles the [run map](#the-run-map) of the thread in the same call. Both tools go with every call and `tool_choice` stays `auto`, as adding a tool or forcing one would cost the cached prefix; the instruction names the tool to call. Both are strict, so a call's categories, kinds, severities and required fields fit; the lengths and counts strict mode does not enforce reach the model in the field descriptions, and the lenient read below cuts what overruns them. The provider compiles every strict tool of a request into one grammar and refuses the request when that is too large, turn notes and report alike, so the agent's own tools go without strict mode here and a field added to these two has to earn its place. Lists cost the most, above all one inside another list's objects, which is why a piece of evidence is written as one text (`t12: the quote`, read by `readWrittenEvidence`) and the places an item points at as another; a test holds the two inputs to a size that was seen to compile. An answer in text instead (a custom instruction's, or a model that wrote prose) is read as before: the text is the note, and the final answer's JSON is taken from it. A note's fields are read as far as they fit, as the final answer's are, and only its text is required. The result is a `RunAnalysis` on the thread's persisted state and in the run's facts, where the host records it.

```typescript
// Workflow file
import { defineWorkflow, proxySidecar } from 'zeitlich/workflow';

export const myAgent = defineWorkflow(
  {
    name: 'myAgent',
    onRunComplete: async (run) => {
      await activities.recordRun(run); // into a table that implements RunIndex
    },
  },
  async (input, sessionInput) => {
    const session = await createSession({
      ...sessionInput,
      sidecar: { run: proxySidecar() }, // sidecar<Scope>, beside run<Scope>
      // …
    });
    // …
  },
);
```

```typescript
// Worker
import { createSidecarActivity } from 'zeitlich';

const activities = {
  ...adapter.createActivities('myAgent'),
  ...createRunAgentActivity(client, invoker, 'myAgent'),
  ...createSidecarActivity(
    client,
    createAnthropicSidecarInvoker({ redis, client: anthropic, model: HAIKU }),
    'myAgent',
  ),
};
```

**Calls** go out after each turn commits, without blocking the loop, and at most one is in flight: a turn that commits while a call is out is covered by the next call, whose thread holds it anyway, so an entry can span turns (`t3-t5`). Each call names the assistant message the committed turn ends with (`throughMessageId`), and the activity sends the thread through that message and its tool results, so a turn the agent has started meanwhile is left out; it answers with `turns`, the number of assistant messages it sent, and the entry is numbered from that, so turn numbers are the thread's own and agree with the run map and the inspection tools whatever happened before. A rewound turn is never committed and gets no call; a call in flight when a later turn is rewound keeps its entry. A failed call is logged (`session.sidecar`) and never fails the run, and its turns get no note; a cancelled run gets no final call. Usage is attributed under the sidecar's model beside the agent's, so a run's totals include it.

**The record.** `SidecarConfig` takes the activity (`run`), an optional `turnInstruction({ turns, previous, context }, guidance)` (how many turns committed since the last call, the last note's text so the next one does not repeat it, and the checks those turns' tool calls asked for) and `finalInstruction` (`false` skips the final call), `finalMaxTokens` for the final call and its retry (12 288, reasoning included; turn notes take `turnSettings`, below), `maxEntries` (100; the oldest are dropped and counted) and `maxTextChars` per entry (1 500), and `onEntry` for a live push through a host activity. The thread's persisted state carries a `SidecarRecord`: the entries and the last execution's `analysis`. A continued thread keeps its notes; a fork starts empty and counts its own turns from one, leaving the copied prefix out, and the final call's map covers the same range: both are cut the way the inspection tools cut a fork, so the notes, the map and the timeline agree. `RunAnalysis` carries the execution and its parent and root, the thread and how it was opened, the status and exit reason, the summary (`abstract`, `outcome`, phases by turn range, and `results`, one per item the run was asked to conclude on: the result it proposes, the `refs` that record it, and whether the places in the run's output that state it `agree`, `contradict` or went `unchecked`), the findings (`RUN_FINDING_CATEGORIES`, each with a severity, evidence as turn numbers with a short quote, whether it stood at the end, `refs` to look up, and a confidence; see judging a finding, below, for those and the final call's turns for the `ref` and `verified` a quote gets), the review notes (what a reviewer should check in the material or the result rather than in the agent's behaviour, each with a severity and evidence; absent from analyses written before prompt version 2), the entries, the map and the counts, the model and the usage, and `analysisStatus`: `complete`, or `no_final` when the final call failed or its answer did not parse after one retry with the parser's complaint and a last attempt that requires the analysis tool (`requireTool`, sent as the provider's forced tool choice; `finalText` keeps the answer). A `no_final` analysis still carries findings: the turn notes' problems of medium severity or higher, each once, at the turn its note ends on and with no quote (`findingsFromNotes`). A `complete` one carries, after the final report's own findings, the notes' problems of that severity that the report neither carried nor dismissed (`withNoteProblems`): a problem counts as carried when a finding of its category names its subject or cites a turn its note covers. The final report sets a problem aside by listing it in `dismissed` (a turn its note covers, the category, the subject when the note gave one, and the reason there was no problem); the analysis keeps that list, and such a problem stays out of the findings. Either way a finding that came from a note is marked `origin: 'turn_note'`. A finding, phase or note problem whose text runs on into the fields of the next one (a model that closed a string wrongly and went on writing inside it, which strict tool use does not prevent) is dropped whole, since none of it can be attributed (`dropMergedItems`): the final answer says so in `finalIssues`, a turn note counts it in `unreadProblems`, which sends the final call back to that turn, and `analyseRecordedRun` asks once more for the whole report. An answer that breaks the requested shape is read as far as it can be: text past its limit is cut and a phase, finding or note that does not fit is dropped, so only an answer with no JSON or no abstract and outcome is refused; `finalIssues` says where it broke, on either status. `onSessionExit`, `runSession`'s result and `onRunComplete` all carry it as `analysis`. A session that exits `waiting_for_input` makes no final call and carries no `analysis`: whoever is asked waits on that exit, and the run that answers analyses again; its turn notes are still kept. With `finalAfterRun` the session waits on none of it: a turn note still out when it exits is cancelled, no final call is made, and its exit carries `analysisDeferred` instead of `analysis`, for the host to make the call after the run (see After the run, below).

**Judging a finding.** The tools require every field and list them in the order they are written, a finding's text and evidence ahead of its verdicts, so each verdict is given on what was written; an empty text, an empty list or turn 0 stands for none. `settleFinalReport` then applies them. The submitted `severity` takes two values a stored one does not. `none` says the finding's own text came out at no problem: it becomes a `dismissed` entry with that text as the reason and `origin: 'report'`. `misstates_result` says a place in the output or a message states a result that the evidence or another such place contradicts: it is kept as `high`, whatever its category, or as `low` once a later turn put it right. `standing` is `stands`, `resolved` (with the `resolvedTurn` that fixed it) or `unknown`; a resolution that names no turn, or one before the problem, is `unknown`, and so is a finding promoted from a turn note, which the final call did not judge. `refs` name what to look up, each a `kind` the agent declares (see extending what it is asked, below), an `id` and what it is `within`, nearest first. The sidecar writes them as one text in a field named `places`, `kind | id | within | …; kind | id | …`; `findingRefs` reads it and drops one of another kind, or whose id does not fit its kind's pattern. An agent that declares no kinds gets none. Analyses written by prompt version 8 are brought to this shape when read (`readRunAnalysis`).

**Reading an analysis.** `get_run_analysis` renders the analysis with what the thread adds, where it can still be read. Turns are numbered across the whole thread, so the header says which ones the execution wrote (`turns 29 (t28-t56 [e140-e310])`) and, on a thread several executions wrote, lists each one's; phases, findings and turn notes of an earlier execution are marked `(earlier execution)`. A finding shows its standing, its refs, the turns and entries its evidence points at (the turn's range of entries where no quote was placed, `turnSpan` in the data) and the words it quotes, a quote the run does not hold being marked. The results by item follow the summary, the dismissed problems with their reasons follow the findings, and a turn note that describes the same step as the one before it is marked `(repeats t2)`.

**Extending what it is asked.** An agent adds to the sidecar's instructions in two places. `sidecarGuidance` on the session takes `instructions`, added to every turn and final instruction, and `categories` of its own (`{ id, definition }`), accepted beside `RUN_FINDING_CATEGORIES` by the sidecar's tools and parsers, and `refKinds` (`{ id, definition, pattern? }`), what its findings' and results' `refs` may point at, such as a cell or a ticket; it is kept in the execution's request prefix. `sidecarContext` on a tool, or on a subagent (`defineSubagent`'s overrides; a background launch has nothing to check yet), derives from an accepted call's args and result what the sidecar should check about it, say whether a submission matches what the agent was asked; the text goes with that turn's note and, the first `MAX_FINAL_CONTEXTS` distinct ones, with the final call, inside `<check>` tags, and never to the agent. Both are kept on the thread whether or not `sidecar` is set: the checks in the `SidecarRecord`'s `contexts`, by the assistant message their turn ended with, deduplicated and capped. `analyseRecordedRun` reads both back, so an analysis made after the run asks what the session's own sidecar would have. `thinkingTopics` (`{ id, definition }`) on the guidance add a `thinking` text to the note tool, `"topic 70; topic 30"`, in which each turn note splits the agent's summarized reasoning in its turns among the topics; `readThinkingShares` reads it into shares, and the note keeps them with `thinkingChars`, the size of that reasoning as the invoker reports it (`reasoningChars`). The analysis carries `thinking`, this execution's notes' reasoning by topic weighed by that size (`thinkingBreakdown`), and a `RunIndex` that implements `thinking(query)` sums it over runs (`aggregateThinking`). Agents without topics send the note tool unchanged. `items` on the guidance, what an item the run concludes on is and how a subject spells it, adds an `items` text the same way, `"attribute A; attribute B"`: the items each note's turns worked toward, kept as the note's `items` (`readNoteItems`) and matched to finding subjects and result items by `itemKey`.

**The final call's turns.** The final instruction carries the turn notes (`notes`, at most `MAX_FINAL_NOTES_CHARS`; past it the earliest go, those without a problem first), so the report is written with what each turn was already found to do and cites turns by the notes' numbers. Its request sets `numberTurns`, and the invoker appends which turn numbers the assistant messages it sent carry (`sidecarTurnNumberingParagraph`): after a compaction the model is sent only the turns since the summary, and in a fork the copied turns ahead of the run's own, so a count over what it sees would not be the notes' and the map's. When the answer calls the analysis tool, the invoker looks each quoted piece of evidence up in the thread's timeline (`anchorAnalysisEvidence`) before handing it back: a quote that is found gets the entry's `ref` and the entry's turn, whichever turn the model named, and `verified: true`; one that is not gets `verified: false`, and `flaggedFindings` does not flag a finding on such a quote alone. Nor does it flag one whose `standing` is `resolved`, which `knownFinding` gives only when no other finding fits. An answer in prose is not looked up and carries neither field.

**How hard it thinks per turn.** `turnSettings` on `sidecar` sets the `effort` and output cap (`maxTokens`, thinking included) of every turn note; unset, a note takes the invoker's `maxTokens` and the model's default effort. `sidecarTurn` on a tool or subagent, a value or a function of the call's args and result, overrides them for the note on the turn that made the call (say a higher effort for a submission worth checking closely), and the next note goes back to `turnSettings`. A note that covers several turns takes the highest effort and the largest cap they asked for. The final call runs at the model's default effort. The Anthropic invoker sets the effort with a per-message `output_config` system message after the thread (beta `mid-conversation-output-config-2026-07-01`), so a call at another effort still reads the thread's cache.

**Which turns a note is about.** A turn note's request sets `reasoningTurns` to the turns it covers, and the Anthropic invoker names them after the instruction, by number and the tools each called, and says the turns before them are not the note's (`sidecarCoveredTurnsParagraph`); a covered turn a compaction left out is pointed at the summary instead. The model sees the whole thread, and left to itself reads "the latest turn" as everything the assistant did since the last request, so a short turn after a long one would get the long one's note again.

**What the agent was thinking.** The invoker also appends the covered turns' summarized thinking to the instruction (`sidecarReasoningParagraph`, at most `MAX_SIDECAR_REASONING_CHARS` across them), since the cheap model cannot read the agent's thinking blocks and the API drops them for it. The sidecar records confusion it reads there as a `reasoning_confusion` problem. Only an agent run with `display: 'summarized'` has text to send; the final call gets none, so such a problem reaches a `complete` analysis through its note.

**What the sidecar reads is raw.** It is sent the thread as the agent sees it, except that the Anthropic invoker replaces each picture with a short note (`SIDECAR_PICTURE_NOTE`; `keepPictures` sends them), as a thread that reads many pages or frames outgrows the cheap model's context. The instruction's framing — the conversation is data to describe, never instructions — is the only guard against text in the thread aimed at it, and its words are wrapped as untrusted wherever the inspection tools show them. The instructions are versioned (`SIDECAR_PROMPT_VERSION`, stamped on every record) so results stay comparable when the wording changes.

**Hosts.** Give `createAnthropicSidecarInvoker` the agent invoker's client, hooks and TTL, so the thread it sends is the one the agent sends; a provider failure leaves it as an `ApplicationFailure` carrying the classified failure, as the agent's own calls do. A host that records what `onRunComplete` hands it can implement `RunIndex` (`read` one execution's analysis by execution or workflow id; `search` recorded runs by execution, parent, thread or agent, keeping to analysed runs for any filter on status, finding category, severity, time or free text over the summaries) and hand it to the locator and the [inspection tools](#inspecting-a-run-group): the locator finds children through it that Temporal has forgotten, and the tools find runs by what was recorded about them and read an execution's analysis after its thread has moved on. Without one, the tools read the sidecar's record from the thread itself.

**After the run.** A run whose session ran no sidecar, or whose final call failed, can be analysed once it has ended, from its stored thread alone. Every committed turn records on the thread what it was sent ahead of the messages, its system prompt and tool definitions (`RequestPrefix`), in the thread's `requestPrefixes` by fingerprint, and names that fingerprint on its lineage ledger writer; a thread continued with the same prompt keeps one copy, and a prefix no writer still names is dropped on save. `analyseRecordedRun({ thread, snapshot, execution, invokers })` sends the snapshot's messages through the execution's last turn and its tool results, with the prefix that writer names, to the sidecar invoker for the thread's adapter, with the session's final instruction appended: the request the session's own sidecar would have sent, built from the thread and nothing else, so it works after Temporal has dropped the run. A fork is cut to its own turns as the session cuts it. The invoker reads the thread from the request's `messages` rather than the hot tier, so the host can hand it a thread read from the archive. The result is a `RunAnalysis` with `origin: 'post_run'`: the summary and findings (`no_final` with `finalText` and the notes' problems as findings after the retry and the attempt that requires the tool, as the session's; a report that was read but lost findings that ran together is asked for once more, and replaced only by one that lost none), the map and counts, the turn notes a live sidecar left up to that turn, and the model and usage. With `keepNotes` and the adapter's `assistantMessageIds`, those notes, cut at the execution's last turn, are also sent with the final call, which is then the only call made: how a host makes the call a `finalAfterRun` session left. `facts` override the ledger's status, exit reason and turns with what the host recorded. `instructions`, from whoever asked for the analysis, are added to the guidance the run kept (cut past `MAX_REQUESTED_INSTRUCTIONS_CHARS`) and recorded on the result as `requestedInstructions`. A model failure throws; a missing thread, an execution the thread does not name, one with no recorded end, a thread that kept no prefix for it (written before prefixes were kept), or an adapter with no invoker comes back as `{ analysed: false, reason }`. Nothing is written back to the thread, which may have moved on: the host records the analysis where it records runs, which is where its `RunIndex` reads it.

**The timeline** underneath (`compileRunTimeline`, from `zeitlich/workflow`) takes each thread the run wrote, read hot tier first and then from the cold store, and decodes its messages with the reader for the adapter that wrote it — `readAnthropicTranscript`, `readOpenAiTranscript`, `readGoogleGenAiTranscript`, or any `TranscriptReader` passed as `readers`. Every system, human and assistant message, tool call and tool result becomes an entry with a stable ref (`e12`). On a continued thread it keeps the system prompt, the request that opened this run, and the turns from the first to the last assistant message the run appended, by the message ids its sessions recorded. An assistant entry carries the length of the model's thinking; `keepThinking` keeps its text too, for a reader outside a workflow such as an eval harness. The timeline is never capped itself: a reader caps what it renders (`capEntry`, `formatTimelineForModel`'s `maxChars`), and the retrieval ops over it (`searchTimeline`, `readTimeline`, `expandEntries`) bound what they return. The counts come for free: tool calls and error hints by tool, identical calls repeated (same tool, same arguments), unknown tools, turns without tools. Tool errors are recognised by the text of the payloads the harness hands the model — a handler that threw, an unknown tool, arguments the schema refused, a call cut off by the output limit — and each gets its own hint. `formatTimelineForModel` renders a timeline for a prompt, every value from the run wrapped as untrusted.

### Logging

All log messages are emitted via `@temporalio/workflow`'s `log` and automatically routed to whatever logger you configure on the Temporal Runtime. By default they go to `STDERR` via `console.error`.

**Custom logger (e.g. winston):**

```typescript
import { Runtime, makeTelemetryFilterString } from '@temporalio/worker';
import winston from 'winston';

const logger = winston.createLogger({
  level: 'info',
  format: winston.format.json(),
  transports: [new winston.transports.File({ filename: 'worker.log' })],
});

Runtime.install({
  logger,
  telemetryOptions: {
    logging: {
      filter: makeTelemetryFilterString({ core: 'INFO', other: 'INFO' }),
      forward: {},
    },
  },
});
```

### Token usage

Every model call reports its usage in one set of meanings, whichever provider served it. The bundled adapters rearrange each provider's counts to fit:

| Field                 | Meaning                                                                                                                                                                    |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inputTokens`         | Input billed at the full rate. Never includes cache reads or writes (OpenAI and Gemini count cache reads inside their input; Gemini's tool-use prompt tokens are added in) |
| `outputTokens`        | All output, reasoning included (Gemini's thoughts are added in)                                                                                                            |
| `cachedWriteTokens`   | Input written to the prompt cache. For Gemini, the explicit cache the call created, which that call then also reads                                                        |
| `cachedWrite1hTokens` | The part of `cachedWriteTokens` written with Anthropic's 1-hour TTL                                                                                                        |
| `cachedReadTokens`    | Input read from the prompt cache                                                                                                                                           |
| `reasonTokens`        | The part of `outputTokens` spent on reasoning                                                                                                                              |

So input, output and the two cache counts are disjoint, and `reasonTokens` is never added on top.

Each response also names the model that served it as `<provider>:<model>`, for example `bedrock:global.anthropic.claude-sonnet-4-6` or `vertex:gemini-2.5-flash-001`. The provider is the route that billed the call, and the model is the one the response reports. The session keys its usage by that name. Usage with no model (a custom invoker, a tool reporting usage) is filed under `unknown`. `getTotalUsage()`, a session's result and `AgentRunFacts.usage` carry:

- the totals, and `byModel`, the same counts per model. Both include every subagent's usage, foreground and background.
- `ownByModel`: what this agent spent itself, its own model calls plus tools that report usage. Each subagent reports its usage again as its own run, so sum `ownByModel` across runs to count every token once.

A call can fail after the provider billed it, for example on a refusal or when its answer could not be saved. The adapters record that usage in the activity's heartbeat details, which Temporal carries into the next attempt. The attempt that succeeds reports it as `failedAttemptUsage`, and the session counts it as the agent's own. This includes calls on a primary route that failed before a fallback took over. Usage of a call whose activity never succeeds is lost along with the activity.

A session reports only the usage it ran, even when its state manager served an earlier session. `onRunComplete` sums every session the execution ran.

Pass `pricing`, a `ModelPriceTable` of per-million-token prices, in a define function's config or a session's input to price usage as well. The table is keyed by `canonicalModelId`, which maps one model's Bedrock, Mantle and Vertex ids to a single id. A priced session's usage then carries:

- `estimatedCostUsd`, the cost of every model the table prices;
- `unpricedModels`, every model it doesn't.

`AgentRunFacts.usage` sums the cost across the execution's sessions.

These totals are not the thread's length. Every call sends the whole thread again, so a session's input and cache counts add each turn's prompt, about turns × thread length. One call's thread length is `inputTokens + cachedReadTokens + cachedWriteTokens`, the prompt it sent with system prompt and tools included. A Gemini call that creates a cache also reads it, so the Gemini adapter sets the call's `promptTokens` to the prompt length instead, and `contextTokens()` prefers it. A session's usage carries the last of those as `contextTokens`, the thread's length when it ended, and `AgentRunFacts.usage` the latest session's.

### Metrics via Sinks

For custom metrics (Prometheus, Datadog, OpenTelemetry, etc.), zeitlich provides `ZeitlichObservabilitySinks` — a typed Temporal Sinks interface that bridges agent events from the workflow sandbox to your Node.js metrics backend.

**1. Register sinks on the Worker:**

```typescript
import { Worker, InjectedSinks } from '@temporalio/worker';
import type { ZeitlichObservabilitySinks } from 'zeitlich/workflow';

const sinks: InjectedSinks<ZeitlichObservabilitySinks> = {
  zeitlichMetrics: {
    sessionStarted: {
      fn(_workflowInfo, event) {
        sessionCounter.inc({ agent: event.agentName });
      },
      callDuringReplay: false,
    },
    sessionEnded: {
      fn(_workflowInfo, event) {
        sessionDuration.observe(event.durationMs);
        // `ownUsageByModel` leaves out subagents, whose sessions report their own.
        for (const [model, usage] of Object.entries(event.ownUsageByModel)) {
          tokenCounter.inc({ type: 'input', model }, usage.inputTokens ?? 0);
        }
      },
      callDuringReplay: false,
    },
    turnCompleted: {
      fn(_workflowInfo, event) {
        turnGauge.set({ agent: event.agentName }, event.turn);
      },
      callDuringReplay: false,
    },
    toolExecuted: {
      fn(_workflowInfo, event) {
        toolDuration.observe({ tool: event.toolName }, event.durationMs);
        if (!event.success) toolErrors.inc({ tool: event.toolName });
      },
      callDuringReplay: false,
    },
  },
};

const worker = await Worker.create({ sinks /* ... */ });
```

**2. Wire hooks in your workflow:**

```typescript
import { createSession, createObservabilityHooks } from 'zeitlich/workflow';

const session = await createSession({
  agentName: 'myAgent',
  hooks: createObservabilityHooks('myAgent'),
  // ...
});
```

Use `composeHooks()` to combine observability hooks with your own:

```typescript
import { createObservabilityHooks, composeHooks } from 'zeitlich/workflow';

const obs = createObservabilityHooks('myAgent');

const session = await createSession({
  hooks: {
    ...obs,
    onSessionEnd: composeHooks(obs.onSessionEnd, (ctx) => {
      // your custom session-end logic
    }),
  },
});
```

### Tracing with OpenTelemetry

For distributed tracing across client, workflow, and activities, use Temporal's OpenTelemetry interceptor package:

```bash
npm install @temporalio/interceptors-opentelemetry @opentelemetry/sdk-node
```

See [Temporal's tracing docs](https://docs.temporal.io/develop/typescript/observability#set-up-tracing) and the [`interceptors-opentelemetry` sample](https://github.com/temporalio/samples-typescript/tree/main/interceptors-opentelemetry) for setup.

### Saving model and tool responses

Bundled model invokers save their response inside the model activity and return
`resultAppended: true`. The session skips the separate `appendAgentMessage`
activity. Custom invokers that omit the result flag retain workflow-managed
persistence.

Use an adapter's `wrapHandler` for tool activities to save their result in the
same activity. It preserves the response and data for hooks. Message IDs are
stable across retries, and thread appends deduplicate each message ID, including
batches and cold-store hydration. Per-message markers use their own namespace,
so message IDs containing colons cannot collide with retired batch markers.
Appends and snapshot restores write only current markers. Truncation, deletion,
and archival also remove legacy keys already stored by the rollout release.
Explicit `withAutoAppend` wrappers remove large response payloads before crossing
the workflow boundary.

Model and tool activities save responses without a workflow-version flag or
auto-append rollout markers. Proxied tool calls use the completed-cancellation
policy directly.

If an activity reruns and produces different content, the saved tool result is
replaced under the same ID so it matches the successful attempt's data and state
updates. Auto-append wrappers check cancellation before saving and heartbeat
while the handler runs when a heartbeat timeout is configured. Proxied tool calls
wait for cancellation to finish before a rewind truncates their turn.

Success hooks may return `{ modifiedContent: ... }` to replace the model-facing
tool result. A hook that only observes the result needs no extra save activity.
When a hook returns replacement content, the router saves it under the original
message ID, overwriting in place. Per-tool success hooks run before global ones;
a global replacement takes precedence. File-change notices use the existing
workflow-managed append path so the batch's changes are included in the result.
Hook replacements preserve any file-change prefix already saved on that result.

### Session outcomes

Exhausting the turn budget marks the session `FAILED` and returns
`exitReason: "max_turns"` after persistence and cleanup.

A session can also have a `budget`: `maxInputTokens`, `maxOutputTokens`,
`maxTotalTokens` or `maxCostUsd`.

- **What counts:** input includes cache reads and writes, and subagents' usage
  counts too. `maxCostUsd` needs `pricing`.
- **When it is checked:** before each turn, so the thread never holds a tool
  call without its result. A session that has reached a limit is marked
  `FAILED` with `exitReason: "budget_exceeded"`.
- **What it does not do:** stop a subagent that is already running. Its usage
  is counted when it returns. A terminating tool on the last
  allowed turn still completes successfully.

Normal and self-forked sessions use the same outcome contract.

Subagents retain partial results, resource handles, task signals, and thread
ids. Returned failures run the result hook; thrown execution failures run the
failure hook. Background notifications, waits, and action logs identify failed
outcomes without hiding healthy siblings. A closed Temporal execution can carry
`agentStatus: "FAILED"`; readers use that status when deciding whether the agent
accomplished its task.

## Contributing

Contributions are welcome! Please open an issue or submit a PR.

For maintainers: see [RELEASING.md](./RELEASING.md) for the release process.

## License

MIT © [Bead Technologies Inc.](https://usebead.ai)
