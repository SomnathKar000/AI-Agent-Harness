/**
 * A Server-Sent Events reader built on fetch.
 *
 * `EventSource` would be the obvious choice and cannot be used: it sends no custom headers,
 * and every API route sits behind a bearer hook. Putting the token in the query string
 * instead would write it into access logs and browser history, so the dashboard reads the
 * stream with fetch and does the framing itself.
 *
 * Which makes chunk boundaries this module's problem. A frame can be split anywhere — in
 * the middle of a field name, or in the middle of a multi-byte character — so the decoder
 * is streaming and the buffer persists across reads.
 */

export interface SseEvent {
  event: string;
  data: unknown;
}

const FRAME_SEPARATOR = /\r?\n\r?\n/;

/**
 * Pulls every complete frame out of `buffer`, returning the unfinished remainder.
 *
 * An unterminated trailing frame is deliberately kept rather than guessed at: it is almost
 * certainly mid-transmission, and half an event is worse than no event.
 */
export function parseSseBuffer(buffer: string): { events: SseEvent[]; rest: string } {
  const events: SseEvent[] = [];
  let rest = buffer;

  for (;;) {
    const match = FRAME_SEPARATOR.exec(rest);
    if (!match) break;

    const raw = rest.slice(0, match.index);
    rest = rest.slice(match.index + match[0].length);

    const parsed = parseFrame(raw);
    if (parsed) events.push(parsed);
  }

  return { events, rest };
}

function parseFrame(raw: string): SseEvent | null {
  let event = 'message';
  const dataLines: string[] = [];

  for (const line of raw.split(/\r?\n/)) {
    if (line.length === 0 || line.startsWith(':')) continue; // comment / keep-alive
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');

    if (field === 'event') event = value;
    else if (field === 'data') dataLines.push(value);
  }

  if (dataLines.length === 0) return null;

  const text = dataLines.join('\n');
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    // Not every producer sends JSON, and a malformed payload must not kill a live stream.
    data = text;
  }
  return { event, data };
}

/**
 * Reads a byte stream to completion, calling `onEvent` for each frame.
 *
 * Resolves when the stream ends or `signal` aborts. Errors from the stream propagate; an
 * `error` *event* is passed through like any other, because deciding what it means belongs
 * to the caller.
 */
export async function readSseStream(
  stream: ReadableStream<Uint8Array>,
  onEvent: (event: SseEvent) => void,
  signal?: AbortSignal
): Promise<void> {
  const reader = stream.getReader();
  // `stream: true` is what makes a character split across two chunks survive.
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      if (signal?.aborted) break;

      const { done, value } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });
      const { events, rest } = parseSseBuffer(buffer);
      buffer = rest;

      for (const event of events) {
        onEvent(event);
        if (signal?.aborted) return;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released; nothing to do.
    }
  }
}
