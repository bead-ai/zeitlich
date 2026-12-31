import { toApplicationFailure } from '../../../errors-temporal/index.ts';
import {
  classifyLlmThrow,
  unusableAnthropicResponse,
} from '../../../shared/errors/index.ts';
import type { IntegrationSource } from '../../../shared/metrics.ts';

import { getActivityContext } from '../../../lib/activity.ts';
import type {
  SidecarInvoker,
  SidecarRequest,
  SidecarResponse,
} from '../../../lib/model/sidecar.ts';
import { startModelCall } from '../../../lib/observability/model-metrics.ts';
import { compileRunMap } from '../../../lib/run-map/compile.ts';
import type { RunMapCaps } from '../../../lib/run-map/types.ts';
import { compileRunTimeline } from '../../../lib/run-timeline/timeline.ts';
import { anchorAnalysisEvidence } from '../../../lib/sidecar/anchor.ts';
import {
  type SidecarCoveredTurn,
  type SidecarTurnNumbering,
  type SidecarTurnReasoning,
  sidecarCoveredTurnsParagraph,
  sidecarReasoningParagraph,
  sidecarTurnNumberingParagraph,
} from '../../../lib/sidecar/prompt.ts';
import {
  SIDECAR_ANALYSIS_TOOL,
  SIDECAR_NOTE_TOOL,
  sidecarTools,
} from '../../../lib/sidecar/tools.ts';
import type { ThreadRedis as Redis } from '../../../lib/thread/types.ts';
import { ADAPTER_ID } from './adapter-id.ts';
import {
  type AnthropicMessagesClient,
  type AnthropicModelSpec,
  type AnthropicProvider,
  DEFAULT_ANTHROPIC_PROVIDER,
  resolveAnthropicModel,
} from './client.ts';
import {
  toAnthropicSystem,
  toAnthropicTools,
  toAnthropicUsage,
} from './model-invoker.ts';
import {
  type AnthropicPromptCacheConfig,
  addPromptCacheControl,
  resolvePromptCacheOptions,
} from './prompt-cache.ts';
import {
  type AnthropicThreadManagerHooks,
  createAnthropicThreadManager,
  type StoredMessage,
  userStoredMessage,
} from './thread-manager.ts';
import { anthropicTranscriptReader } from './transcript.ts';

import type Anthropic from '@anthropic-ai/sdk';
import { CancelledFailure } from '@temporalio/common';

const SOURCE = 'anthropic' satisfies IntegrationSource;

export const DEFAULT_SIDECAR_MAX_TOKENS = 2_048;

export interface AnthropicSidecarInvokerConfig {
  redis: Redis;
  client: AnthropicMessagesClient;
  /** The cheap model; one id, or one per provider. */
  model: AnthropicModelSpec;
  provider?: AnthropicProvider;
  /** Output tokens per call unless the request says otherwise. Defaults to 2048. */
  maxTokens?: number;
  /** Defaults to enabled: the cache is the point. */
  promptCache?: AnthropicPromptCacheConfig;
  /** The agent's own hooks, so the prepared thread is the one the agent sends. */
  hooks?: AnthropicThreadManagerHooks;
  ttlSeconds?: number;
  mapCaps?: Partial<RunMapCaps>;
  /** Send the thread's pictures too. By default each is replaced by {@link SIDECAR_PICTURE_NOTE}. */
  keepPictures?: boolean;
}

/** The beta the API reads `output_config` on a system message under. */
export const SIDECAR_EFFORT_BETA = 'mid-conversation-output-config-2026-07-01';

/** What a picture in the agent's thread is sent to the sidecar as. */
export const SIDECAR_PICTURE_NOTE =
  '[A picture was shown to the assistant here. It is not sent with this request.]';

type UserBlock = Exclude<Anthropic.UserMessageParam['content'], string>[number];

const pictureNote = (): Anthropic.Messages.TextBlockParam => ({
  type: 'text',
  text: SIDECAR_PICTURE_NOTE,
});

