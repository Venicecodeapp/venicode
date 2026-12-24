import { z } from "zod";
import type { ToolDef } from "@venicode/venice";
import type { Tool } from "./types.js";
import { readTool } from "./read.js";
import { writeTool } from "./write.js";
import { editTool } from "./edit.js";
import { bashTool } from "./bash.js";
import { globTool } from "./glob.js";
import { grepTool } from "./grep.js";
import { todoTool } from "./todo.js";
import { exploreTool } from "./explore.js";
import { fetchTool } from "./fetch.js";
import { searchTool } from "./search.js";
import { processTool } from "./process.js";
import { notebookTool } from "./notebook.js";

/** What every session has. MCP servers add to it. */
export const DEFAULT_TOOLS: Tool[] = [
  readTool, writeTool, editTool, notebookTool, bashTool, processTool, globTool, grepTool, todoTool, exploreTool, fetchTool, searchTool,
];

/** What a helper gets: enough to look, nothing to change or to ask about. */
export const LOOKING_TOOLS: Tool[] = [readTool, globTool, grepTool];

export class ToolRegistry {
  private readonly byName = new Map<string, Tool>();

  constructor(tools: Tool[] = DEFAULT_TOOLS) {
    for (const t of tools) this.byName.set(t.name, t);
  }

  get(name: string): Tool | undefined {
    return this.byName.get(name);
  }

  list(): Tool[] {
    return [...this.byName.values()];
  }

  /** One source of truth: the same zod schema validates input and describes the API. */
  definitions(): ToolDef[] {
    return this.list().map((t) => ({
      type: "function" as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.jsonSchema ?? toJsonSchema(t.schema),
      },
    }));
  }
}

/** `input`: the model fills in arguments, so a field with a default is optional. */
function toJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = z.toJSONSchema(schema, {
    io: "input",
    // zod states the largest safe integer as a limit; to a model it is noise.
    override: ({ jsonSchema }) => {
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
    },
  });
  return { ...rest, additionalProperties: false };
}

export { readTool, writeTool, editTool, notebookTool, bashTool, processTool, globTool, grepTool, todoTool, exploreTool, fetchTool, searchTool };
