import { VeniceClient } from "./client.js";

/**
 * A client that replays recorded SSE bodies instead of calling Venice.
 *
 * This is how the agent is exercised with no API key and no network: tests,
 * the CLI demo and the desktop demo all drive the real loop, real tools and
 * real files — only the model is scripted.
 */
export function createReplayClient(responses: string[]): VeniceClient {
  let index = 0;
  const fetchImpl = (async () => {
    const body = responses[index++];
    if (body === undefined) {
      throw new Error("replay client ran out of scripted responses");
    }
    return new Response(toStream(body), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  }) as unknown as typeof fetch;

  return new VeniceClient({ apiKey: "replay", fetchImpl });
}

/** One assistant turn that is plain text and then stops. */
export function replayText(content: string): string {
  return event({ choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] }) + DONE;
}

/** One assistant turn that calls tools, optionally after saying something. */
export function replayToolCalls(
  calls: Array<{ name: string; args: unknown }>,
  preamble = "",
): string {
  let body = preamble ? event({ choices: [{ index: 0, delta: { content: preamble } }] }) : "";
  calls.forEach((call, index) => {
    body += event({
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index,
            id: `call_${index}`,
            type: "function",
            function: {
              name: call.name,
              arguments: typeof call.args === "string" ? call.args : JSON.stringify(call.args),
            },
          }],
        },
      }],
    });
  });
  return body + event({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + DONE;
}

const DONE = "data: [DONE]\n\n";

function event(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function toStream(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
}
