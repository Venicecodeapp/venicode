import { readFileSync, realpathSync, statSync } from "node:fs";
import { stat, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  VeniceClient,
  createReplayClient,
  effortProblem,
  type PrivacyTier,
  PrivacyUnavailableError,
  isTier,
  noModelMessage,
  parseTier,
  pickCodingModel,
  weakensTier,
  VeniceHttpError,
  type ImagePart,
  type ModelInfo,
} from "@venicode/venice";
import {
  Agent,
  DEFAULT_COMPACT_AT,
  Charter,
  Daybook,
  DEFAULT_TOOLS,
  DEMO_TASK,
  McpHub,
  ToolRegistry,
  createDemoProject,
  demoScript,
  describePutBack,
  describeUndo,
  expandCommand,
  transcriptMarkdown,
  imageProblem,
  loadImage,
  readMcpConfig,
  migrateUserDir,
  readOwnCommands,
  stopBackground,
  describeServers,
  hasServers,
  isProjectTrusted,
  trustProject,
  visible,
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
import { clip } from "./tui/width.js";
import { readPiped } from "./stdin.js";
import { COMMANDS, isCommand, runCommand } from "./commands.js";
import { parseCompactAt, parseCli } from "./args.js";
import { describeModels } from "./models.js";
import { describeChecks, examine } from "./doctor.js";
import { projectFiles } from "./files.js";
import { readHistory, rememberLine } from "./history.js";
import { FOREIGN, sessionJson, sessionItems, sessionName, shortList, userMessages, rewindItems } from "./sessions.js";

export const VERSION = "0.1.0";

const USAGE = `
${bold("venicode")} — masked coding agent

  venicode                       start an interactive session
  venicode "<task>"              run one task and exit
  <command> | venicode "<task>"  the same, with what is piped in after the task
  venicode --resume              continue the most recent session
  venicode --resume <id> "<task>"  continue a specific session
  venicode --sessions            list sessions in this directory
  venicode --sessions --json     the same as one JSON array, for a program to read
  venicode --delete <id>         delete a session
  venicode --models              list the models for code, no API key needed
  venicode --undo                undo the last task's changes to files
  venicode --export              print the last session as Markdown (with --resume <id>: that one)
  venicode --doctor              check that everything a task needs is in place
  venicode --demo                run the agent on a throwaway project, no API key needed

Options
  --model <id>       model to use (default: the catalogue's pick for code at your tier)
  --effort <level>   how hard the model thinks (default: high, where it has it)
  --privacy <tier>   open | private | tee | sealed   (default: private)
  --cwd <path>       working directory
  --max-turns <n>    stop after n turns (default: 50)
  --max-cost <usd>   stop once the session has cost this much, for example 2.50
  --compact-at <n>   fold older turns at n tokens (default: 200000), or "window"
  --plan             plan first: look around, change nothing, answer with a plan
  --image <path>     send a picture with the task (repeat for more)
  --yes              approve every tool call (hard denials still apply)
  --unbound          use the uncensored model
  --interactive, -i  keep the session open after the task instead of exiting
  --plain            stream to stdout instead of the full-screen interface
  --json             with --sessions: print the list as one JSON array, nothing else
  --no-update-check  skip the version check (also: VENICODE_NO_UPDATE_CHECK=1, CI)
  --version
  --help

In an interactive session: /help /plan /go /undo /init /image /charter /ledger /compact /cost /budget /export
                           /model /models /effort /privacy /resume /rename /fork /rewind /clear /exit
Your own commands are text files: .venicode/commands/<name>.md
Enter sends · \\ or Alt-Enter for a new line · up arrow for history · Ctrl-R searches it · Esc or Ctrl-C interrupts
@ and Tab finish the path of a file · at an approval: y, n, a (this session), A (from now on, in this project; with --plain: always!)
You can type while it works: what you send then goes out when the task ends.
`;

/** How long a task given on the command line waits for piped input to begin. */
const PIPE_PATIENCE_MS = 1000;

export async function main(argv: string[]): Promise<number> {
  const { values, positionals, resumeId, updateCheck } = parseCli(argv);

  // `venicode "task" | head` closes the pipe while there is more to print.
  // That is no failure to report with a stack trace: stop the task, say nothing.
  let stopTask = (): void => {};
  for (const stream of [process.stdout, process.stderr]) {
    stream.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code !== "EPIPE") throw err;
      stopTask();
    });
  }

  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (values.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  // --json changes how --sessions prints; with anything else there is nothing
  // it could apply to, and quietly running the task would not be what was meant.
  if (values.json && !values.sessions) {
    process.stderr.write(`${red("--json goes with --sessions.")} ${dim("venicode --sessions --json prints the sessions as one JSON array.")}\n`);
    return 1;
  }

  // Before anything reads ~/.venicode: bring over ~/.bauta from before the
  // rename, once.
  await migrateUserDir();

  // Kicked off here and awaited at the very end: the check must never delay
  // the task, and a slow or dead endpoint must never block it either.
  // The demo promises no network at all, so it does not check either.
  // The notice is for a person at a terminal, on stderr so that it never ends
  // up in piped output. With nobody to read it, nothing is asked either.
  const update = checkForUpdate({ current: VERSION, disabled: !updateCheck || values.demo || process.stderr.isTTY !== true });
  // The demo runs through exactly the same path as a real session — same
  // interface, same charter, same approvals — with the model replaced by a
  // recording and the project thrown away afterwards. Routing it anywhere else
  // would mean demonstrating code the user does not actually run.
  const demo = values.demo;
  const cwd = demo ? await createDemoProject() : values.cwd ?? process.cwd();
  // A folder that is not there is a typing mistake. Working in it would mean
  // creating it, and a session and files in a place nobody meant.
  if (!demo && values.cwd !== undefined && !(await isFolder(cwd))) {
    process.stderr.write(`${red(`--cwd: there is no folder at ${visible(cwd)}.`)}\n`);
    return 2;
  }

  if (values.sessions) return listSessions(cwd, values.json);
  if (values.delete !== undefined) return deleteSession(cwd, values.delete, values.yes);
  if (values.models) return listModels(values.privacy);
  if (values.doctor) {
    let tier: PrivacyTier;
    try {
      tier = values.privacy === undefined ? "private" : parseTier(values.privacy);
    } catch (err) {
      process.stderr.write(`${red((err as Error).message)}\n`);
      return 2;
    }
    const checks = await examine({ cwd, tier, ...(values.model ? { model: values.model } : {}) });
    process.stdout.write(`${describeChecks(checks, VERSION, cwd)}\n`);
    return checks.some((check) => check.state === "fail") ? 1 : 0;
  }
  if (demo && (values.plan || values.image)) {
    process.stderr.write(`${red("Not in the demo.")} ${dim("Its model is a recording: it cannot plan or look at pictures.")}\n`);
    return 1;
  }

  // An id that was given and leads nowhere is an error wherever it is used.
  // Carrying on with another session instead would be acting on the wrong one.
  const named = resumeId !== null && resumeId !== "latest";
  const reopened = resumeId === null && !values.undo && !values.export ? null : await sessionFor(cwd, resumeId ?? "latest");
  held = reopened;
  if (named && !reopened) {
    process.stderr.write(`${red(`No session "${visible(resumeId)}" here.`)} ${dim("Try venicode --sessions")}\n`);
    return 1;
  }
  // Sessions that came with the project are never carried on unnamed: they are
  // somebody else's conversation. Say that they are there, and how to pick one.
  if (resumeId === "latest" && !reopened && (await Daybook.list(cwd)).some((session) => session.foreign)) {
    process.stderr.write(
      `${red("The only sessions here were not made on this computer.")} ${dim("To carry one on, name it: venicode --resume <id>. venicode --sessions lists them.")}\n`,
    );
    return 1;
  }

  if (values.undo) {
    process.stdout.write(`${reopened ? visible(describeUndo(await reopened.undo())) : "No session here, so nothing to undo."}\n`);
    return 0;
  }

  if (values.export) {
    if (!reopened) {
      process.stderr.write(`${red("No session to export here.")} ${dim("Try venicode --sessions")}\n`);
      return 1;
    }
    process.stdout.write(transcriptMarkdown(reopened.messages, reopened.info));
    return 0;
  }

  let maxCostUsd: number | null = null;
  if (values["max-cost"] !== undefined) {
    maxCostUsd = Number(values["max-cost"].replace(/^\$/, ""));
    if (!Number.isFinite(maxCostUsd) || maxCostUsd <= 0) {
      process.stderr.write(`${red("--max-cost takes an amount in US dollars, for example 2.50.")}\n`);
      return 2;
    }
  }

  let compactAt = DEFAULT_COMPACT_AT;
  if (values["compact-at"] !== undefined) {
    const size = parseCompactAt(values["compact-at"]);
    if (size === null) {
      process.stderr.write(`${red("--compact-at takes a number of tokens above zero, for example 400000, or the word window.")}\n`);
      return 2;
    }
    compactAt = size;
  }

  let maxTurns: number | undefined;
  if (values["max-turns"] !== undefined) {
    if (!/^[1-9]\d*$/.test(values["max-turns"])) {
      process.stderr.write(`${red("--max-turns takes a whole number above zero, for example 30.")}\n`);
      return 2;
    }
    maxTurns = Number(values["max-turns"]);
  }

  const typed = positionals.join(" ").trim();
  // Something piped in is the task, or goes with the one on the command line.
  // The demo's model is a recording and takes neither.
  let piped = "";
  if (!demo && process.stdin.isTTY !== true) {
    // With a task to run already, or a session to carry on, an input that is
    // open and silent must not hold things up.
    const got = await readPiped(process.stdin, { patienceMs: typed || resumeId ? PIPE_PATIENCE_MS : null });
    if (got.kind === "too-large") {
      process.stderr.write(
        `${red("What was piped in is larger than 1 MB, so nothing was sent.")} ${dim("Save it to a file in the project and ask for that file to be read.")}\n`,
      );
      return 1;
    }
    if (got.kind === "silent") {
      process.stderr.write(`${dim("Nothing was piped in within a second, so the task goes without it. Add < /dev/null to skip the wait.")}\n`);
    } else {
      piped = got.text.trim() === "" ? "" : got.text.trimEnd();
    }
  }
  const commands = demo ? [] : await readOwnCommands(cwd);
  const task = demo
    ? typed || DEMO_TASK
    : typed
      ? [expandCommand(typed, commands) ?? typed, piped].filter(Boolean).join("\n\n")
      : expandCommand(piped, commands) ?? piped;
  // No task and no terminal to ask at: there is nothing to do but explain.
  if (!task && !resumeId && !(process.stdout.isTTY === true && process.stdin.isTTY === true && !values.plain)) {
    process.stdout.write(USAGE);
    return 1;
  }
  let images: ImagePart[] = [];
  try {
    images = await Promise.all((values.image ?? []).map((path) => loadImage(path, cwd)));
  } catch (err) {
    process.stderr.write(`${red((err as Error).message)}\n`);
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
  if (resumeId && !reopened) {
    process.stderr.write(`${red("No session to resume here.")} ${dim("Try venicode --sessions")}\n`);
    return 1;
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

  // A session whose description had to be rebuilt has no model on record.
  let chosenModel = values.model ?? (reopened?.info.model || null);
  let contextLimit: number | undefined;
  let maxImages: number | undefined;
  let effort: string | null = values.effort ?? null;
  let efforts: string[] = [];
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
      const candidate = pickCodingModel(models, tier, { images: images.length });
      if (!candidate) {
        process.stderr.write(`${red(noModelMessage(tier, images.length))}\n`);
        return 1;
      }
      chosenModel = candidate.id;
    }
    const problem = imageProblem(models.get(chosenModel), images.length);
    if (problem) {
      process.stderr.write(`${red(problem)} ${dim(seeingModel(models, tier, images.length, "--model"))}\n`);
      return 1;
    }
    const cannot = effort === null ? null : effortProblem(models.get(chosenModel), effort);
    if (cannot) {
      process.stderr.write(`${red(cannot)}\n`);
      return 1;
    }
    efforts = models.get(chosenModel)?.efforts ?? [];
    contextLimit = models.get(chosenModel)?.contextLength ?? undefined;
    maxImages = models.get(chosenModel)?.maxImages;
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

  // A session is recorded from its first message on, with that message as
  // what it is about. Opening venicode and leaving again records nothing: an
  // empty session would be the latest one, and the one --resume carries on.
  let daybook: Daybook | null = null;
  if (reopened) {
    daybook = reopened;
    await daybook.raiseTier(tier);
    process.stdout.write(
      `${dim(`resumed ridotto ${daybook.id} — ${daybook.messages.length} messages, ${daybook.info.turns} turns`)}\n`,
    );
  } else if (task) {
    daybook = await Daybook.create(cwd, { cwd, model, tier, task: about(task) });
  }
  held = daybook;

  // MCP servers from .venicode/mcp.json. One that will not start is reported and
  // skipped; the session continues with the tools that did come up.
  const mcp = await McpHub.connect(await trustedMcpConfig(cwd), { cwd });
  for (const failure of mcp.errors) {
    process.stderr.write(`${yellow(`MCP server "${visible(failure.server)}" did not start.`)} ${dim(visible(failure.message))}\n`);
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
  let quit = false;
  /** Stop the task that is running. Asked a second time, there is nothing more to stop. */
  const interrupt = (): void => {
    if (interrupted) return;
    interrupted = true;
    controller.abort();
    if (tuiRef) tuiRef.setInterrupting(true);
    else process.stdout.write(`\n${yellow("Interrupting… press Ctrl-C again to quit.")}\n`);
  };
  /** Leave with the code a shell gives a program that Ctrl-C ended. */
  const leave = (): void => {
    quit = true;
    // At the prompt the session ends the way /exit ends it, and tidies up.
    // In the middle of a task there is nothing to wait for: it was asked to
    // stop once already and has not.
    if (tuiRef?.leave()) return;
    // The session's lock and the MCP servers are let go first, but only for a
    // moment: somebody who pressed Ctrl-C twice is not kept waiting.
    void Promise.race([
      Promise.allSettled([held?.close(), mcp.close(), stopBackground(cwd)]),
      new Promise((done) => setTimeout(done, QUIT_PATIENCE_MS)),
    ]).then(() => process.exit(130));
  };
  // In the full-screen interface Ctrl-C arrives as a key and the interface
  // decides what it means. A signal sent from outside is treated the same.
  process.on("SIGINT", () => {
    if (tuiRef) tuiRef.ctrlC();
    else if (interrupted) leave();
    else interrupt();
  });
  stopTask = () => controller.abort();

  const tui = useTui
    ? startTui({
        tier,
        model,
        version: VERSION,
        contextLimit: contextLimit ?? null,
        ...(daybook ? { ridotto: daybook.id } : {}),
        costUsd: daybook?.info.costUsd ?? null,
        plan: values.plan,
        interactive,
        onInterrupt: interrupt,
        onQuit: leave,
        // The demo is a throwaway project: nothing typed or approved there is kept for later.
        ...(demo ? {} : { history: await readHistory(), onAlways: (request) => charter.allowAlways(request.tool, request.target) }),
        before: (path) => textNow(cwd, path, charter),
      })
    : null;
  tuiRef = tui;

  let turns = 0;
  let plan = values.plan;
  let cacheKey = randomUUID();
  let agent = makeAgent();

  function makeAgent(): Agent {
    return new Agent({
      client,
      model,
      cwd,
      charter,
      registry,
      ...(daybook ? { daybook } : {}),
      cacheKey,
      ...(maxTurns !== undefined ? { maxTurns } : {}),
      compactAt,
      ...(contextLimit !== undefined ? { contextLimit } : {}),
      ...(maxImages !== undefined ? { maxImages } : {}),
      ...(effort !== null ? { effort } : {}),
      ...(maxCostUsd !== null ? { maxCostUsd } : {}),
      // The demo's model is a recording and has no answer to an extra question.
      checkWork: !demo,
      approve: values.yes
        ? async () => true
        : tui
          ? (req) => tui.approve(req)
          : makeApprover({
              autoYes: false,
              ...(demo ? { assume: "yes" as const } : { allowAlways: (tool, target) => charter.allowAlways(tool, target) }),
            }),
      onEvent: (e) => {
        if (e.type === "turn") turns = e.n;
        if (tui) tui.onEvent(e);
        else renderEvent(e);
      },
    });
  }

  /** `shown` is what the user sees as their message, where that is not what is sent. */
  async function runTask(what: string, shown = what): Promise<AgentResult> {
    // A fresh controller per task: an interrupted task must not leave the next
    // one cancelled before it starts.
    controller = new AbortController();
    interrupted = false;
    tui?.setInterrupting(false);
    tui?.setBusy(true);
    try {
      if (!daybook) {
        // The first message of a session: this is where it starts to exist.
        daybook = await Daybook.create(cwd, { cwd, model, tier, task: about(shown) });
        held = daybook;
        agent = makeAgent();
        tui?.setSession(daybook.id);
      }
      const attached = images;
      images = [];
      return await agent.run(what, { signal: controller.signal, plan, images: attached });
    } catch (err) {
      // One failed task must not end the session: say what happened and give
      // the prompt back.
      const message = (err as Error).message;
      // Another venicode is writing this session. Nothing said here would be
      // recorded, so the session ends with the reason as it was given.
      if (message.startsWith(OPEN_ELSEWHERE)) {
        // The terminal is handed back first, so that the reason is readable.
        await tui?.stop();
        await mcp.close();
        await stopBackground(cwd);
        throw err;
      }
      if (tui) tui.say({ kind: "warning", text: message });
      else process.stderr.write(`\n${red(visible(message))}\n`);
      return { messages: agent.messages, turns, reason: "aborted", finalText: "", usage: null };
    } finally {
      // The task is over, however it ended: Ctrl-C means what it means at an
      // idle prompt again, and nothing is being interrupted any more.
      interrupted = false;
      tui?.setInterrupting(false);
      tui?.setBusy(false);
      tui?.setUsage(agent.wireTokens, contextLimit ?? null);
      await daybook?.flush();
    }
  }

  /** What the user said, as it appears on screen. */
  const spoken = (text: string): string => [text, ...images.map((image) => `[${image.name}]`)].join(" ");
  const afterPlan = (result: AgentResult): void => {
    if (plan && result.reason === "stop") tui!.say({ kind: "note", text: "/go carries this out. Or say what to change." });
  };

  if (!tui) process.stdout.write(`${statusLine(tier, model, 0)}${plan ? dim(" · plan mode") : ""}\n\n`);

  let last: AgentResult | null = null;

  if (task || resumeId) {
    last = await runTask(task || "Continue where we left off.");
    if (interactive) {
      afterPlan(last);
      tui!.nextTask();
    }
  }

  async function converse(message: string, shown = message): Promise<void> {
    tui!.say({ kind: "user", text: spoken(shown) });
    last = await runTask(message, shown);
    afterPlan(last);
    tui!.nextTask();
  }

  // Checked long ago; said again for the functions below, which TypeScript reads on their own.
  const key: string = apiKey;

  /** Leave the session that is open, as it is, and carry on in another. */
  async function carryOn(next: Daybook): Promise<void> {
    await daybook?.close();
    daybook = next;
    held = next;
    cacheKey = randomUUID();
    agent = makeAgent();
    tui!.setSession(next.id, next.info.costUsd ?? null);
    tui!.setUsage(agent.wireTokens, contextLimit ?? null);
  }

  /**
   * Carry on an earlier session from inside this one. It keeps the tier it
   * was recorded at, as it does from the command line: carrying it on sends
   * the whole of it again, and that must not happen at a weaker tier.
   */
  async function reopen(id: string): Promise<void> {
    const left = daybook as Daybook | null;
    if (left?.id === id) {
      tui!.say({ kind: "note", text: "That is the session you are in." });
      return;
    }
    const next = /^[\w-]+$/.test(id) ? await Daybook.open(cwd, id).catch(() => null) : null;
    if (!next) {
      tui!.say({ kind: "warning", text: `No session "${id}" here. /resume alone lists them.` });
      return;
    }
    const recorded = isTier(next.info.tier) ? next.info.tier : null;
    if (recorded && weakensTier(recorded, tier)) {
      try {
        await new VeniceClient({ apiKey: key, tier: recorded }).verifyTier(model);
      } catch (err) {
        tui!.say({ kind: "warning", text: `Not reopened: ${id} was recorded at "${recorded}", and it is not carried on at a weaker tier. ${(err as Error).message}` });
        return;
      }
      tier = recorded;
      client = new VeniceClient({ apiKey: key, tier });
      tui!.setTier(tier);
    } else {
      await next.raiseTier(tier);
    }
    await left?.flush();
    await carryOn(next);
    const said = userMessages(next.messages).at(-1);
    tui!.say({
      kind: "note",
      text:
        `Carrying on ridotto ${next.id}: ${oneLine(sessionName(next.info), 60)} — ${next.messages.length} messages, ${next.info.turns} ${next.info.turns === 1 ? "turn" : "turns"}, with ${model} at ${tier}.` +
        (said ? `\nThe last thing you said in it: ${oneLine(said.text, 80)}` : "") +
        (left ? `\nThe session you left is ${left.id}: /resume ${left.id} goes back to it.` : ""),
    });
  }

  if (interactive) {
    // Interactive session: ask, run, ask again. Commands are answered here and
    // never reach the model.
    for (;;) {
      // Read each time, so that a command can be written while venicode runs.
      const own = demo ? [] : await readOwnCommands(cwd);
      const builtIn = COMMANDS.map(([usage, about]) => ({ name: usage.split(" ")[0]!, about }));
      tui!.setCommands([...builtIn, ...own.filter((c) => !builtIn.some((b) => b.name === c.name)).map((c) => ({ name: c.name, about: c.about }))]);
      // Read each time as well, and not waited for: a file made a moment ago can
      // be named, and a large project does not hold up the prompt.
      void projectFiles(cwd, (path) => charter.isDeniedAlways("read", path)).then((files) => tui!.setFiles(files), () => {});
      const line = await tui!.ask();
      if (line === null) break;
      if (!demo) void rememberLine(line);

      if (isCommand(line)) {
        if (demo && /^\s*\/(?:plan\b|go\b|init\b|compact\b|image\b|models\b|effort\b|resume\b|fork\b|rewind\b|(?:model|privacy)\s+\S)/i.test(line)) {
          // One recorded model and no catalogue. Checking a change would mean a
          // real request to Venice, which the demo must never make.
          tui!.say({ kind: "note", text: "Not in the demo: its model is a recording." });
          continue;
        }
        const result = runCommand(line, {
          charter,
          daybook,
          messages: agent.messages,
          wireTokens: agent.wireTokens,
          compacted: agent.compacted,
          costUsd: agent.costUsd,
          used: agent.tokensUsed,
          balanceUsd: tui!.balanceUsd,
          balanceDiem: tui!.balanceDiem,
          contextLimit: contextLimit ?? null,
          compactAt,
          model,
          tier,
          version: VERSION,
          cwd,
          effort,
          efforts,
          plan,
          attached: images.map((image) => image.name),
          own,
          maxCostUsd,
        });

        if (result.unknown) {
          tui!.say({ kind: "note", text: `No such command: ${result.unknown}. Try /help` });
          continue;
        }
        if (result.say !== undefined) {
          // The user's own command is shown in full: it is what the model hears them say.
          await converse(result.say, result.shown);
          continue;
        }
        if (result.resume !== undefined) {
          if (result.resume) {
            await reopen(result.resume);
            continue;
          }
          const open = daybook as Daybook | null;
          const others = (await Daybook.list(cwd)).filter((session) => session.id !== open?.id);
          if (others.length === 0) {
            tui!.say({ kind: "note", text: `${result.text}\nThere is no other session in this folder to carry on.` });
            continue;
          }
          const choice = await tui!.pick(
            "Carry on which session?",
            sessionItems(others, new Date()),
            open ? `You are in ${open.id}, which stays as it is.` : undefined,
          );
          if (choice !== null) await reopen(others[choice]!.id);
          continue;
        }

        if (result.rename !== undefined && daybook) {
          await daybook.setTitle(result.rename || undefined);
          const title = daybook.info.title;
          tui!.say({
            kind: "note",
            text: title ? `This session is now called "${title}".` : "This session has no name now: it shows by its first request again.",
          });
          continue;
        }

        if (result.fork && daybook) {
          const left = daybook.id;
          try {
            await daybook.flush();
            await carryOn(await Daybook.fork(cwd, left));
          } catch (err) {
            tui!.say({ kind: "warning", text: `Not copied: ${(err as Error).message}` });
            continue;
          }
          tui!.say({
            kind: "note",
            text:
              `Now in ridotto ${(daybook as Daybook).id}, a copy of ${left}. What you say from here goes into the copy.\n` +
              `${left} is left as it was: /resume ${left} goes back to it. /undo works in either of them.`,
          });
          continue;
        }

        if (result.rewind && daybook) {
          const said = userMessages(agent.messages);
          if (said.length === 0) {
            tui!.say({ kind: "note", text: "You have said nothing in this session yet, so there is nothing to go back to." });
            continue;
          }
          const choice = await tui!.pick(
            "Go back to just before which of your messages?",
            rewindItems(said),
            "This session stays as it is; you carry on in a copy. If files were changed since, you are asked about them next.",
          );
          if (choice === null) continue;
          const message = said[said.length - 1 - choice]!;
          const from = daybook;
          const left = from.id;
          let files = "Files are as they were: no task since then changed any.";
          try {
            await from.flush();
            const { files: changed, commands } = await from.changes.from(message.index);
            let putBack = false;
            if (changed.length > 0) {
              const answer = await tui!.pick(
                `${changed.length === 1 ? "One file was" : `${changed.length} files were`} changed from that message on. Put ${changed.length === 1 ? "it" : "them"} back too?`,
                [
                  { label: "No, leave the files as they are now" },
                  { label: "Yes, put them back as they were before that message", detail: shortList(changed) },
                ],
                commands > 0 ? "What commands did cannot be taken back." : undefined,
              );
              if (answer === null) continue;
              putBack = answer === 1;
              files = "Files are NOT put back: they are as the later tasks left them.";
            } else if (commands > 0) {
              files = "Commands were run since then, and what they did is not taken back.";
            }
            // The copy first: when it cannot be made, nothing has been touched.
            const copy = await Daybook.fork(cwd, left, { upTo: message.index });
            if (putBack) files = describePutBack(await from.undoFrom(message.index));
            await carryOn(copy);
          } catch (err) {
            tui!.say({ kind: "warning", text: `Not gone back: ${(err as Error).message}` });
            continue;
          }
          tui!.setInput(message.text);
          tui!.say({
            kind: "note",
            text:
              `Gone back to just before that message, in a new session: ridotto ${(daybook as Daybook).id}. The message is in the box again, to send or to change.\n` +
              `${files}\n` +
              `The session you left is ${left}: /resume ${left} goes back to it.`,
          });
          continue;
        }

        if (result.text) tui!.say({ kind: "note", text: result.text });
        if (result.exit) break;

        if (result.undo) {
          tui!.say({ kind: "note", text: describeUndo(await agent.undo()) });
          continue;
        }

        if (result.compact) {
          controller = new AbortController();
          interrupted = false;
          tui!.setBusy(true);
          try {
            const folded = await agent.compactNow(controller.signal);
            tui!.say({
              kind: "note",
              text: folded
                ? `Folded ${folded.summarised} older messages into a summary: about ${folded.before.toLocaleString()} → ${folded.after.toLocaleString()} tokens. The record on disk is whole.`
                : "There is nothing old enough to fold yet.",
            });
          } catch (err) {
            tui!.say({ kind: "warning", text: controller.signal.aborted ? "Interrupted; nothing was folded." : (err as Error).message });
          } finally {
            interrupted = false;
            tui!.setInterrupting(false);
            tui!.setBusy(false);
            tui!.setUsage(agent.wireTokens, contextLimit ?? null);
          }
          continue;
        }

        if (result.exportTo !== undefined) {
          if (!daybook) {
            tui!.say({ kind: "note", text: "There is no conversation to save yet." });
            continue;
          }
          const file = resolve(cwd, result.exportTo || `venicode-${daybook.id}.md`);
          try {
            // The usual name is ours to write again; a file the user named is never written over.
            await writeFile(file, transcriptMarkdown(agent.messages, daybook.info), { encoding: "utf8", flag: result.exportTo ? "wx" : "w" });
            tui!.say({ kind: "note", text: `Saved to ${relative(cwd, file) || file}. Tool output and file contents are not in it.` });
          } catch (err) {
            const exists = (err as NodeJS.ErrnoException).code === "EEXIST";
            tui!.say({ kind: "warning", text: exists ? `${result.exportTo} is already there, so nothing was written.` : `Not saved: ${(err as Error).message}` });
          }
          continue;
        }

        if (result.setBudget !== undefined) {
          maxCostUsd = result.setBudget;
          agent = makeAgent();
          continue;
        }

        if (result.attach) {
          try {
            const image = await loadImage(result.attach, cwd);
            const models = await client.models();
            const problem = imageProblem(models.get(model), images.length + 1);
            if (problem) throw new Error(`${problem} ${seeingModel(models, tier, images.length + 1, "/model")}`);
            images.push(image);
            tui!.say({ kind: "note", text: `${image.name} goes with your next message.` });
          } catch (err) {
            tui!.say({ kind: "warning", text: (err as Error).message });
          }
          continue;
        }
        if (result.detach) images = [];

        if (result.setPlan !== undefined) {
          plan = result.setPlan;
          tui!.setPlan(plan);
        }

        if (result.go) {
          plan = false;
          tui!.setPlan(false);
          tui!.say({ kind: "user", text: spoken("Go ahead with the plan.") });
          last = await runTask("Go ahead with the plan.");
          tui!.nextTask();
          continue;
        }

        if (result.listModels) {
          try {
            tui!.say({ kind: "note", text: describeModels(await client.models(), tier, { current: model, most: 10 }) });
          } catch (err) {
            tui!.say({ kind: "warning", text: (err as Error).message });
          }
          continue;
        }

        if (result.setEffort !== undefined) {
          effort = result.setEffort;
          agent = makeAgent();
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
          const info = (await client.models()).get(model);
          contextLimit = info?.contextLength ?? undefined;
          maxImages = info?.maxImages;
          efforts = info?.efforts ?? [];
          if (effort !== null && !efforts.includes(effort)) {
            tui!.say({ kind: "note", text: `${model} has no effort "${effort}", so it is back to the default.` });
            effort = null;
          }
          if (imageProblem(info, images.length)) {
            images = [];
            tui!.say({ kind: "warning", text: `${model} cannot take the attached pictures, so they are dropped.` });
          }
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
          await daybook?.raiseTier(tier);
          client = new VeniceClient({ apiKey, tier });
          tui!.setTier(tier);
          agent = makeAgent();
        }

        if (result.clear) {
          // A new ridotto rather than a rewritten one: the old daybook stays
          // on disk exactly as it was written. The new one begins with the
          // next message, as the first one did.
          await daybook?.close();
          // A fresh conversation knows nothing of what the old one left running.
          await stopBackground(cwd);
          daybook = null;
          held = null;
          cacheKey = randomUUID();
          agent = makeAgent();
          tui!.setUsage(0, contextLimit ?? null);
          tui!.setSession(null);
        }
        continue;
      }

      await converse(line);
    }
  }

  await mcp.close();
  // What the agent left running in the background ends with the session.
  await stopBackground(cwd);
  await held?.close();
  // Read here because TypeScript cannot see that a task, run inside a function, sets it.
  const recorded = daybook as Daybook | null;
  if (tui) await tui.stop();
  else {
    const cost = agent.costUsd === null ? "" : `· ${dollars(agent.costUsd)} `;
    process.stdout.write(`\n${statusLine(tier, model, turns)} ${dim(`${cost}${recorded ? `· ridotto ${recorded.id}` : ""}`)}\n`);
  }
  if (plan && !interactive && last?.reason === "stop" && recorded) {
    process.stdout.write(`${dim(`Nothing was changed. To carry the plan out: venicode --resume ${recorded.id} "go ahead"`)}\n`);
  }

  const notice = await update;
  if (notice) process.stderr.write(`\n${dim(formatNotice(notice))}\n`);

  if (quit) return 130;
  return last === null || last.reason === "stop" ? 0 : 1;
}

/** The session this process has open, so that every way out can let go of it. */
let held: Daybook | null = null;

/** How long the second Ctrl-C waits for the session and the MCP servers to close. */
const QUIT_PATIENCE_MS = 300;

/** How core begins the message for a session that another venicode is writing. */
const OPEN_ELSEWHERE = "This session is open in another venicode";

async function isFolder(path: string): Promise<boolean> {
  return stat(path).then((found) => found.isDirectory(), () => false);
}

/** The session `--resume` names, or the latest one. Null when there is none: an id that leads nowhere is no session. */
async function sessionFor(cwd: string, id: string): Promise<Daybook | null> {
  return id === "latest" ? Daybook.latest(cwd) : Daybook.open(cwd, id).catch(() => null);
}

/**
 * What a session is about, for the list of sessions: its first message. Kept
 * short, because it is written again with every turn and a message can be a
 * megabyte of piped text.
 */
function about(message: string): string {
  if (message.length <= ABOUT_LENGTH) return message;
  const cut = message.charCodeAt(ABOUT_LENGTH - 1) >= 0xd800 && message.charCodeAt(ABOUT_LENGTH - 1) <= 0xdbff ? ABOUT_LENGTH - 1 : ABOUT_LENGTH;
  return `${message.slice(0, cut)}…`;
}

const ABOUT_LENGTH = 400;

/** One line of a session's first message, safe to print and cut between characters. */
function oneLine(text: string, columns: number): string {
  return clip(visible(text).replace(/\s+/g, " ").trim(), columns);
}

/** A file larger than this is not read for the sake of counting lines. */
const MOST_COUNTED_BYTES = 2_000_000;

/**
 * A file's text as it is now, for counting what a write changes. Null when
 * there is no such file, when it is too large to be worth it, or when it is
 * one that is never read: then nothing is counted.
 */
function textNow(cwd: string, path: string, charter: Charter): string | null {
  if (charter.isDeniedAlways("read", path)) return null;
  try {
    const file = resolve(cwd, path);
    return statSync(file).size > MOST_COUNTED_BYTES ? null : readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** Where to turn when the model in use cannot look at pictures. */
function seeingModel(models: Map<string, ModelInfo>, tier: PrivacyTier, count: number, how: string): string {
  const other = pickCodingModel(models, tier, { images: count });
  return other ? `Try ${how} ${other.id}` : `No model at "${tier}" can.`;
}

/** Venice's list is public, so this works before there is a key. */
async function listModels(privacy: string | undefined): Promise<number> {
  try {
    const tier = privacy === undefined ? "private" : parseTier(privacy);
    process.stdout.write(`${describeModels(await new VeniceClient({ apiKey: "" }).models(), tier)}\n`);
    return 0;
  } catch (err) {
    process.stderr.write(`${red((err as Error).message)}\n`);
    return 1;
  }
}

/** The sessions of a directory for a person to read, or as one JSON array when `json` is set. */
async function listSessions(cwd: string, json: boolean): Promise<number> {
  const sessions = await Daybook.list(cwd);
  if (json) {
    process.stdout.write(`${JSON.stringify(sessionJson(sessions))}\n`);
    return 0;
  }
  if (sessions.length === 0) {
    process.stdout.write(`${dim("No sessions recorded in this directory.")}\n`);
    return 0;
  }
  for (const s of sessions) {
    const when = new Date(s.updatedAt).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
    process.stdout.write(
      `${bold(visible(s.id))}  ${dim(when)}  ${dim(`${s.turns} ${s.turns === 1 ? "turn" : "turns"}`)}  ${oneLine(sessionName(s), 60)}${s.forkedFrom ? dim(`  (copy of ${visible(s.forkedFrom)})`) : ""}${s.foreign ? dim(`  (${FOREIGN})`) : ""}\n`,
    );
  }
  return 0;
}

/** For good, with the copies undo needs, so it is asked first. */
async function deleteSession(cwd: string, id: string, yes: boolean): Promise<number> {
  const session = (await Daybook.list(cwd)).find((s) => s.id === id);
  if (!session) {
    process.stderr.write(`${red(`No session "${visible(id)}" here.`)} ${dim("Try venicode --sessions")}\n`);
    return 1;
  }
  if (!yes) {
    if (!(process.stdin.isTTY && process.stdout.isTTY)) {
      process.stderr.write(`${red("Not deleted:")} there is no terminal to ask at. ${dim("Add --yes to delete without asking.")}\n`);
      return 1;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(`Delete ${bold(id)} (${oneLine(session.task, 60)}) for good? Your project's files stay as they are. ${dim("[y/N] ")}`);
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) {
      process.stdout.write("Kept.\n");
      return 0;
    }
  }
  await Daybook.remove(cwd, id);
  process.stdout.write(`Deleted ${id}.\n`);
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
    .catch((err) => {
      const message = visible((err as Error).message);
      // A session held by another venicode explains itself: it is printed as it is.
      process.stderr.write(message.startsWith(OPEN_ELSEWHERE) ? `${red(message)}\n` : `${red("venicode failed:")} ${message}\n`);
      return 1;
    })
    // Whichever way it ended, the session is given up before the process goes.
    .then(async (code) => {
      await held?.close().catch(() => {});
      process.exit(code);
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
  const { config, problems } = await readMcpConfig(cwd);
  for (const problem of problems) process.stderr.write(`${yellow(".venicode/mcp.json:")} ${visible(problem)}.\n`);
  if (!hasServers(config) || (await isProjectTrusted(cwd, config))) return config;

  // What is asked about comes from a file in the repository, and is shown as
  // it is written: a command must not be able to hide part of itself.
  const lines = describeServers(config).map((l) => `  ${visible(l)}`).join("\n");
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
