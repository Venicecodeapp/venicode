import type { z } from "zod";
import type { SearchResult } from "@venicode/venice";
import type { Changes } from "../changes.js";

export interface ToolContext {
  /** Everything resolves against this. */
  cwd: string;
  /**
   * Files the agent has actually read this session.
   * `edit` and overwriting `write` refuse to touch anything not in here —
   * blind edits are the number one cause of destroyed work.
   */
  readFiles: Set<string>;
  /** What each of those files held when it was last seen, as a fingerprint. */
  seen?: Map<string, string>;
  signal?: AbortSignal;
  /**
   * True for a file no tool may open. Tools that read many files themselves
   * (grep) must ask this per file: the charter only ever sees their root.
   */
  isSecret?: (absPath: string) => boolean;
  /** Answers a question about the code in a conversation of its own. */
  explore?: (task: string) => Promise<string>;
  /** Searches the web, through whoever the session talks to. */
  search?: (query: string, limit: number) => Promise<SearchResult[]>;
  /** Told before a file is written, so the change can be undone. */
  changes?: Pick<Changes, "record">;
}

export class ToolError extends Error {
  override readonly name = "ToolError";
  constructor(message: string, readonly hint?: string) {
    super(message);
  }
  /** What the model sees. Errors are feedback, not crashes. */
  toModel(): string {
    return this.hint ? `Error: ${this.message}\nHint: ${this.hint}` : `Error: ${this.message}`;
  }
}

export interface Tool<S extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  schema: S;
  /** Mutating tools run one at a time; read-only tools run in parallel. */
  mutates: boolean;
  /**
   * Overrides the schema sent to the model.
   *
   * Built-in tools derive it from `schema`, which keeps validation and the
   * published API in step. Tools that come from elsewhere — an MCP server —
   * already have a JSON Schema of their own, and translating it into zod and
   * back would only lose detail.
   */
  jsonSchema?: Record<string, unknown>;
  execute(input: z.infer<S>, ctx: ToolContext): Promise<string>;
}

export function defineTool<S extends z.ZodTypeAny>(t: Tool<S>): Tool<S> {
  return t;
}
