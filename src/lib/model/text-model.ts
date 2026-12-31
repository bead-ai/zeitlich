import type { TokenUsage } from '../types.ts';

export interface TextModelRequest {
  system?: string;
  prompt: string;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface TextModelResponse {
  text: string;
  /** The model that answered, as `<provider>:<model>`. */
  model?: string;
  usage?: TokenUsage;
}

/**
 * One prompt in, one answer out, outside any thread or workflow: what the
 * inspection tools need from a cheap model. An adapter implements it over its
 * provider client; a host passes one in.
 */
export interface TextModel {
  complete(request: TextModelRequest): Promise<TextModelResponse>;
}
