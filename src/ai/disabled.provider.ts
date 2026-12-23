import {
  AiUnavailableError,
  type AiProvider,
  type ChatEvent,
  type StructuredResult,
} from './types.js';

/** Used when no API key is configured: every call fails fast, so callers use their fallbacks. */
export class DisabledProvider implements AiProvider {
  readonly id = 'disabled';
  readonly configured = false;

  generateStructured<T>(): Promise<StructuredResult<T>> {
    return Promise.reject(new AiUnavailableError());
  }

  // eslint-disable-next-line require-yield
  async *streamChat(): AsyncIterable<ChatEvent> {
    await Promise.resolve();
    throw new AiUnavailableError();
  }
}
