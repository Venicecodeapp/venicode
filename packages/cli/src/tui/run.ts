import React from "react";
import { render, type RenderOptions } from "ink";
import type { PrivacyTier } from "@venicode/venice";
import { tierRank } from "@venicode/venice";
import { visible, type AgentEvent, type ApprovalRequest } from "@venicode/core";
import { App } from "./App.js";
import { append, countChange, ctrlC, initialState, readyForNext, reduce, showChange, withStats, type Answer, type Line, type TuiState } from "./render.js";
import { HISTORY_SIZE, applyKey, emptyInput, paste, type InputState, type Key } from "./input.js";
import { pickerKey, type PickerItem, type PickerKeys, type PickerState } from "./picker.js";

export interface TuiHandle {
  onEvent: (event: AgentEvent) => void;
  approve: (request: ApprovalRequest) => Promise<boolean>;
  setInterrupting: (value: boolean) => void;
  /**
   * Waits for the next thing the user sends. What was sent while the agent
   * worked comes first, in the order it was typed. Resolves null when they leave.
   */
  ask: () => Promise<string | null>;
  /** The agent is working: what is sent now waits until it is done. */
  setBusy: (value: boolean) => void;
  /** Ctrl-C, from the keyboard or as a signal. */
  ctrlC: () => void;
  /** End a pending `ask` with null. False when nobody was asking. */
  leave: () => boolean;
  say: (line: Line) => void;
  setModel: (model: string) => void;
  setTier: (tier: PrivacyTier) => void;
  setUsage: (wireTokens: number, contextLimit: number | null) => void;
  setPlan: (on: boolean) => void;
  /** Another session from here on, with what it has cost so far; null while there is none on record. */
  setSession: (id: string | null, costUsd?: number | null) => void;
  /** The project's files, for what can follow an `@`. */
  setFiles: (files: readonly string[]) => void;
  /** Put text in the box, as if it had been typed. */
  setInput: (text: string) => void;
  /**
   * Show a list in place of the box and wait for a choice: the index of the
   * item taken, or null when the list was closed without one.
   */
  pick: (title: string, items: PickerItem[], note?: string) => Promise<number | null>;
  /** What can follow a slash: suggested under the box, and finished by Tab. */
  setCommands: (commands: ReadonlyArray<{ name: string; about: string }>) => void;
  readonly balanceUsd: number | null;
  readonly balanceDiem: number | null;
  nextTask: () => void;
  stop: () => Promise<void>;
}

export interface TuiOptions {
  tier: PrivacyTier;
  model: string;
  version?: string;
  contextLimit?: number | null;
  ridotto?: string;
  /** What a resumed session has cost already. */
  costUsd?: number | null;
  /** Plan mode is on from the start. */
  plan?: boolean;
  /** Show an input box and let the user keep going. */
  interactive?: boolean;
  /** Stop the task that is running. */
  onInterrupt?: () => void;
  /** Leave: Ctrl-C a second time. */
  onQuit?: () => void;
  /** How long an approval prompt must be left alone before a key answers it. */
  approvalQuietMs?: number;
  /** Lines sent in earlier sessions, oldest first, to go back to and to search. */
  history?: readonly string[];
  /**
   * Save an approval for later sessions. Resolves null when it was saved, or
   * with the reason why it holds for this session only. Without it the prompt
   * offers no lasting answer.
   */
  onAlways?: (request: ApprovalRequest) => Promise<string | null>;
  /** The text of a file as it is now, or null when there is none: what a write is counted against. */
  before?: (path: string) => string | null;
  /** Streams to draw on instead of the process's own, for tests. */
  render?: Pick<RenderOptions, "stdout" | "stdin" | "patchConsole">;
}

/** How long after Ctrl-C at an empty prompt a second one leaves. */
const QUIT_WINDOW_MS = 2000;

/**
 * Mounts the ink app and hands back what the agent and the loop need.
 *
 * State lives here rather than inside a component so the agent never waits on
 * React: events are folded as they arrive, and the UI re-renders from the
 * result.
 */
