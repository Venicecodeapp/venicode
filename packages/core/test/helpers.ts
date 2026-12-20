import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VeniceClient } from "@veniceapp/venice";
import type { ToolContext } from "../src/tools/types.js";

export async function tempProject(files: Record<string, string> = {}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "veniceapp-test-"));
  for (const [path, content] of Object.entries(files)) {
    const abs = join(dir, path);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  return dir;
}

export function ctxFor(cwd: string): ToolContext {
  return { cwd, readFiles: new Set<string>() };
}

export function streamOf(text: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(c) {
      c.enqueue(encoder.encode(text));
      c.close();
    },
  });
}

const DONE = "data: [DONE]\n\n";
const ev = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;

/** An assistant turn that is just text. */
export function says(text: string): string {
  return (
    ev({ choices: [{ index: 0, delta: { content: text }, finish_reason: "stop" }] }) + DONE
  );
}

/** An assistant turn that calls tools. */
export function callsTools(
  calls: Array<{ name: string; args: unknown; id?: string }>,
  preamble = "",
): string {
  let body = preamble
    ? ev({ choices: [{ index: 0, delta: { content: preamble } }] })
    : "";
  calls.forEach((c, index) => {
    body += ev({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index,
                id: c.id ?? `call_${index}`,
                type: "function",
                function: {
                  name: c.name,
                  arguments: typeof c.args === "string" ? c.args : JSON.stringify(c.args),
                },
              },
            ],
          },
        },
      ],
    });
  });
  body += ev({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }) + DONE;
  return body;
}

/** A client that replays a fixed script of assistant turns, in order. */
export function scriptedClient(script: string[]): {
  client: VeniceClient;
  requests: Array<Record<string, unknown>>;
} {
  const requests: Array<Record<string, unknown>> = [];
  let i = 0;
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(init.body as string));
    const body = script[i++];
    if (body === undefined) throw new Error("scripted client ran out of responses");
    return new Response(streamOf(body), { status: 200 });
  }) as unknown as typeof fetch;

  return { client: new VeniceClient({ apiKey: "test", fetchImpl }), requests };
}
