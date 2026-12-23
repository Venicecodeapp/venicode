import type { AgentEvent, AgentResult, CharterConfig } from "@venicode/core";

/**
 * One task scenario.
 *
 * A scenario is a small real repository, a task, a scripted model and an
 * assertion about what should be true afterwards. It drives the whole agent —
 * real files, real tools, real charter, real approvals — with only the model
 * replaced, so it tests the thing the user actually runs.
 */
export interface Scenario {
  name: string;
  /** What this proves, in one line. Printed in the report. */
  proves: string;
  files: Record<string, string>;
  task: string;
  /** Scripted model turns, in order. */
  script: string[];
  charter?: CharterConfig;
  contextLimit?: number;
  /** Ask for a check when code changed and nothing was run, as the apps do. */
  checkWork?: boolean;
  /** Answers the charter's "ask". Defaults to approving everything. */
  approve?: (tool: string, target: string) => boolean;
  /** Throw to fail. */
  check: (ctx: ScenarioContext) => void | Promise<void>;
}

export interface ScenarioContext {
  cwd: string;
  result: AgentResult;
  events: AgentEvent[];
  /** Read a file from the scenario's project. */
  read: (path: string) => Promise<string>;
  /** Tool calls the agent made, in order. */
  calls: Array<{ name: string; target: string; ok: boolean }>;
  /** The system prompt the agent built. */
  systemPrompt: string;
}

export function assert(condition: unknown, message: string): void {
  if (!condition) throw new Error(message);
}

export function assertIncludes(haystack: string, needle: string, what: string): void {
  assert(
    haystack.includes(needle),
    `${what}: expected to find ${JSON.stringify(needle)} in ${JSON.stringify(haystack.slice(0, 300))}`,
  );
}
