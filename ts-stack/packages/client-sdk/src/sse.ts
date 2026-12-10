import { createParser, type EventSourceMessage } from "eventsource-parser";

export interface ConsumeEventStreamOptions {
  onEvent: (event: EventSourceMessage) => void;
  onId?: (id: string) => void;
  onError?: (error: Error) => void;
}

/**
 * Consumes a `text/event-stream` body through the spec-compliant
 * `eventsource-parser`, which owns frame splitting, CRLF handling, multi-line
 * `data:` fields, comments, and reconnect ids.
 */
export async function consumeEventStream(
  body: ReadableStream<Uint8Array>,
  options: ConsumeEventStreamOptions,
): Promise<void> {
  const parser = createParser({
    onEvent: options.onEvent,
    onId: options.onId,
    onError: (error) => options.onError?.(new Error(String(error))),
  });
  const reader = body.getReader();
  const decoder = new TextDecoder();

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parser.feed(decoder.decode(value, { stream: true }));
    }
    parser.feed(decoder.decode());
  } finally {
    reader.releaseLock();
  }
}
