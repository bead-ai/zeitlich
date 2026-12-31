import { anthropicReaderView } from '../../adapters/thread/anthropic/reader-view.ts';
import { ADAPTER_ID as GOOGLE_GENAI_ADAPTER_ID } from '../../adapters/thread/google-genai/adapter-id.ts';
import { anthropicEnvelopeOf } from '../../adapters/thread/google-genai/anthropic-envelope.ts';
import { googleGenAIReaderView } from '../../adapters/thread/google-genai/reader-view.ts';
import { openaiReaderView } from '../../adapters/thread/openai/reader-view.ts';

type Envelope = Record<string, unknown>;

export interface ThreadReaderView {
  adapter: string;
  /** The envelope as a reader is shown it, or null when none of it is theirs. */
  view(stored: Envelope): Envelope | null;
}

const READER_VIEWS: readonly ThreadReaderView[] = [
  anthropicReaderView,
  openaiReaderView,
  googleGenAIReaderView,
];

const isRecord = (value: unknown): value is Envelope =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * A stored thread message, serialized as its adapter writes it, as a reader
 * of the thread is shown it: without what the session or the run told the
 * model alone, and with `notices` naming what a reader is told in its place.
 * Null when nothing of the message is for a reader.
 */
export function readerMessage(
  adapter: string | null,
  serialized: string,
): string | null {
  const view = READER_VIEWS.find((reader) => reader.adapter === adapter);
  if (!view) return serialized;
  const stored: unknown = JSON.parse(serialized);
  if (!isRecord(stored)) return serialized;
  const shown = view.view(stored);
  return shown === null ? null : JSON.stringify(shown);
}

/**
 * As {@link readerMessage}, with a Gemini thread's message rebuilt in the
 * Anthropic envelope, for a reader that parses only that shape. Other
 * adapters' messages are shown as `readerMessage` shows them.
 */
export function anthropicReaderMessage(
  adapter: string | null,
  serialized: string,
): string | null {
  const shown = readerMessage(adapter, serialized);
  if (shown === null || adapter !== GOOGLE_GENAI_ADAPTER_ID) return shown;
  const stored: unknown = JSON.parse(shown);
  if (!isRecord(stored)) return shown;
  const envelope = anthropicEnvelopeOf(stored);
  return envelope === null ? null : JSON.stringify(envelope);
}
