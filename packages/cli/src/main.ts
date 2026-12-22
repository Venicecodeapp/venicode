import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  VeniceClient,
  createReplayClient,
  type PrivacyTier,
  PrivacyUnavailableError,
  isTier,
  parseTier,
  pickCodingModel,
  weakensTier,
  VeniceHttpError,
} from "@venicode/venice";
import {
  Agent,
  Charter,
  Daybook,
  DEFAULT_TOOLS,
  DEMO_TASK,
  McpHub,
  ToolRegistry,
  createDemoProject,
  demoScript,
  loadMcpConfig,
  migrateUserDir,
  describeServers,
  hasServers,
  isProjectTrusted,
  trustProject,
  type AgentResult,
  type McpConfig,
} from "@venicode/core";
import { createInterface } from "node:readline/promises";
import { loadApiKey } from "./env.js";
import { makeApprover } from "./approve.js";
import { renderEvent, statusLine, bold, dim, red, yellow } from "./ui.js";
import { checkForUpdate, formatNotice } from "./update.js";
import { startTui, type TuiHandle } from "./tui/run.js";
import { dollars } from "./tui/render.js";
import { isCommand, runCommand } from "./commands.js";
import { parseCli } from "./args.js";

export const VERSION = "0.1.0";

const USAGE = `
${bold("venicode")} — masked coding agent

  venicode                       start an interactive session
  venicode "<task>"              run one task and exit
  venicode --resume              continue the most recent session
  venicode --resume <id> "<task>"  continue a specific session
  venicode --sessions            list sessions in this directory
  venicode --demo                run the agent on a throwaway project, no API key needed

Options
  --model <id>       model to use (default: the catalogue's pick for code at your tier)
  --privacy <tier>   open | private | tee | sealed   (default: private)
  --cwd <path>       working directory
  --max-turns <n>    stop after n turns (default: 50)
  --yes              approve every tool call (hard denials still apply)
  --unbound          use the uncensored model
  --interactive, -i  keep the session open after the task instead of exiting
  --plain            stream to stdout instead of the full-screen interface
  --no-update-check  skip the version check (also: VENICODE_NO_UPDATE_CHECK=1, CI)
  --version
  --help

In an interactive session: /help /charter /ledger /cost /model /privacy /resume /clear /exit
Enter sends · \\ or Alt-Enter for a new line · up arrow for history · Ctrl-C interrupts
`;

