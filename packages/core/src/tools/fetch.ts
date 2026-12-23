import { z } from "zod";
import { htmlToText } from "./html.js";
import { defineTool, ToolError } from "./types.js";

export { htmlToText };

const TIMEOUT_MS = 20_000;
const MAX_BYTES = 3 * 1024 * 1024;
const MAX_CHARS = 40_000;
const MAX_HOPS = 5;
const READABLE = /^(?:text\/|application\/(?:json|xml|xhtml\+xml|javascript|x-javascript|yaml|x-yaml|toml|x-ndjson)|[\w.]+\/[\w.-]+\+(?:json|xml))/i;

/** The address as it will really be used: what the user is shown and what a rule is matched against. */
export function addressOf(url: unknown): string {
  try {
    return new URL(String(url)).href;
  } catch {
    return String(url);
  }
}

/**
 * Read one page. The request goes from the user's computer straight to that
 * site, not through Venice, so the user is asked for every address, and a
 * redirect to another site is a new address.
 */
export const fetchTool = defineTool({
  name: "fetch",
  description:
    "Read a web page or a text file by its address, as plain text. For documentation, release notes or an issue. " +
    "It cannot search the web, sign in or run scripts. The user is asked for each address. " +
    "Never put code or anything about the project into the address.",
  mutates: false,
  schema: z.object({
    url: z.string().describe("The full address, starting with https://"),
    offset: z.number().int().min(0).optional().describe("Where to go on in a page that came in parts"),
  }),
  async execute({ url, offset = 0 }, ctx) {
    let at = checked(url);
    const limit = AbortSignal.timeout(TIMEOUT_MS);
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, limit]) : limit;
    try {
      for (let hop = 0; ; hop++) {
        const res = await fetch(at, {
          redirect: "manual",
          signal,
          headers: { accept: "text/markdown, text/plain, text/html;q=0.9, */*;q=0.5", "user-agent": "venicode (+https://venicode.com)" },
        });
        const to = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
        if (to !== null) {
          await res.body?.cancel();
          const next = checked(new URL(to, at).href);
          if (!sameSite(at, next)) {
            throw new ToolError(`${at.href} leads to ${next.href}`, "That is another site. Fetch that address if you need it.");
          }
          if (hop >= MAX_HOPS) throw new ToolError(`${url} redirects too many times`);
          at = next;
          continue;
        }

        const type = res.headers.get("content-type") ?? "text/plain";
        if (!res.ok || !READABLE.test(type)) {
          await res.body?.cancel();
          throw res.ok
            ? new ToolError(`${at.href} is ${type.split(";")[0]}, not text`)
            : new ToolError(`${at.host} answered ${res.status} for ${at.href}`, "Check the address, or look for the page from the site's start page.");
        }
        const { bytes, whole } = await readUpTo(res, MAX_BYTES);
        return page(at.href, asText(bytes, type, at.href), offset, whole);
      }
    } catch (err) {
      if (err instanceof ToolError) throw err;
      if (ctx.signal?.aborted) throw new ToolError("Interrupted");
      if (limit.aborted) throw new ToolError(`${at.host} did not answer within ${TIMEOUT_MS / 1000} seconds`);
      const { message, cause } = err as Error & { cause?: { message?: string } };
      throw new ToolError(`Could not reach ${at.host}: ${cause?.message || message}`);
    }
  },
});

function checked(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ToolError(`Not a web address: ${url}`, "Give all of it, starting with https://");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new ToolError(`Only http and https addresses can be read, not ${parsed.protocol}`);
  if (parsed.username || parsed.password) throw new ToolError("An address with a name or password in it is not fetched");
  return parsed;
}

/** http to https and with or without "www." is still the same site; another port is not. */
function sameSite(from: URL, to: URL): boolean {
  const bare = (url: URL): string => `${url.hostname.replace(/^www\./, "")}:${url.port}`;
  return bare(from) === bare(to) && !(from.protocol === "https:" && to.protocol === "http:");
}

async function readUpTo(res: Response, max: number): Promise<{ bytes: Uint8Array; whole: boolean }> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    // Leaving the loop early closes the connection.
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
      size += chunk.length;
      if (size >= max) break;
    }
  }
  return { bytes: Buffer.concat(chunks).subarray(0, max), whole: size < max };
}

function asText(bytes: Uint8Array, type: string, base: string): string {
  const start = Buffer.from(bytes.subarray(0, 2048)).toString("latin1");
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] ?? /<meta[^>]{0,200}charset=["']?([\w-]+)/i.exec(start)?.[1] ?? "utf-8";
  const text = decode(bytes, charset);
  return /html/i.test(type) ? htmlToText(text, base) : text;
}

function decode(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return new TextDecoder().decode(bytes); // a charset nobody knows
  }
}

function page(address: string, text: string, offset: number, whole: boolean): string {
  if (text.trim() === "") return `${address}\n\n(There is no text on this page. It may be drawn by scripts, which are not run.)`;
  const part = text.slice(offset, offset + MAX_CHARS);
  const left = text.length - offset - part.length;
  const more = left > 0 ? `\n\n… ${left} more characters. Go on with offset: ${offset + MAX_CHARS}` : whole ? "" : "\n\n… the page is longer than can be read.";
  return `${address}\n\n${part}${more}`;
}
