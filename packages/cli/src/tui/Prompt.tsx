import React from "react";
import { Box, Text, useInput } from "ink";
import { position, suggest, type InputState, type Key } from "./input.js";

export interface PromptProps {
  state: InputState;
  onKey: (input: string, key: Key) => void;
  /** Shown when the box is empty. */
  placeholder?: string;
  disabled?: boolean;
  /** What can follow a slash, for the line of suggestions under the box. */
  commands?: ReadonlyArray<{ name: string; about: string }>;
}

/** Suggestions that fit on one line: more than this and typing another letter is quicker than reading. */
const MOST_SUGGESTED = 8;

/**
 * The input box.
 *
 * All the editing lives in `applyKey`; this draws the result and shows the
 * cursor by inverting the character under it, which is the only way to put a
 * cursor somewhere in ink without taking over the terminal.
 */
export function Prompt({ state, onKey, placeholder, disabled, commands = [] }: PromptProps): React.ReactElement {
  useInput((input, key) => onKey(input, key as Key), { isActive: !disabled });

  const lines = state.value.split("\n");
  const { row, column } = position(state);
  const names = suggest(state.value, commands.map((command) => command.name));
  const only = names.length === 1 ? commands.find((command) => command.name === names[0]) : undefined;
  const hint = disabled || names.length === 0
    ? null
    : only
      ? `${only.name}  ${only.about}${only.name === state.value ? "" : "  · Tab"}`
      : `${names.slice(0, MOST_SUGGESTED).join("  ")}${names.length > MOST_SUGGESTED ? "  …" : ""}  · Tab`;

  return (
    <Box flexDirection="column" marginTop={1}>
      {state.value === "" ? (
        <Text>
          <Text color="red">{"❯ "}</Text>
          <Text dimColor>{placeholder ?? "Describe the task, or /help"}</Text>
        </Text>
      ) : (
        lines.map((line, index) => (
          <Text key={index}>
            <Text color="red">{index === 0 ? "❯ " : "  "}</Text>
            {index === row ? <WithCursor line={line} column={column} /> : <Text>{line}</Text>}
          </Text>
        ))
      )}
      {hint ? <Text dimColor>{`  ${hint}`}</Text> : null}
    </Box>
  );
}

function WithCursor({ line, column }: { line: string; column: number }): React.ReactElement {
  const before = line.slice(0, column);
  const at = line[column] ?? " ";
  const after = line.slice(column + 1);
  return (
    <Text>
      {before}
      <Text inverse>{at}</Text>
      {after}
    </Text>
  );
}
