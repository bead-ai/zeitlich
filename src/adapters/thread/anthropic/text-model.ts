import {
  classifyLlmThrow,
  unusableAnthropicResponse,
} from '../../../shared/errors/index.ts';
import type { IntegrationSource } from '../../../shared/metrics.ts';

import type {
  TextModel,
  TextModelRequest,
} from '../../../lib/model/text-model.ts';
import {
  type AnthropicMessagesClient,
  type AnthropicModelSpec,
  type AnthropicProvider,
  DEFAULT_ANTHROPIC_PROVIDER,
  resolveAnthropicModel,
} from './client.ts';
import { toAnthropicUsage } from './model-invoker.ts';

import type Anthropic from '@anthropic-ai/sdk';

const SOURCE = 'anthropic' satisfies IntegrationSource;

export const DEFAULT_TEXT_MODEL_MAX_TOKENS = 4_096;

export interface AnthropicTextModelConfig {
  client: AnthropicMessagesClient;
  model: AnthropicModelSpec;
  provider?: AnthropicProvider;
  /** Output tokens per call unless the request says otherwise. */
  maxTokens?: number;
}

/**
 * A {@link TextModel} over the Anthropic client: one user message, the text
 * blocks of the answer joined. Runs outside Temporal, so a provider failure
 * leaves as the classified failure itself rather than an application failure.
 */
export function createAnthropicTextModel(
  config: AnthropicTextModelConfig,
): TextModel {
  const provider = config.provider ?? DEFAULT_ANTHROPIC_PROVIDER;
  const resolvedModel = resolveAnthropicModel(config.model, provider);
  const maxTokens = config.maxTokens ?? DEFAULT_TEXT_MODEL_MAX_TOKENS;

  return {
    async complete(request: TextModelRequest) {
      const params: Anthropic.Messages.MessageCreateParamsStreaming = {
        model: resolvedModel,
        max_tokens: request.maxTokens ?? maxTokens,
        messages: [{ role: 'user', content: request.prompt }],
        ...(request.system !== undefined && { system: request.system }),
        stream: true,
      };
      let response: Anthropic.Messages.Message;
      try {
        const stream = config.client.messages.stream(params, {
          ...(request.signal && { signal: request.signal }),
        });
        for await (const _event of stream) {
          // Drained so the stream completes; the final message is all that is read.
        }
        response = await stream.finalMessage();
      } catch (error) {
        throw classifyLlmThrow(error, { source: SOURCE }) ?? error;
      }
      const unusable = unusableAnthropicResponse(response, { source: SOURCE });
      if (unusable) throw unusable;
      return {
        text: response.content
          .filter(
            (block): block is Anthropic.Messages.TextBlock =>
              block.type === 'text',
          )
          .map((block) => block.text)
          .join(''),
        model: `${provider}:${response.model || resolvedModel}`,
        usage: toAnthropicUsage(response.usage),
      };
    },
  };
}