export function startTui(opts: TuiOptions): TuiHandle {
  let state: TuiState = { ...initialState, costUsd: opts.costUsd ?? null };
  let input: InputState = { ...emptyInput, history: (opts.history ?? []).slice(-HISTORY_SIZE) };
  let files: readonly string[] = [];
  let picker: PickerState | null = null;
  let picked: ((index: number | null) => void) | null = null;
  let pending: ApprovalRequest | null = null;
  let answer: ((value: Answer) => void) | null = null;
  let waiting: ((value: string | null) => void) | null = null;
  /** Sent while the agent was working, oldest first. */
  let queue: string[] = [];
  let interrupting = false;
  let quitHint: ReturnType<typeof setTimeout> | null = null;
  /** The wait for a second Ctrl-C began with one that stopped a task. */
  let afterInterrupt = false;
  let busy = false;
  let tier = opts.tier;
  // Names from the command line and from Venice's list are drawn like any other text from outside.
  let model = visible(opts.model);
  let contextLimit = opts.contextLimit ?? null;
  let wireTokens: number | undefined;
  let ridotto = opts.ridotto;
  let plan = opts.plan ?? false;
  const sessionAllowed = new Set<string>();
  let commands: ReadonlyArray<{ name: string; about: string }> = [];

  // The element handed over is always an App. Wrapping it in a function made
  // here would be a new component type every time, and React would unmount and
  // remount the lot: the whole conversation printed again on every event.
  const instance = render(view(), { exitOnCtrlC: false, ...opts.render });

  function view() {
    return React.createElement(App, {
      state,
      tier,
      model,
      pending,
      interrupting,
      quitHint: quitHint !== null,
      busy,
      queued: queue.length,
      contextLimit,
      ...(opts.version ? { version: opts.version } : {}),
      ...(wireTokens !== undefined ? { wireTokens } : {}),
      ...(ridotto ? { ridotto } : {}),
      plan,
      commands,
      files,
      picker,
      onPickerKey: handlePickerKey,
      savesApprovals: opts.onAlways !== undefined,
      ...(opts.interactive ? { input, onKey: handleKey, onPaste: handlePaste } : {}),
      ...(opts.onInterrupt ? { onInterrupt: handleCtrlC, onEscape: handleEscape } : {}),
      ...(opts.approvalQuietMs !== undefined ? { approvalQuietMs: opts.approvalQuietMs } : {}),
      onAnswer: (value: Answer) => answer?.(value),
    });
  }

  /** Set once the interface is taken down: what arrives after that has nowhere to be drawn. */
  let stopped = false;

  function paint(): void {
    if (stopped) return;
    instance.rerender(view());
  }

  /**
   * Esc closed a search or a list a moment ago. The same key press reaches
   * the app as well, where Esc stops a task, and it must not do both.
   */
  let escapeTaken = false;
  function takeEscape(): void {
    escapeTaken = true;
    setImmediate(() => {
      escapeTaken = false;
    });
  }

  function handleKey(text: string, key: Key): void {
    // Ctrl-D on an empty box ends the session, the way a shell does.
    if (key.ctrl && text === "d" && input.value === "") {
      waiting?.(null);
      waiting = null;
      return;
    }
    // Ctrl-C is the session's, and is handled where the app catches it.
    if (key.ctrl && text === "c") return;
    if (key.escape && input.search) takeEscape();
    const result = applyKey(input, text, key, commands.map((command) => command.name), files);
    input = result.state;
    if (result.submit !== undefined) send(result.submit);
    paint();
  }

  function handlePickerKey(key: PickerKeys): void {
    if (!picker) return;
    if (key.escape) takeEscape();
    const result = pickerKey(picker, key);
    if ("state" in result) picker = result.state;
    else closePicker("pick" in result ? result.pick : null);
    paint();
  }

  function closePicker(index: number | null): void {
    const resolve = picked;
    picker = null;
    picked = null;
    resolve?.(index);
  }

  function handlePaste(text: string): void {
    input = paste(input, text);
    paint();
  }

  /** To whoever is waiting for a message; with the agent at work, onto the queue. */
  function send(line: string): void {
    if (!waiting) {
      queue.push(line);
      return;
    }
    const resolve = waiting;
    waiting = null;
    resolve(line);
  }

  /**
   * Stop the task. What was queued behind it goes back into the box: somebody
   * who stops the work wants to look, not to have the next message go out.
   */
  function interrupt(): void {
    if (queue.length > 0) {
      const back = [...queue, input.value].filter((text) => text !== "").join("\n");
      input = { ...input, value: back, cursor: back.length, historyIndex: null, search: null };
      queue = [];
    }
    opts.onInterrupt?.();
    paint();
  }

  function handleEscape(): void {
    if (!escapeTaken) interrupt();
  }

  function handleCtrlC(): void {
    // A list is something to get out of, and Ctrl-C gets out of it without choosing.
    if (picker) {
      closePicker(null);
      stopped = true;
      paint();
      return;
    }
    const armed = quitHint !== null;
    // Pressed twice to get out of a task: the task may have stopped between
    // the two, and the second press still means what it meant. It does not
    // turn into clearing a line that was typed while the task ran.
    const typed = (input.value !== "" || input.search !== null) && !(armed && afterInterrupt);
    if (quitHint) clearTimeout(quitHint);
    quitHint = null;

    switch (ctrlC({ busy, interrupting, typed, armed })) {
      case "interrupt":
        interrupt();
        arm(true);
        return;
      case "quit":
        opts.onQuit?.();
        return;
      case "clear":
        input = { ...input, value: "", cursor: 0, historyIndex: null, search: null };
        break;
      case "warn":
        arm(false);
        break;
    }
    paint();
  }

  /** For two seconds from now, one more Ctrl-C leaves. */
  function arm(interrupted: boolean): void {
    afterInterrupt = interrupted;
    quitHint = setTimeout(() => {
      quitHint = null;
      paint();
    }, QUIT_WINDOW_MS);
    // The hint must not keep a finished process alive for its two seconds.
    quitHint.unref();
  }

  return {
    onEvent(event) {
      state = reduce(state, event);
      // A write names the whole new text. What it adds and takes out is known
      // only against the file as it is now, before the tool has run.
      if (event.type === "tool-start" && event.name === "write" && opts.before) {
        const { path, content } = (event.input ?? {}) as Record<string, unknown>;
        const before = typeof path === "string" && typeof content === "string" ? opts.before(path) : null;
        if (before !== null) state = withStats(state, event.name, event.target, countChange(before, content as string));
      }
      paint();
    },

    async approve(request) {
      const key = `${request.tool}:${request.target}`;
      if (sessionAllowed.has(key)) return true;

      // The preview comes clean from core. The tool and its target are drawn
      // next to it, so they are made visible on the same footing.
      pending = { ...request, tool: visible(request.tool), target: visible(request.target) };
      state = showChange(state, request.preview);
      // The preview is what core will do, counted by core.
      const { added, removed } = request.preview.stats;
      if (added > 0 || removed > 0) state = withStats(state, request.tool, request.target, { added, removed });
      paint();
      const choice = await new Promise<Answer>((resolve) => {
        answer = resolve;
      });
      pending = null;
      answer = null;
      paint();

      if (choice === "always" || choice === "forever") sessionAllowed.add(key);
      if (choice === "forever" && opts.onAlways) {
        // Said either way: a rule that was not written must not be taken for one that was.
        const why = await opts.onAlways(request).catch((err: Error) => err.message);
        const what = `${request.tool} ${request.target}`.trim();
        state = append(state, {
          kind: "note",
          text:
            why === null
              ? `Saved in ~/.venicode/charter.json: ${what} is allowed from now on, in this project.`
              : `Allowed for this session only, and not saved: ${what}. ${why}`,
        });
        paint();
      }
      return choice !== "no";
    },

    ask() {
      const next = queue.shift();
      if (next !== undefined) {
        paint();
        return Promise.resolve(next);
      }
      return new Promise<string | null>((resolve) => {
        waiting = resolve;
        paint();
      });
    },

    ctrlC: handleCtrlC,

    leave() {
      if (!waiting) return false;
      const resolve = waiting;
      waiting = null;
      resolve(null);
      return true;
    },

    setBusy(value) {
      busy = value;
      paint();
    },

    say(line) {
      state = append(state, line);
      paint();
    },

    setModel(next) {
      model = visible(next);
      paint();
    },

    setTier(next) {
      // A tier change is the one setting that gets shouted about. Going down
      // is the thing the product exists to prevent happening quietly.
      if (tierRank(next) < tierRank(tier)) {
        state = append(state, {
          kind: "warning",
          text: `Privacy tier lowered: ${tier} → ${next}. Requests from here on are less protected.`,
        });
      }
      tier = next;
      paint();
    },

    setUsage(tokens, limit) {
      wireTokens = tokens;
      contextLimit = limit;
      paint();
    },

    setPlan(on) {
      plan = on;
      paint();
    },

    setCommands(next) {
      // The line about a command comes from a file in the project.
      commands = next.map((command) => ({ name: visible(command.name), about: visible(command.about) }));
      paint();
    },

    setSession(id, costUsd = null) {
      ridotto = id ?? undefined;
      state = { ...state, costUsd };
      paint();
    },

    setFiles(next) {
      files = next;
      paint();
    },

    setInput(text) {
      input = { ...input, value: text, cursor: text.length, historyIndex: null, search: null };
      paint();
    },

    pick(title, items, note) {
      // Titles and first requests come from the record, which may have come with the project.
      picker = {
        title: visible(title),
        items: items.map((item) => ({ label: visible(item.label), ...(item.detail ? { detail: visible(item.detail) } : {}) })),
        index: 0,
        ...(note ? { note: visible(note) } : {}),
      };
      paint();
      return new Promise<number | null>((resolve) => {
        picked = resolve;
      });
    },

    get balanceUsd() {
      return state.balanceUsd;
    },
    get balanceDiem() {
      return state.balanceDiem;
    },

    nextTask() {
      // The box is left as it is: what was typed while the agent worked is
      // still being written.
      state = readyForNext(state);
      paint();
    },

    setInterrupting(value) {
      interrupting = value;
      // The agent has already taken an interrupt as "no"; take the question
      // off the screen with it.
      if (value && answer) answer("no");
      paint();
    },

    async stop() {
      waiting?.(null);
      closePicker(null);
      stopped = true;
      if (quitHint) clearTimeout(quitHint);
      instance.unmount();
      await instance.waitUntilExit();
    },
  };
}
