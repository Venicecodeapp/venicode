import type { BrowserWindow } from "electron";

/** The window, reduced to what the main process sends it. */
export function fakeWindow() {
  const sent: { channel: string; payload: any }[] = [];
  const waiting: { channel: string; resolve: (payload: any) => void }[] = [];
  const window = {
    isDestroyed: () => false,
    webContents: {
      send(channel: string, payload: unknown) {
        sent.push({ channel, payload });
        const i = waiting.findIndex((w) => w.channel === channel);
        if (i !== -1) waiting.splice(i, 1)[0]!.resolve(payload);
      },
    },
  };
  return {
    window: window as unknown as BrowserWindow,
    sent,
    next: (channel: string) => new Promise<any>((resolve) => waiting.push({ channel, resolve })),
  };
}

/** Wait until something that happens a little later has happened. */
export async function until(happened: () => boolean, ms = 2000): Promise<void> {
  const end = Date.now() + ms;
  while (!happened()) {
    if (Date.now() > end) throw new Error("waited too long");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A request that never answers, and ends the way fetch does when its signal is aborted. */
export function hanging(signal?: AbortSignal | null): Promise<never> {
  return new Promise((_resolve, reject) => {
    const stop = (): void => reject(new DOMException("This operation was aborted", "AbortError"));
    if (signal?.aborted) stop();
    signal?.addEventListener("abort", stop);
  });
}

/** An answer that begins and then stays open until the request is aborted. */
export function unfinished(signal?: AbortSignal | null): Response {
  const first = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Starting" } }] })}\n\n`;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(first));
      signal?.addEventListener("abort", () => controller.error(new DOMException("This operation was aborted", "AbortError")));
    },
  });
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