const withoutPicture = (block: UserBlock): UserBlock => {
  if (block.type === 'image') return pictureNote();
  if (
    block.type !== 'tool_result' ||
    !Array.isArray(block.content) ||
    !block.content.some((part) => part.type === 'image')
  ) {
    return block;
  }
  return {
    ...block,
    content: block.content.map((part) =>
      part.type === 'image' ? pictureNote() : part,
    ),
  };
};

// A thread that reads many pages or frames outgrows the cheap model's context.
function withoutPictures(
  messages: readonly Anthropic.Messages.MessageParam[],
): Anthropic.Messages.MessageParam[] {
  return messages.map((message) =>
    message.role !== 'user' || typeof message.content === 'string'
      ? message
      : { ...message, content: message.content.map(withoutPicture) },
  );
}

const SIDECAR_TOOL_NAMES = new Set([SIDECAR_NOTE_TOOL, SIDECAR_ANALYSIS_TOOL]);

const isAssistant = (message: StoredMessage): boolean =>
  !message.isSystem && message.message.role === 'assistant';

// A system message that carries `output_config` sets the agent's effort for
// its own later turns, not the sidecar's, so the message is dropped.
const isEffortDirective = (message: Anthropic.Messages.MessageParam) =>
  message.role === 'system' && 'output_config' in message;

const blockIds = (
  message: StoredMessage,
  type: 'tool_use' | 'tool_result',
): string[] => {
  const { content } = message.message;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) => {
    if (type === 'tool_use' && block.type === 'tool_use') return [block.id];
    if (type === 'tool_result' && block.type === 'tool_result') {
      return [block.tool_use_id];
    }
    return [];
  });
};

/** The stored thread's assistant message ids, in order: its turns. */
export function anthropicAssistantMessageIds(
  messages: readonly string[],
): string[] {
  return messages
    .map((line) => JSON.parse(line) as StoredMessage)
    .filter(isAssistant)
    .map((message) => message.id);
}

/** Assistant messages from the one `fromId` names (all of them when it is not there). */
export function countTurns(
  stored: readonly StoredMessage[],
  fromId: string | undefined,
): number {
  const start =
    fromId === undefined
      ? -1
      : stored.findIndex(
          (message) => message.id === fromId && isAssistant(message),
        );
  return stored.slice(Math.max(0, start)).filter(isAssistant).length;
}

/**
 * The thread through the committed turn: the assistant message `throughId`
 * names and the messages right after it that answer its tool calls.
 * Without the id, or when the thread no longer holds it (the turn was
 * rewound), everything up to the last complete turn: a trailing assistant
 * message whose tool calls have no results yet is left out, as the provider
 * refuses a `tool_use` without its `tool_result`.
 */
export function cutThroughTurn(
  stored: readonly StoredMessage[],
  throughId: string | undefined,
): StoredMessage[] {
  const at =
    throughId === undefined
      ? -1
      : stored.findIndex(
          (message) => message.id === throughId && isAssistant(message),
        );
  if (at !== -1) {
    const calls = new Set(blockIds(stored[at], 'tool_use'));
    let end = at + 1;
    // A later run's opening request can follow the results; it is not this turn's.
    while (
      end < stored.length &&
      blockIds(stored[end], 'tool_result').some((id) => calls.has(id))
    ) {
      end++;
    }
    return stored.slice(0, end);
  }
  let lastAssistant = -1;
  for (let index = stored.length - 1; index >= 0; index--) {
    if (isAssistant(stored[index])) {
      lastAssistant = index;
      break;
    }
  }
  if (lastAssistant === -1) return [...stored];
  const calls = blockIds(stored[lastAssistant], 'tool_use');
  const results = new Set(
    stored
      .slice(lastAssistant + 1)
      .flatMap((message) => blockIds(message, 'tool_result')),
  );
  return calls.every((id) => results.has(id))
    ? [...stored]
    : stored.slice(0, lastAssistant);
}

