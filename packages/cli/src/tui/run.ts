import React from "react";
import { render, type RenderOptions } from "ink";
import type { PrivacyTier } from "@venicode/venice";
import { tierRank } from "@venicode/venice";
import type { AgentEvent, ApprovalRequest } from "@venicode/core";
import { App } from "./App.js";
import { append, initialState, readyForNext, reduce, showChange, type Line, type TuiState } from "./render.js";
import { applyKey, emptyInput, type InputState, type Key } from "./input.js";

export interface TuiHandle {
  onEvent: (event: AgentEvent) => void;
  approve: (request: ApprovalRequest) => Promise<boolean>;
  setInterrupting: (value: boolean) => void;
  /** Waits for the next thing the user types. Resolves null when they leave. */
  ask: () => Promise<string | null>;
  /** The agent is working: the input box stops accepting keys. */
  setBusy: (value: boolean) => void;
  say: (line: Line) => void;
  setModel: (model: string) => void;
  setTier: (tier: PrivacyTier) => void;
  setUsage: (wireTokens: number, contextLimit: number | null) => void;
  setPlan: (on: boolean) => void;
  /** A new session, with nothing spent yet. */
  setSession: (id: string) => void;
  /** What can follow a slash: suggested under the box, and finished by Tab. */
  setCommands: (commands: ReadonlyArray<{ name: string; about: string }>) => void;
  readonly balanceUsd: number | null;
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
  onInterrupt?: () => void;
  /** Streams to draw on instead of the process's own, for tests. */
  render?: Pick<RenderOptions, "stdout" | "stdin" | "patchConsole">;
}

/**
 * Mounts the ink app and hands back what the agent and the loop need.
 *
 * State lives here rather than inside a component so the agent never waits on
 * React: events are folded as they arrive, and the UI re-renders from the
 * result.
 */
export function startTui(opts: TuiOptions): TuiHandle {
  let state: TuiState = { ...initialState, costUsd: opts.costUsd ?? null };
  let input: InputState = emptyInput;
  let pending: ApprovalRequest | null = null;
  let answer: ((value: "yes" | "no" | "always") => void) | null = null;
  let waiting: ((value: string | null) => void) | null = null;
  let interrupting = false;
  let busy = false;
  let tier = opts.tier;
  let model = opts.model;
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
      busy,
      contextLimit,
      ...(opts.version ? { version: opts.version } : {}),
      ...(wireTokens !== undefined ? { wireTokens } : {}),
      ...(ridotto ? { ridotto } : {}),
      plan,
      commands,
      ...(opts.interactive ? { input, onKey: handleKey } : {}),
      ...(opts.onInterrupt ? { onInterrupt: opts.onInterrupt } : {}),
      onAnswer: (value: "yes" | "no" | "always") => answer?.(value),
    });
  }

  function paint(): void {
    instance.rerender(view());
  }

  function handleKey(text: string, key: Key): void {
    // Ctrl-D on an empty box ends the session, the way a shell does.
    if (key.ctrl && text === "d" && input.value === "") {
      waiting?.(null);
      waiting = null;
      return;
    }
    const result = applyKey(input, text, key, commands.map((command) => command.name));
    input = result.state;
    if (result.submit !== undefined && waiting) {
      const resolve = waiting;
      waiting = null;
      resolve(result.submit);
    }
    paint();
  }

  return {
    onEvent(event) {
      state = reduce(state, event);
      paint();
    },

    async approve(request) {
      const key = `${request.tool}:${request.target}`;
      if (sessionAllowed.has(key)) return true;

      pending = request;
      state = showChange(state, request.preview);
      paint();
      const choice = await new Promise<"yes" | "no" | "always">((resolve) => {
        answer = resolve;
      });
      pending = null;
      answer = null;
      paint();

      if (choice === "always") sessionAllowed.add(key);
      return choice !== "no";
    },

    ask() {
      return new Promise<string | null>((resolve) => {
        waiting = resolve;
        paint();
      });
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
      model = next;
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
      commands = next;
      paint();
    },

    setSession(id) {
      ridotto = id;
      state = { ...state, costUsd: null };
      paint();
    },

    get balanceUsd() {
      return state.balanceUsd;
    },

    nextTask() {
      state = readyForNext(state);
      // The box is cleared but the history is not: pressing up should still
      // reach what was typed two tasks ago.
      input = { ...emptyInput, history: input.history };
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
      instance.unmount();
      await instance.waitUntilExit();
    },
  };
}
