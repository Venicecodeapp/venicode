import { stat } from "node:fs/promises";
import picomatch from "picomatch";
import { z } from "zod";
import { defineTool } from "./types.js";
import { displayPath, resolvePath } from "./paths.js";
import { filesAt, IGNORING } from "./walk.js";

const MAX_RESULTS = 500;

export const globTool = defineTool({
  name: "glob",
  description:
    "Find files by glob pattern, e.g. **/*.ts or src/**/*.test.ts. " +
    "Returns paths sorted by most recently modified first.",
  mutates: false,
  schema: z.object({
    pattern: z.string().describe("Glob pattern"),
    path: z.string().optional().describe("Directory to search in; defaults to the working directory"),
  }),
  async execute({ pattern, path }, ctx) {
    const root = path ? resolvePath(ctx.cwd, path) : ctx.cwd;
    const { entries, ignoring } = await filesAt(root, path ?? ".");
    const matching = (options: picomatch.PicomatchOptions) => {
      const isMatch = picomatch(pattern, { dot: true, ...options });
      return entries.filter((e) => isMatch(e.rel));
    };

    let hits = matching({});
    // "app.ts" means the one at the top, but if there is none, the one wanted
    // is further down.
    if (hits.length === 0 && !pattern.includes("/")) hits = matching({ basename: true });
    if (hits.length === 0) return `No files match ${pattern}${ignoring ? `\n${IGNORING}` : ""}`;

    // mtime is only needed for the ones that matched — stat'ing the whole
    // tree would dominate the cost on a large repo.
    await Promise.all(
      hits.map(async (h) => {
        try {
          h.mtimeMs = (await stat(h.abs)).mtimeMs;
        } catch {
          h.mtimeMs = 0;
        }
      }),
    );
    hits.sort((a, b) => b.mtimeMs - a.mtimeMs);

    const shown = hits.slice(0, MAX_RESULTS).map((h) => displayPath(ctx.cwd, h.abs));
    const more = hits.length - shown.length;
    return more > 0 ? `${shown.join("\n")}\n… and ${more} more` : shown.join("\n");
  },
});