const thinkingText = (message: StoredMessage): string => {
  const { content } = message.message;
  if (!Array.isArray(content)) return '';
  return content
    .flatMap((block) => (block.type === 'thinking' ? [block.thinking] : []))
    .filter((text) => text.trim().length > 0)
    .join('\n\n');
};

/** The thread's own turns from the one `fromId` names, and where the last `count` start. */
function lastTurns(
  stored: readonly StoredMessage[],
  fromId: string | undefined,
  count: number,
): { turns: StoredMessage[]; from: number } {
  const start =
    fromId === undefined
      ? -1
      : stored.findIndex(
          (message) => message.id === fromId && isAssistant(message),
        );
  const turns = stored.slice(Math.max(0, start)).filter(isAssistant);
  return { turns, from: Math.max(0, turns.length - Math.max(0, count)) };
}

/**
 * The thinking of the last `count` assistant messages, from the one `fromId`
 * names, numbered as {@link countTurns} numbers them. A turn whose thinking
 * came back empty (display omitted) or redacted has none.
 */
export function turnReasoning(
  stored: readonly StoredMessage[],
  fromId: string | undefined,
  count: number,
): SidecarTurnReasoning[] {
  const { turns, from } = lastTurns(stored, fromId, count);
  return turns.slice(from).flatMap((message, index) => {
    const text = thinkingText(message);
    return text ? [{ turn: from + index + 1, text }] : [];
  });
}

/**
 * The last `count` assistant messages, from the one `fromId` names, numbered
 * as {@link countTurns} numbers them, with the tools each called and whether
 * `sent` still holds it.
 */
export function coveredTurns(
  stored: readonly StoredMessage[],
  sent: readonly StoredMessage[],
  fromId: string | undefined,
  count: number,
): SidecarCoveredTurn[] {
  const { turns, from } = lastTurns(stored, fromId, count);
  const sentIds = new Set(
    sent.filter(isAssistant).map((message) => message.id),
  );
  return turns.slice(from).map((message, index) => {
    const { content } = message.message;
    return {
      turn: from + index + 1,
      shown: sentIds.has(message.id),
      tools: Array.isArray(content)
        ? content.flatMap((block) =>
            block.type === 'tool_use' ? [block.name] : [],
          )
        : [],
    };
  });
}

/**
 * Which turns `sent` shows of `stored`, numbered as {@link countTurns}
 * numbers them: a compaction leaves the earliest out, and a fork's copy of
 * its source runs ahead of the one `fromId` names.
 */
export function turnNumbering(
  stored: readonly StoredMessage[],
  sent: readonly StoredMessage[],
  fromId: string | undefined,
): SidecarTurnNumbering {
  const assistants = sent.filter(isAssistant);
  const own =
    fromId === undefined
      ? -1
      : assistants.findIndex((message) => message.id === fromId);
  const copiedTurns = Math.max(0, own);
  return {
    lastTurn: countTurns(stored, fromId),
    shownTurns: assistants.length - copiedTurns,
    copiedTurns,
  };
}

const COMPACTED_WITHOUT_SUMMARY = 'Earlier context was compacted.';

function isCompactionBlock(
  block: unknown,
): block is { type: 'compaction'; content?: string | null } {
  return (
    typeof block === 'object' &&
    block !== null &&
    (block as { type?: unknown }).type === 'compaction'
  );
}

/**
 * The thread as the server sees it after its latest compaction: the stored
 * system prompt, the summary as a user message, then everything from the
 * compacting answer on, without the `compaction` block, which a request
 * without the compaction beta refuses.
 */
export function fromLatestCompaction(
  stored: readonly StoredMessage[],
): StoredMessage[] {
  let at = -1;
  for (let index = stored.length - 1; index >= 0; index--) {
    const content = stored[index].message.content;
    if (Array.isArray(content) && content.some(isCompactionBlock)) {
      at = index;
      break;
    }
  }
  if (at === -1) return [...stored];
  const compacting = stored[at];
  const blocks = compacting.message.content as unknown[];
  const compactions = blocks.filter(isCompactionBlock);
  const summary = compactions[compactions.length - 1]?.content;
  const rest = blocks.filter(
    (block) => !isCompactionBlock(block),
  ) as Anthropic.Messages.ContentBlockParam[];
  const answer: StoredMessage = {
    ...compacting,
    message: { role: 'assistant', content: rest },
  };
  return [
    ...stored.slice(0, at).filter((message) => message.isSystem),
    userStoredMessage(
      `${compacting.id}:summary`,
      summary ?? COMPACTED_WITHOUT_SUMMARY,
    ),
    ...(rest.length > 0 ? [answer] : []),
    ...stored.slice(at + 1),
  ];
}

