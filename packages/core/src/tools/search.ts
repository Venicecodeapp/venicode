import { z } from "zod";
import { defineTool, ToolError } from "./types.js";

const MOST = 20;
const SNIPPET = 320;

/** One line of somebody else's text: no line breaks, no control characters, not too long. */
function line(text: string, most: number): string {
  const flat = text.replace(/[\p{C}\s]+/gu, " ").trim();
  return flat.length > most ? `${flat.slice(0, most - 1)}…` : flat;
}

/**
 * Find pages on the web. The query goes to Venice and from there to a search
 * engine, in plain text at every tier, so the user is asked for every query.
 * What comes back is a list to choose from; `fetch` reads the page.
 */
export const searchTool = defineTool({
  name: "search",
  description:
    "Search the web. You get titles, addresses and a few lines of each result; read the one you need with fetch. " +
    "For documentation, an error message or a release note you have no address for. " +
    "The user is asked for each query, and it leaves their computer as plain text: " +
    "never put code, file names, secrets or anything else about the project into it.",
  mutates: false,
  schema: z.object({
    query: z.string().trim().min(1).max(400).describe("What to look for, as you would type it into a search engine"),
    limit: z.number().int().min(1).max(MOST).optional().describe("How many results, 8 if you do not say"),
  }),
  async execute({ query, limit = 8 }, ctx) {
    if (!ctx.search) throw new ToolError("There is no web search here");
    let results;
    try {
      results = await ctx.search(query, limit);
    } catch (err) {
      if (ctx.signal?.aborted) throw new ToolError("Interrupted");
      throw new ToolError(`The search did not work: ${(err as Error).message}`, "If you know an address, read it with fetch.");
    }
    if (results.length === 0) return `Nothing found for "${query}". Try other words.`;
    return results
      .slice(0, limit)
      .map((r, i) => {
        const about = [r.date ? line(r.date, 40) : "", line(r.content, SNIPPET)].filter(Boolean).join(" · ");
        return `${i + 1}. ${line(r.title, 160) || "(no title)"}\n   ${line(r.url, 500)}${about ? `\n   ${about}` : ""}`;
      })
      .join("\n\n");
  },
});