export async function main(argv: string[]): Promise<number> {
  const { values, positionals, resumeId, updateCheck } = parseCli(argv);

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  // Before anything reads ~/.venicode: bring over ~/.bauta from before the
  // rename, once.
  await migrateUserDir();

  // Kicked off here and awaited at the very end: the check must never delay
  // the task, and a slow or dead endpoint must never block it either.
  // The demo promises no network at all, so it does not check either.
  const update = checkForUpdate({ current: VERSION, disabled: !updateCheck || values.demo });
  // The demo runs through exactly the same path as a real session — same
  // interface, same charter, same approvals — with the model replaced by a
  // recording and the project thrown away afterwards. Routing it anywhere else
  // would mean demonstrating code the user does not actually run.
  const demo = values.demo;
  const cwd = demo ? await createDemoProject() : values.cwd ?? process.cwd();

  if (values.sessions) return listSessions(cwd);

  const task = demo ? positionals.join(" ").trim() || DEMO_TASK : positionals.join(" ").trim();
  // No task and no terminal to ask at: there is nothing to do but explain.
  if (!task && !resumeId && !(process.stdout.isTTY === true && process.stdin.isTTY === true && !values.plain)) {
    process.stdout.write(USAGE);
    return 1;
  }
  const apiKey = demo ? "demo" : await loadApiKey(cwd);
  if (!apiKey) {
    process.stderr.write(
      `${red("No Venice API key.")}\n` +
        `Set VENICE_API_KEY, or put it in .env.local next to the project.\n` +
        `Get one at https://venice.ai/settings/api\n\n` +
        `${dim("To see the agent work without a key: venicode --demo")}\n`,
    );
    return 1;
  }

  // A tier the user typed is checked against the four that exist. A typo must
  // not slip past the privacy checks, which compare positions on the ladder.
  let requestedTier: PrivacyTier | null = null;
  if (values.privacy !== undefined) {
    try {
      requestedTier = parseTier(values.privacy);
    } catch (err) {
      process.stderr.write(`${red("Refusing to run.")} ${(err as Error).message}
`);
      return 2;
    }
  }

  // A resumed ridotto keeps the tier it was recorded at: resuming replays the
  // whole transcript, so a lower tier would send all of it at that tier.
  let reopened: Daybook | null = null;
  if (resumeId) {
    reopened = resumeId === "latest" ? await Daybook.latest(cwd) : await Daybook.open(cwd, resumeId).catch(() => null);
    if (!reopened) {
      process.stderr.write(`${red("No session to resume here.")} ${dim("Try venicode --sessions")}
`);
      return 1;
    }
  }
  const recordedTier = reopened && isTier(reopened.info.tier) ? reopened.info.tier : null;
  if (requestedTier && weakensTier(recordedTier, requestedTier)) {
    process.stderr.write(
      `${red("Refusing to run.")} This ridotto was recorded at "${recordedTier}"; resuming at "${requestedTier}" would resend its transcript at a weaker tier.
` +
        `${dim("Start a new session for that, or resume at the recorded tier.")}
`,
    );
    return 1;
  }

  let tier: PrivacyTier = requestedTier ?? recordedTier ?? "private";
  let client = demo ? createReplayClient(demoScript()) : new VeniceClient({ apiKey, tier });

  let chosenModel = values.model ?? reopened?.info.model ?? null;
  let contextLimit: number | undefined;
  if (demo) {
    chosenModel = "demo-model";
    process.stdout.write(
      `${bold("venicode demo")} ${dim("— recorded model, real tools, real files")}\n` +
        `${dim(`project: ${cwd}`)}\n\n`,
    );
  }
  try {
    if (demo) throw new DemoSkip();
    const models = await client.models();
    if (values.unbound) {
      const uncensored = [...models.values()].find((m) => m.traits.includes("most_uncensored"));
      if (!uncensored) {
        process.stderr.write(`${red("No model in the catalogue has the most_uncensored trait.")}\n`);
        return 1;
      }
      chosenModel = uncensored.id;
    }
    if (!chosenModel) {
      const candidate = pickCodingModel(models, tier);
      if (!candidate) {
        process.stderr.write(`${red(`No model in the catalogue meets "${tier}" and can call tools.`)}\n`);
        return 1;
      }
      chosenModel = candidate.id;
    }
    contextLimit = models.get(chosenModel)?.contextLength ?? undefined;
    // Fail closed before any prompt text is sent anywhere.
    await client.verifyTier(chosenModel);
  } catch (err) {
    // The demo has no catalogue to ask and no tier to verify.
    if (!(err instanceof DemoSkip)) {
    if (err instanceof PrivacyUnavailableError) {
      process.stderr.write(
        `${red("Refusing to run.")} ${err.message}\n` +
          `${dim("venicode does not quietly fall back to a weaker tier. Pick another model or lower --privacy deliberately.")}\n`,
      );
      return 1;
    }
    if (err instanceof VeniceHttpError && err.isAuth) {
      process.stderr.write(`${red("Venice rejected the API key.")}\n`);
      return 1;
    }
    throw err;
    }
  }

  // Past the catalogue check the model is settled. The guard is not reachable
  // in practice — every branch above either sets one or returns — but it keeps
  // the rest of the function honest about working with a real model id.
  if (!chosenModel) {
    process.stderr.write(`${red("No model was chosen.")}\n`);
    return 1;
  }
  let model: string = chosenModel;

  // Before anything is recorded or started: a charter that cannot be read
  // stops the run, and should not leave an empty session behind.
  const charter = await Charter.load(cwd);
  if (charter.ignoredRules.length > 0) {
    process.stderr.write(
      `${yellow(`Ignored ${charter.ignoredRules.length} allow rule(s) in .venicode/charter.json.`)} ` +
        `${dim("A project can only tighten the charter; put rules you trust in ~/.venicode/charter.json.")}\n`,
    );
  }

  let daybook: Daybook;
  if (reopened) {
    daybook = reopened;
    await daybook.raiseTier(tier);
    process.stdout.write(
      `${dim(`resumed ridotto ${daybook.id} — ${daybook.messages.length} messages, ${daybook.info.turns} turns`)}\n`,
    );
  } else {
    daybook = await Daybook.create(cwd, { cwd, model, tier, task });
  }

  // MCP servers from .venicode/mcp.json. One that will not start is reported and
  // skipped; the session continues with the tools that did come up.
  const mcp = await McpHub.connect(await trustedMcpConfig(cwd), { cwd });
  for (const failure of mcp.errors) {
    process.stderr.write(`${yellow(`MCP server "${failure.server}" did not start.`)} ${dim(failure.message)}\n`);
  }
  if (mcp.tools().length > 0) {
    process.stdout.write(`${dim(`${mcp.tools().length} MCP tools available`)}\n`);
  }

  const registry = new ToolRegistry([...DEFAULT_TOOLS, ...mcp.tools()]);

  // The full-screen interface needs a real terminal. In a pipe, a CI job or
  // behind --plain it would emit redraw escapes into the log, so fall back.
  // Both ends must be a terminal: with stdin redirected, ink cannot enter raw
  // mode and the process would hang instead of running the task.
  const useTui = !values.plain && process.stdout.isTTY === true && process.stdin.isTTY === true;
  // With no task to run, the only sensible thing is to ask for one — but only
  // if there is somebody at a terminal to ask. `-i` keeps the session open
  // after a task given on the command line.
  const interactive = useTui && (!task || values.interactive);

  let tuiRef: TuiHandle | null = null;
  let controller = new AbortController();
  let interrupted = false;
  const onInterrupt = (): void => {
    if (interrupted) process.exit(130);
    interrupted = true;
    controller.abort();
    if (tuiRef) tuiRef.setInterrupting(true);
    else process.stdout.write(`\n${yellow("Interrupting… press Ctrl-C again to quit.")}\n`);
  };
  process.on("SIGINT", onInterrupt);

  const tui = useTui
    ? startTui({
        tier,
        model,
        version: VERSION,
        contextLimit: contextLimit ?? null,
        ridotto: daybook.id,
        costUsd: daybook.info.costUsd ?? null,
        interactive,
        onInterrupt,
      })
    : null;
  tuiRef = tui;

  let turns = 0;
  let agent = makeAgent();

  function makeAgent(): Agent {
    return new Agent({
      client,
      model,
      cwd,
      charter,
      registry,
      daybook,
      maxTurns: values["max-turns"] ? Number(values["max-turns"]) : undefined,
      ...(contextLimit !== undefined ? { contextLimit } : {}),
      approve: values.yes
        ? async () => true
        : tui
          ? (req) => tui.approve(req)
          : makeApprover({ autoYes: false, ...(demo ? { assume: "yes" as const } : {}) }),
      onEvent: (e) => {
        if (e.type === "turn") turns = e.n;
        if (tui) tui.onEvent(e);
        else renderEvent(e);
      },
    });
  }

  async function runTask(what: string): Promise<AgentResult> {
    // A fresh controller per task: an interrupted task must not leave the next
    // one cancelled before it starts.
    controller = new AbortController();
    interrupted = false;
    tui?.setInterrupting(false);
    tui?.setBusy(true);
    try {
      return await agent.run(what, { signal: controller.signal });
    } catch (err) {
      // One failed task must not end the session: say what happened and give
      // the prompt back.
      const message = (err as Error).message;
      if (tui) tui.say({ kind: "warning", text: message });
      else process.stderr.write(`\n${red(message)}\n`);
      return { messages: agent.messages, turns, reason: "aborted", finalText: "", usage: null };
    } finally {
      tui?.setBusy(false);
      tui?.setUsage(agent.wireTokens, contextLimit ?? null);
      await daybook.flush();
    }
  }

  if (!tui) process.stdout.write(`${statusLine(tier, model, 0)}\n\n`);

  let last: AgentResult | null = null;

  if (task || resumeId) {
    last = await runTask(task || "Continue where we left off.");
    if (interactive) tui!.nextTask();
  }

  if (interactive) {
    // Interactive session: ask, run, ask again. Commands are answered here and
    // never reach the model.
    for (;;) {
      const line = await tui!.ask();
      if (line === null) break;

      if (isCommand(line)) {
        const result = runCommand(line, {
          charter,
          daybook,
          messages: agent.messages,
          wireTokens: agent.wireTokens,
          compacted: agent.compacted,
          costUsd: agent.costUsd,
          balanceUsd: tui!.balanceUsd,
          contextLimit: contextLimit ?? null,
          model,
          tier,
          version: VERSION,
          cwd,
        });

        if (result.unknown) {
          tui!.say({ kind: "note", text: `No such command: ${result.unknown}. Try /help` });
          continue;
        }
        if (result.text) tui!.say({ kind: "note", text: result.text });
        if (result.exit) break;

        if ((result.setModel || result.setTier) && demo) {
          // The demo has a recorded model and no catalogue. Verifying a change
          // would mean a real request to Venice, which the demo must never make.
          tui!.say({
            kind: "note",
            text: "Not in the demo: there is one recorded model and no catalogue to check against.",
          });
          continue;
        }

        if (result.setModel) {
          // Changing the model means re-checking that the tier still holds for
          // it. Refusing here is the whole promise of the product.
          try {
            await client.verifyTier(result.setModel);
          } catch (err) {
            tui!.say({ kind: "warning", text: `Keeping ${model}: ${(err as Error).message}` });
            continue;
          }
          model = result.setModel;
          contextLimit = (await client.models()).get(model)?.contextLength ?? undefined;
          tui!.setModel(model);
          tui!.setUsage(agent.wireTokens, contextLimit ?? null);
          agent = makeAgent();
        }

        if (result.setTier) {
          try {
            await new VeniceClient({ apiKey, tier: result.setTier }).verifyTier(model);
          } catch (err) {
            tui!.say({ kind: "warning", text: `Keeping ${tier}: ${(err as Error).message}` });
            continue;
          }
          tier = result.setTier;
          await daybook.raiseTier(tier);
          client = new VeniceClient({ apiKey, tier });
          tui!.setTier(tier);
          agent = makeAgent();
        }

        if (result.clear) {
          // A new ridotto rather than a rewritten one: the old daybook stays
          // on disk exactly as it was written.
          daybook = await Daybook.create(cwd, { cwd, model, tier, task: "(cleared)" });
          agent = makeAgent();
          tui!.setUsage(0, contextLimit ?? null);
          tui!.resetCost();
        }
        continue;
      }

      tui!.say({ kind: "user", text: line });
      last = await runTask(line);
      tui!.nextTask();
    }
  }

  await mcp.close();
  if (tui) await tui.stop();
  else {
    const cost = agent.costUsd === null ? "" : `· ${dollars(agent.costUsd)} `;
    process.stdout.write(`\n${statusLine(tier, model, turns)} ${dim(`${cost}· ridotto ${daybook.id}`)}\n`);
  }

  const notice = await update;
  if (notice) process.stdout.write(`\n${dim(formatNotice(notice))}\n`);

  return last === null || last.reason === "stop" ? 0 : 1;
}

