import { zodToJsonSchema } from "zod-to-json-schema";
import type { ToolDef } from "@veniceapp/venice";
import type { Tool } from "./types.js";
import { readTool } from "./read.js";
import { writeTool } from "./write.js";
import { editTool } from "./edit.js";
import { bashTool } from "./bash.js";
import { globTool } from "./glob.js";
import { grepTool } from "./grep.js";

/** The six tools that make an agent feel like an agent. */
export const DEFAULT_TOOLS: Tool[] = [
  readTool, writeTool, editTool, bashTool, globTool, grepTool,
];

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
        parameters:
          t.jsonSchema ??
          (zodToJsonSchema(t.schema, { target: "openApi3" }) as Record<string, unknown>),
      },
    }));
  }
}

export { readTool, writeTool, editTool, bashTool, globTool, grepTool };
