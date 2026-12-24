import React from "react";
import { Box, Text, useInput, usePaste } from "ink";
import { boxView, suggest, type BoxView, type InputState, type Key } from "./input.js";

export interface PromptProps {
  look: PromptLook;
  onKey: (input: string, key: Key) => void;
  /** Text from the clipboard, when the terminal says that is what it is. */
  onPaste?: (text: string) => void;
  /** An approval is being asked: the box takes no keys until it is answered. */
  disabled?: boolean;
}

/** What the box shows, worked out before it is drawn so that its height is known. */
export interface PromptLook {
  /** The rows of what was typed; null for an empty box. */
  box: BoxView | null;
  placeholder: string;
  /** One line under the box: the commands that fit, or what Enter will do. */
  hint: string | null;
  /** Rows the whole thing takes on screen, the gap above it included. */
  height: number;
  /** Drawn dim, because it is not taking keys. */
  dim: boolean;
  gap: boolean;
}

export interface PromptNow {
  state: InputState;
  columns: number;
  rows: number;
  /** The agent is working: what is sent now waits for it. */
  busy?: boolean;
  /** An approval is being asked. */
  disabled?: boolean;
  /** Messages already waiting for the task to end. */
  queued?: number;
  commands?: ReadonlyArray<{ name: string; about: string }>;
  placeholder?: string;
}

/** Suggestions that fit on one line: more than this and typing another letter is quicker than reading. */
const MOST_SUGGESTED = 8;

/**
 * Rows of typed text on screen at once. About ten on a tall terminal and fewer
 * on a short one, so that the box, the status line and an approval prompt
 * together always stay shorter than the screen.
 */
export function boxRows(rows: number): number {
  return Math.max(1, Math.min(10, Math.floor(rows / 2) - 4));
}

export function promptLook(now: PromptNow): PromptLook {
  const { state, busy = false, disabled = false, queued = 0, commands = [] } = now;
  // A terminal too short for the gaps does without them.
  const gap = now.rows >= 12;
  const hint = disabled ? null : hintFor(state.value, commands, busy, queued);
  const placeholder = disabled
    ? "answer the question above first"
    : busy
      ? "working… Esc interrupts. You can type the next message."
      : (now.placeholder ?? "Describe the task, or /help");

  if (state.value === "") {
    return { box: null, placeholder, hint, height: (gap ? 1 : 0) + 1 + (hint ? 1 : 0), dim: disabled, gap };
  }
  // While a question is on screen the box is one row: the question needs the room.
  const all = boxView(state, now.columns, disabled ? 1 : boxRows(now.rows));
  const box = disabled ? { ...all, above: 0, below: 0 } : all;
  const marks = (box.above > 0 ? 1 : 0) + (box.below > 0 ? 1 : 0);
  return { box, placeholder, hint, height: (gap ? 1 : 0) + box.rows.length + marks + (hint ? 1 : 0), dim: disabled, gap };
}

function hintFor(value: string, commands: ReadonlyArray<{ name: string; about: string }>, busy: boolean, queued: number): string | null {
  const names = suggest(value, commands.map((command) => command.name));
  if (names.length === 1) {
    const only = commands.find((command) => command.name === names[0])!;
    return `${only.name}  ${only.about}${only.name === value ? "" : "  · Tab"}`;
  }
  if (names.length > 1) return `${names.slice(0, MOST_SUGGESTED).join("  ")}${names.length > MOST_SUGGESTED ? "  …" : ""}  · Tab`;
  if (busy && value.trim() !== "") return "Enter keeps this for when the task ends";
  if (queued > 0) return `${queued} ${queued === 1 ? "message waits" : "messages wait"} for the task to end`;
  return null;
}

function more(count: number): string {
  return `  … ${count} more ${count === 1 ? "line" : "lines"}`;
}

/**
 * The input box.
 *
 * All the editing lives in `applyKey`, and what is on screen in `promptLook`;
 * this draws the result and shows the cursor by inverting the character under
 * it, which is the only way to put a cursor somewhere in ink without taking
 * over the terminal. Every row is cut to fit beforehand and never wraps, so
 * the box is exactly as tall as `look.height` says.
 */
export function Prompt({ look, onKey, onPaste, disabled }: PromptProps): React.ReactElement {
  useInput((input, key) => onKey(input, key as Key), { isActive: !disabled });
  // With this the terminal marks a paste as one, so a line break inside it is
  // never taken for Enter, however the paste is cut up on its way here.
  usePaste((text) => onPaste?.(text), { isActive: !disabled && onPaste !== undefined });

  const { box } = look;
  return (
    <Box flexDirection="column" marginTop={look.gap ? 1 : 0}>
      {box === null ? (
        <Text wrap="truncate">
          <Text color="red" dimColor={look.dim}>{"❯ "}</Text>
          <Text dimColor>{look.placeholder}</Text>
        </Text>
      ) : (
        <>
          {box.above > 0 ? <Text dimColor wrap="truncate">{more(box.above)}</Text> : null}
          {box.rows.map((row, index) => (
            <Text key={index} wrap="truncate" dimColor={look.dim}>
              <Text color="red">{row.first ? "❯ " : "  "}</Text>
              {row.cursor ? (
                <>
                  {row.cursor.before}
                  <Text inverse={!look.dim}>{row.cursor.at}</Text>
                  {row.cursor.after}
                </>
              ) : (
                row.text
              )}
            </Text>
          ))}
          {box.below > 0 ? <Text dimColor wrap="truncate">{more(box.below)}</Text> : null}
        </>
      )}
      {look.hint ? <Text dimColor wrap="truncate">{`  ${look.hint}`}</Text> : null}
    </Box>
  );
}