async function listSessions(cwd: string): Promise<number> {
  const sessions = await Daybook.list(cwd);
  if (sessions.length === 0) {
    process.stdout.write(`${dim("No sessions recorded in this directory.")}\n`);
    return 0;
  }
  for (const s of sessions) {
    const when = s.updatedAt.replace("T", " ").slice(0, 16);
    process.stdout.write(
      `${bold(s.id)}  ${dim(when)}  ${dim(`${s.turns} turns`)}  ${s.task.slice(0, 60)}\n`,
    );
  }
  return 0;
}

/** Thrown to skip the catalogue check in demo mode, where there is no catalogue. */
class DemoSkip extends Error {}

/**
 * Is this file the process entrypoint?
 *
 * Compared through realpath: when the binary is reached via a symlink on PATH,
 * argv[1] is the link ("…/bin/venicode") while import.meta.url is the real file
 * ("…/dist/main.js"), so a naive name comparison silently runs nothing at all.
 */
function isEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntrypoint() || process.env.VENICODE_FORCE_MAIN) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      process.stderr.write(`${red("venicode failed:")} ${(err as Error).message}\n`);
      process.exit(1);
    });
}

/**
 * The project's MCP servers, if the user has agreed to run them.
 *
 * `.venicode/mcp.json` comes with the repository, so its commands are somebody
 * else's code. They start only after the user has seen them and said yes, and
 * that yes is remembered for exactly this configuration. With nobody at a
 * terminal to ask, they do not start; --yes does not cover this, because it
 * approves the agent's actions, not the repository's.
 */
export async function trustedMcpConfig(cwd: string): Promise<McpConfig> {
  const config = await loadMcpConfig(cwd);
  if (!hasServers(config) || (await isProjectTrusted(cwd, config))) return config;

  const lines = describeServers(config).map((l) => `  ${l}`).join("\n");
  process.stdout.write(`${yellow("This project wants to start MCP servers:")}\n${lines}\n`);

  if (!(process.stdin.isTTY && process.stdout.isTTY)) {
    process.stdout.write(`${dim("Not started: no terminal to ask at. Run venicode here interactively once to review them.")}\n\n`);
    return { servers: {} };
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question(`${dim("They run with your user's permissions. Start them? [y/N] ")}`)).trim().toLowerCase();
  rl.close();
  if (answer === "y" || answer === "yes") {
    await trustProject(cwd, config);
    return config;
  }
  process.stdout.write(`${dim("Not started.")}\n\n`);
  return { servers: {} };
}
