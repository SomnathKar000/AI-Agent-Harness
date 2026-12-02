import { describe, it, expect } from 'vitest';
import { parseSseBuffer, readSseStream } from '../src/api/sse';
import type { SseEvent } from '../src/api/sse';

function streamOf(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

/**
 * The browser cannot use `EventSource` here: every API route sits behind a bearer hook and
 * EventSource cannot set headers. So the dashboard reads `GET /tasks/:id/logs` with fetch
 * and parses the SSE framing itself — which means the framing is this app's problem, and
 * the chunk boundaries of a real network stream are where it would break.
 */
describe('parseSseBuffer', () => {
  it('parses one complete frame', () => {
    const { events, rest } = parseSseBuffer('event: step\ndata: {"idx":1}\n\n');
    expect(events).toEqual([{ event: 'step', data: { idx: 1 } }]);
    expect(rest).toBe('');
  });

  it('parses several frames in one buffer', () => {
    const { events } = parseSseBuffer(
      'event: status\ndata: {"status":"running"}\n\nevent: step\ndata: {"idx":2}\n\n'
    );
    expect(events.map((e) => e.event)).toEqual(['status', 'step']);
  });

  it('holds back a frame that is not terminated yet', () => {
    const { events, rest } = parseSseBuffer('event: step\ndata: {"idx":1}');
    expect(events).toEqual([]);
    expect(rest).toBe('event: step\ndata: {"idx":1}');
  });

  it('joins multi-line data, as the SSE spec requires', () => {
    const { events } = parseSseBuffer('event: step\ndata: {"a":1,\ndata: "b":2}\n\n');
    expect(events).toEqual([{ event: 'step', data: { a: 1, b: 2 } }]);
  });

  it('defaults the event name to message when the frame has none', () => {
    const { events } = parseSseBuffer('data: {"hello":true}\n\n');
    expect(events[0].event).toBe('message');
  });

  it('ignores comment lines and blank padding', () => {
    const { events } = parseSseBuffer(': keep-alive\n\nevent: step\ndata: {"idx":1}\n\n');
    expect(events).toEqual([{ event: 'step', data: { idx: 1 } }]);
  });

  it('surfaces unparseable data as raw rather than throwing mid-stream', () => {
    const { events } = parseSseBuffer('event: step\ndata: not-json\n\n');
    expect(events.length).toBe(1);
    expect(events[0].data).toBe('not-json');
  });

  it('tolerates CRLF line endings', () => {
    const { events } = parseSseBuffer('event: step\r\ndata: {"idx":3}\r\n\r\n');
    expect(events).toEqual([{ event: 'step', data: { idx: 3 } }]);
  });
});

describe('readSseStream', () => {
  async function collect(chunks: string[]): Promise<SseEvent[]> {
    const seen: SseEvent[] = [];
    await readSseStream(streamOf(chunks), (event) => seen.push(event));
    return seen;
  }

  it('delivers events in order', async () => {
    const seen = await collect([
      'event: status\ndata: {"status":"queued"}\n\n',
      'event: step\ndata: {"idx":1}\n\n',
      'event: status\ndata: {"status":"running"}\n\n',
    ]);
    expect(seen.map((e) => e.event)).toEqual(['status', 'step', 'status']);
  });

  it('reassembles a frame split across chunk boundaries', async () => {
    // This is the case a naive per-chunk parser gets wrong, and the network decides where
    // the boundary falls.
    const seen = await collect(['event: st', 'ep\ndata: {"idx', '":7}\n', '\n']);
    expect(seen).toEqual([{ event: 'step', data: { idx: 7 } }]);
  });

  it('delivers a frame split mid-way through a multi-byte character', async () => {
    const encoder = new TextEncoder();
    const bytes = encoder.encode('event: step\ndata: {"msg":"café"}\n\n');
    const cut = bytes.indexOf(0xc3); // the first byte of é
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, cut + 1));
        controller.enqueue(bytes.slice(cut + 1));
        controller.close();
      },
    });
    const seen: SseEvent[] = [];
    await readSseStream(stream, (e) => seen.push(e));
    expect(seen).toEqual([{ event: 'step', data: { msg: 'café' } }]);
  });

  it('ends when the stream closes, without inventing a final event', async () => {
    const seen = await collect(['event: step\ndata: {"idx":1}\n\n']);
    expect(seen.length).toBe(1);
  });

  it('drops a trailing unterminated frame rather than guessing at it', async () => {
    const seen = await collect(['event: step\ndata: {"idx":1}\n\n', 'event: step\ndata: {"i']);
    expect(seen.length).toBe(1);
  });

  it('stops early when the abort signal fires', async () => {
    const controller = new AbortController();
    const seen: SseEvent[] = [];
    await readSseStream(
      streamOf([
        'event: step\ndata: {"idx":1}\n\n',
        'event: step\ndata: {"idx":2}\n\n',
        'event: step\ndata: {"idx":3}\n\n',
      ]),
      (event) => {
        seen.push(event);
        controller.abort();
      },
      controller.signal
    );
    expect(seen.length).toBe(1);
  });

  it('passes an error event through like any other, for the caller to decide on', async () => {
    const seen = await collect(['event: error\ndata: {"message":"task disappeared"}\n\n']);
    expect(seen[0].event).toBe('error');
    expect(seen[0].data).toEqual({ message: 'task disappeared' });
  });
});
