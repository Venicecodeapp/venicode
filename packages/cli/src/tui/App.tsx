import React from "react";
import { Box, Static, Text, useInput } from "ink";
import type { PrivacyTier } from "@veniceapp/venice";
import { tierBadge } from "@veniceapp/venice";
import type { ApprovalRequest } from "@veniceapp/core";
import { statusIcon, type Line, type TuiState } from "./render.js";
import { inline, segment } from "./markdown.js";
import { Prompt } from "./Prompt.js";
import type { InputState, Key } from "./input.js";

export interface AppProps {
  state: TuiState;
  tier: PrivacyTier;
  model: string;
  version?: string;
  contextLimit?: number | null;
  wireTokens?: number;
  /** Set while the charter is waiting on the user. */
  pending: ApprovalRequest | null;
  onAnswer: (answer: "yes" | "no" | "always") => void;
  interrupting: boolean;
  ridotto?: string;
  /** Present in interactive mode; absent for a one-shot run. */
  input?: InputState;
  onKey?: (input: string, key: Key) => void;
  /** True while the agent is working, so the box stops taking keys. */
  busy?: boolean;
  onInterrupt?: () => void;
}

/**
 * Two regions, on purpose.
 *
 * `Static` prints finished lines once and never touches them again — that is
 * what makes the scrollback copyable and the redraws cheap. Everything that
 * still changes lives in the Box below it.
 */
export function App(props: AppProps): React.ReactElement {
  const { state, pending } = props;

  // Ctrl-C has to be caught here. With ink in raw mode the terminal no longer
  // turns it into SIGINT, so a process-level handler never fires and the first
  // press would do nothing at all.
  useInput(
    (input, key) => {
      if (key.ctrl && input === "c") props.onInterrupt?.();
    },
    { isActive: Boolean(props.onInterrupt) },
  );

  return (
    <Box flexDirection="column">
      <Static items={state.done}>{(line, i) => <LineView key={i} line={line} />}</Static>

      {state.streaming ? <Markdown text={state.streaming} /> : null}

      {pending ? <Approval request={pending} onAnswer={props.onAnswer} /> : null}

      {props.interrupting ? (
        <Text color="yellow">Interrupting… press Ctrl-C again to quit.</Text>
      ) : null}

      {props.input && props.onKey ? (
        <Prompt
          state={props.input}
          onKey={props.onKey}
          disabled={props.busy || pending !== null}
          {...(props.busy ? { placeholder: "working… Ctrl-C to interrupt" } : {})}
        />
      ) : null}

      <Status {...props} />
    </Box>
  );
}

function LineView({ line }: { line: Line }): React.ReactElement {
  if (line.kind === "text") return <Markdown text={line.text} />;
  if (line.kind === "note") return <Text dimColor>{`⎯ ${line.text}`}</Text>;
  if (line.kind === "warning") return <Text color="yellow">{`⚠ ${line.text}`}</Text>;
  if (line.kind === "user") {
    return (
      <Box marginTop={1}>
        <Text color="red">{"❯ "}</Text>
        <Text bold>{line.text}</Text>
      </Box>
    );
  }

  const colour =
    line.status === "ok"
      ? "green"
      : line.status === "running"
        ? undefined
        : line.status === "denied"
          ? "yellow"
          : "red";
  return (
    <Box flexDirection="column">
      <Text>
        <Text color={colour}>{statusIcon(line.status)}</Text> <Text bold>{line.name}</Text>{" "}
        <Text dimColor>{truncate(line.target, 70)}</Text>
      </Text>
      {line.detail ? <Text dimColor>{`  ${line.detail}`}</Text> : null}
    </Box>
  );
}

/** Fenced code blocks and `inline code`, nothing more. */
export function Markdown({ text }: { text: string }): React.ReactElement {
  return (
    <Box flexDirection="column">
      {segment(text).map((part, index) =>
        part.kind === "code" ? (
          <Box key={index} flexDirection="column" marginY={part.open ? 0 : 1} paddingLeft={1}>
            {part.lang ? <Text dimColor>{part.lang}</Text> : null}
            <Text color="cyan">{part.text}</Text>
          </Box>
        ) : (
          <Text key={index}>
            {inline(part.text).map((bit, i) =>
              bit.code ? (
                <Text key={i} color="cyan">
                  {bit.text}
                </Text>
              ) : (
                <Text key={i}>{bit.text}</Text>
              ),
            )}
          </Text>
        ),
      )}
    </Box>
  );
}

function Approval({
  request,
  onAnswer,
}: {
  request: ApprovalRequest;
  onAnswer: (answer: "yes" | "no" | "always") => void;
}): React.ReactElement {
  useInput((input, key) => {
    const char = input.toLowerCase();
    if (key.ctrl) return; // Ctrl-C belongs to the app, not to this prompt
    if (char === "y" || key.return) onAnswer("yes");
    else if (char === "a") onAnswer("always");
    else if (char === "n" || key.escape) onAnswer("no");
  });

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1}>
      <Text>
        <Text color="yellow" bold>
          unmask
        </Text>{" "}
        <Text bold>{request.tool}</Text> <Text dimColor>{truncate(request.target, 60)}</Text>
      </Text>
      <Diff request={request} />
      <Text dimColor>[y]es · [n]o · [a]lways this session</Text>
    </Box>
  );
}

function Diff({ request }: { request: ApprovalRequest }): React.ReactElement | null {
  const preview = request.preview;
  if (!preview) return null;
  if (preview.diff.length === 0) {
    return <Text dimColor>{preview.body}</Text>;
  }
  return (
    <Box flexDirection="column">
      {preview.diff.map((line, i) => (
        <Text
          key={i}
          color={line.kind === "add" ? "green" : line.kind === "del" ? "red" : undefined}
          dimColor={line.kind !== "add" && line.kind !== "del"}
        >
          {prefix(line.kind)}
          {line.text}
        </Text>
      ))}
    </Box>
  );
}

function prefix(kind: string): string {
  if (kind === "add") return "+";
  if (kind === "del") return "-";
  return " ";
}

function Status(props: AppProps): React.ReactElement {
  const { state, tier, model } = props;
  const parts = [model, `turn ${state.turns}`];

  // The point of the product, on screen at all times: which mask, how full the
  // ledger is, how much is actually being sent.
  if (props.contextLimit && props.wireTokens !== undefined) {
    parts.push(`ledger ${Math.round((props.wireTokens / props.contextLimit) * 100)}%`);
  }
  if (props.wireTokens !== undefined) parts.push(`${thousands(props.wireTokens)} tok`);
  if (props.ridotto) parts.push(`ridotto ${props.ridotto}`);

  return (
    <Box marginTop={1} justifyContent="space-between">
      <Text>
        <Text color={tier === "sealed" ? "green" : "yellow"}>{tierBadge(tier)}</Text>
        <Text dimColor>{` ${parts.join(" · ")}`}</Text>
      </Text>
      {props.version ? <Text dimColor>{`v${props.version}`}</Text> : null}
    </Box>
  );
}

function thousands(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
