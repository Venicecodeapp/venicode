# @veniceapp/core

The veniceapp agent, headless: the tool loop, six tools, the permission layer, diff
previews, append-only session records and context compaction. No terminal, no
UI, no opinions about how you talk to the user.

```ts
import { Agent, Charter, ToolRegistry, DEFAULT_TOOLS } from "@veniceapp/core";

const agent = new Agent({
  client,                       // @veniceapp/venice, or anything with the same chat()
  model,
  cwd: process.cwd(),
  charter: await Charter.load(process.cwd()),
  registry: new ToolRegistry(DEFAULT_TOOLS),
  contextLimit: 131_072,        // compaction happens at 75% of this
  approve: async (req) => showTheDiffAndAsk(req),
  onEvent: (event) => render(event),
});

const result = await agent.run("fix the failing test");
```

Rules it enforces for you:

- **Read before edit.** `edit` and overwriting `write` refuse a file the agent
  has not read this session.
- **Hard denials.** Secrets cannot be read at any privilege, approval included.
- **Unknown tools are not trusted.** Anything added later — an MCP server —
  needs approval by default.
- **The task is never summarised away.** Compaction folds older turns into a
  summary but keeps the task verbatim, never orphans a tool exchange, and trims
  a single tool result too large to keep.

Extracted from [veniceapp](https://github.com/Venicecodeapp/veniceapp). Node 22+. MIT.
