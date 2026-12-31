// Activity-side only: keep out of the workflow entry point.

import { anthropicTranscriptReader } from '../../adapters/thread/anthropic/transcript.ts';
import { googleGenAITranscriptReader } from '../../adapters/thread/google-genai/transcript.ts';
import { openaiTranscriptReader } from '../../adapters/thread/openai/transcript.ts';
import type { TranscriptReader } from './transcript.ts';

export function builtinTranscriptReaders(): TranscriptReader[] {
  return [
    anthropicTranscriptReader,
    openaiTranscriptReader,
    googleGenAITranscriptReader,
  ];
}