/**
 * The sidecar over the Anthropic client: the agent's own thread, prepared the
 * way the agent's calls prepare it (same system prompt, same tools), with one
 * user message appended and nothing written back. The thread comes from the
 * hot tier, or from `messages` when the caller read it from the archive. Two
 * cache markers go out: one on the thread's last block, which the next call
 * finds again, and one on the instruction. The cheap model cannot read the
 * agent's thinking blocks, which the API drops for it, so a turn note gets
 * their summarized text in the instruction instead. The quotes of a submitted
 * analysis are looked up in the thread's timeline before it is handed back.
 */
export function createAnthropicSidecarInvoker(
  config: AnthropicSidecarInvokerConfig,
): SidecarInvoker {
  const provider = config.provider ?? DEFAULT_ANTHROPIC_PROVIDER;
  const resolvedModel = resolveAnthropicModel(config.model, provider);
  const maxTokens = config.maxTokens ?? DEFAULT_SIDECAR_MAX_TOKENS;
  const cacheOptions = resolvePromptCacheOptions(config.promptCache);

  return async function invokeSidecar(
    request: SidecarRequest,
  ): Promise<SidecarResponse> {
    const { heartbeat, signal } = getActivityContext();
    const thread = createAnthropicThreadManager({
      redis: config.redis,
      threadId: request.threadId,
      key: request.threadKey,
      hooks: config.hooks,
      ...(config.ttlSeconds !== undefined && { ttlSeconds: config.ttlSeconds }),
    });
    const stored = cutThroughTurn(
      request.messages
        ? request.messages.map((line) => JSON.parse(line) as StoredMessage)
        : await thread.load(),
      request.throughMessageId,
    );
    const turns = countTurns(stored, request.scope?.first);
    const sent = fromLatestCompaction(stored);
    const reasoning =
      request.reasoningTurns === undefined
        ? undefined
        : turnReasoning(stored, request.scope?.first, request.reasoningTurns);
    const reasoningChars = reasoning?.reduce(
      (sum, turn) => sum + turn.text.length,
      0,
    );
    const instruction = [
      request.instruction,
      request.reasoningTurns !== undefined &&
        sidecarCoveredTurnsParagraph(
          coveredTurns(
            stored,
            sent,
            request.scope?.first,
            request.reasoningTurns,
          ),
        ),
      reasoning && sidecarReasoningParagraph(reasoning),
      request.numberTurns &&
        sidecarTurnNumberingParagraph(
          turnNumbering(stored, sent, request.scope?.first),
        ),
    ]
      .filter(Boolean)
      .join('');
    const prepared = await thread.prepareForInvocation(sent);
    const system = toAnthropicSystem(request.state.systemPrompt);
    // The sidecar answers with its own tools only. An agent's strict tool
    // would count towards the one grammar the provider compiles for a request
    // and refuses when it is too large.
    const tools = toAnthropicTools([
      ...request.state.tools.map((tool) => ({ ...tool, strict: false })),
      ...sidecarTools(request.categories, request.noteFields),
    ]);
    const threadMessages = prepared.messages.filter(
      (message) => !isEffortDirective(message),
    );
    const threadPayload = {
      ...prepared,
      messages: config.keepPictures
        ? threadMessages
        : withoutPictures(threadMessages),
      ...(system !== undefined && { system }),
      tools,
    };
    const cachedThread = cacheOptions
      ? addPromptCacheControl(threadPayload, cacheOptions)
      : threadPayload;
    // Effort set inside `messages`, after the thread, so the thread's cache
    // still matches the calls made at another effort.
    const effortDirective = request.effort && {
      role: 'system' as const,
      content: [],
      output_config: { effort: request.effort },
    };
    const withInstruction = {
      ...cachedThread,
      messages: [
        ...cachedThread.messages,
        ...(effortDirective ? [effortDirective] : []),
        {
          role: 'user' as const,
          content: [{ type: 'text' as const, text: instruction }],
        },
      ],
    };
    const payload = cacheOptions
      ? addPromptCacheControl(withInstruction, cacheOptions)
      : withInstruction;

    const params: Anthropic.Messages.MessageCreateParamsStreaming = {
      model: resolvedModel,
      max_tokens: request.maxTokens ?? maxTokens,
      messages: payload.messages,
      ...(payload.system ? { system: payload.system } : {}),
      ...(payload.tools ? { tools: payload.tools } : {}),
      ...(request.requireTool && {
        tool_choice: { type: 'tool' as const, name: request.requireTool },
      }),
      stream: true,
    };
    const finishCall = startModelCall(
      SOURCE,
      {
        agentName: request.agentName,
        observability: {
          sessionRelease: request.observability?.sessionRelease ?? 'unknown',
          ...(request.observability?.relation && {
            relation: request.observability.relation,
          }),
          agentKind: 'analysis',
        },
      },
      `${provider}:${resolvedModel}`,
    );
    let response: Anthropic.Messages.Message;
    try {
      const stream = config.client.messages.stream(params, {
        signal,
        ...(effortDirective && {
          headers: { 'anthropic-beta': SIDECAR_EFFORT_BETA },
        }),
      });
      for await (const _event of stream) {
        heartbeat?.();
      }
      response = await stream.finalMessage();
    } catch (error) {
      if (signal?.aborted) {
        finishCall('cancelled');
        throw new CancelledFailure(
          'Anthropic sidecar stream aborted',
          undefined,
          error instanceof Error ? error : undefined,
        );
      }
      const failure = classifyLlmThrow(error, { source: SOURCE });
      finishCall(failure?.kind ?? 'defect');
      if (failure) throw toApplicationFailure(failure);
      throw error;
    }
    const servedModel = `${provider}:${response.model || resolvedModel}`;
    const usage = toAnthropicUsage(response.usage);
    const unusable = unusableAnthropicResponse(response, { source: SOURCE });
    finishCall(unusable?.kind ?? 'ok', usage, servedModel);
    if (unusable) throw toApplicationFailure(unusable);

    const text = response.content
      .filter(
        (block): block is Anthropic.Messages.TextBlock => block.type === 'text',
      )
      .map((block) => block.text)
      .join('');
    const toolCall = response.content.find(
      (block): block is Anthropic.Messages.ToolUseBlock =>
        block.type === 'tool_use' && SIDECAR_TOOL_NAMES.has(block.name),
    );
    const submitsAnalysis = toolCall?.name === SIDECAR_ANALYSIS_TOOL;
    const full =
      request.withMap || submitsAnalysis
        ? compileRunTimeline(
            [
              {
                threadKey: request.threadKey ?? 'messages',
                threadId: request.threadId,
                source: 'hot',
                adapter: ADAPTER_ID,
                messages: stored,
                ...(request.scope && { assistantMessageIds: request.scope }),
              },
            ],
            { readers: [anthropicTranscriptReader] },
          )
        : undefined;
    const answer = {
      text,
      ...(toolCall && {
        toolCall: {
          name: toolCall.name,
          input:
            submitsAnalysis && full
              ? anchorAnalysisEvidence(toolCall.input, full.entries)
              : toolCall.input,
        },
      }),
      turns,
      ...(reasoningChars && { reasoningChars }),
      model: servedModel,
      usage,
    };
    if (!request.withMap || !full) return answer;

    return {
      ...answer,
      map: compileRunMap(full, {
        ...(config.mapCaps && { caps: config.mapCaps }),
      }),
      counts: full.counts,
    };
  };
}
