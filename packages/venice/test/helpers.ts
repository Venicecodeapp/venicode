/** Build a byte stream from arbitrary string pieces, to simulate network reads. */
export function streamOf(...pieces: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const p of pieces) controller.enqueue(encoder.encode(p));
      controller.close();
    },
  });
}

export function sse(obj: unknown): string {
  return `data: ${JSON.stringify(obj)}\n\n`;
}

export const DONE = "data: [DONE]\n\n";

/** A fetch that replays a recorded SSE body. */
export function fakeFetch(body: string, init: { status?: number } = {}): typeof fetch {
  return (async () => {
    const status = init.status ?? 200;
    return new Response(status === 200 ? streamOf(body) : body, {
      status,
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;
}
