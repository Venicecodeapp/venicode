import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Agent, Charter, ToolRegistry, DEFAULT_TOOLS, type AgentEvent } from "@venicode/core";
import { createReplayClient } from "@venicode/venice";
import type { Scenario, ScenarioContext } from "./types.ts";
import { scenarios } from "./scenarios/index.ts";

/**
 * Harness: runs every scenario and reports n/n.
 *
 * Separate from the unit tests on purpose. Unit tests say a part works; this
 * says the assembled agent completes a task. It needs no API key and no
 * network — the model is a recording.
 */
async function runScenario(scenario: Scenario): Promise<void> {
  const cwd = await mkdtemp(join(tmpdir(), `venicode-harness-${scenario.name}-`));
  for (const [path, body] of Object.entries(scenario.files)) {
    const full = join(cwd, path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, body, "utf8");
  }

  const events: AgentEvent[] = [];
  const calls: ScenarioContext["calls"] = [];
  const agent = new Agent({
    client: createReplayClient(scenario.script),
    model: "harness-model",
    cwd,
    charter: scenario.charter ? new Charter(scenario.charter) : new Charter(),
    registry: new ToolRegistry(DEFAULT_TOOLS),
    ...(scenario.contextLimit ? { contextLimit: scenario.contextLimit } : {}),
    ...(scenario.checkWork ? { checkWork: true } : {}),
    approve: async (req) => scenario.approve?.(req.tool, req.target) ?? true,
    onEvent: (event) => {
      events.push(event);
      if (event.type === "tool-end") {
        calls.push({ name: event.name, target: event.target, ok: event.ok });
      }
    },
  });

  const result = await agent.run(scenario.task);

  await scenario.check({
    cwd,
    result,
    events,
    calls,
    systemPrompt: agent.messages.find((m) => m.role === "system")?.content ?? "",
    read: (path) => readFile(join(cwd, path), "utf8"),
  });
}

const only = process.argv.slice(2).filter((a) => !a.startsWith("-"));
const selected = only.length > 0 ? scenarios.filter((s) => only.includes(s.name)) : scenarios;

let passed = 0;
const failures: Array<{ name: string; error: Error }> = [];

for (const scenario of selected) {
  try {
    await runScenario(scenario);
    passed++;
    process.stdout.write(`  ✓ ${scenario.name.padEnd(26)} ${scenario.proves}\n`);
  } catch (err) {
    failures.push({ name: scenario.name, error: err as Error });
    process.stdout.write(`  ✗ ${scenario.name.padEnd(26)} ${scenario.proves}\n`);
  }
}

process.stdout.write(`\n${passed}/${selected.length} scenarios passed\n`);

for (const failure of failures) {
  process.stdout.write(`\n${failure.name}:\n  ${failure.error.message}\n`);
}

process.exit(failures.length === 0 ? 0 : 1);
