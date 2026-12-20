import React from "react";
import { render } from "ink";
import type { PrivacyTier } from "@veniceapp/venice";
import { tierRank } from "@veniceapp/venice";
import type { AgentEvent, ApprovalRequest } from "@veniceapp/core";
import { App } from "./App.js";
import { append, initialState, readyForNext, reduce, type Line, type TuiState } from "./render.js";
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
  nextTask: () => void;
  stop: () => Promise<void>;
}

export interface TuiOptions {
  tier: PrivacyTier;
  model: string;
  version?: string;
  contextLimit?: number | null;
  ridotto?: string;
  /** Show an input box and let the user keep going. */
  interactive?: boolean;
  onInterrupt?: () => void;
}

/**
 * Mounts the ink app and hands back what the agent and the loop need.
 *
 * State lives here rather than inside a component so the agent never waits on
 * React: events are folded as they arrive, and the UI re-renders from the
 * result.
 */
export function startTui(opts: TuiOptions): TuiHandle {
  let state: TuiState = initialState;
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
  const sessionAllowed = new Set<string>();

  const instance = render(React.createElement(() => view()), { exitOnCtrlC: false });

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
      ...(opts.ridotto ? { ridotto: opts.ridotto } : {}),
      ...(opts.interactive ? { input, onKey: handleKey } : {}),
      ...(opts.onInterrupt ? { onInterrupt: opts.onInterrupt } : {}),
      onAnswer: (value: "yes" | "no" | "always") => answer?.(value),
    });
  }

  function paint(): void {
    instance.rerender(React.createElement(() => view()));
  }

  function handleKey(text: string, key: Key): void {
    // Ctrl-D on an empty box ends the session, the way a shell does.
    if (key.ctrl && text === "d" && input.value === "") {
      waiting?.(null);
      waiting = null;
      return;
    }
    const result = applyKey(input, text, key);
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
