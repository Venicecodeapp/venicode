import React, { useEffect, useRef, useState } from "react";
import { Box, Static, Text, useInput, useWindowSize } from "ink";
import type { PrivacyTier } from "@venicode/venice";
import { tierBadge } from "@venicode/venice";
import type { ApprovalRequest, Preview } from "@venicode/core";
import { APPROVAL_QUIET_MS, answerKey, dollars, lastRows, settle, statusIcon, type Answer, type Line, type TuiState } from "./render.js";
import { highlight, prose, segment, type Row, type Span, type Tone } from "./markdown.js";
import { pickerView, type PickerKeys, type PickerState, type PickerView } from "./picker.js";
import { Prompt, promptLook } from "./Prompt.js";
import type { InputState, Key } from "./input.js";
import { clip } from "./width.js";
import { tint } from "./tint.js";

export interface AppProps {
  state: TuiState;
  tier: PrivacyTier;
  model: string;
  version?: string;
  contextLimit?: number | null;
  wireTokens?: number;
  /** Set while the charter is waiting on the user. */
  pending: ApprovalRequest | null;
  onAnswer: (answer: Answer) => void;
  interrupting: boolean;
  /** Ctrl-C was pressed at an empty prompt: once more, soon, and the session ends. */
  quitHint?: boolean;
  /** Plan mode is on. */
  plan?: boolean;
  ridotto?: string;
  /** Present in interactive mode; absent for a one-shot run. */
  input?: InputState;
  onKey?: (input: string, key: Key) => void;
  onPaste?: (text: string) => void;
  /** True while the agent is working: what is typed now is sent when it is done. */
  busy?: boolean;
  /** Messages typed while it worked, waiting their turn. */
  queued?: number;
  /** What can follow a slash. */
  commands?: ReadonlyArray<{ name: string; about: string }>;
  /** The project's files, for what can follow an `@`. */
  files?: readonly string[];
  /** A list to pick from, shown in place of the input box while it is open. */
  picker?: PickerState | null;
  onPickerKey?: (key: PickerKeys) => void;
  /** "Always" can be saved for later sessions, so the prompt offers it. */
  savesApprovals?: boolean;
  /** Ctrl-C. What it means depends on what is going on, which the session knows. */
  onInterrupt?: () => void;
  /** Esc while the agent is working and nothing is being asked. */
  onEscape?: () => void;
  /** How long an approval prompt must be left alone before a key answers it. */
  approvalQuietMs?: number;
}

/** Rows an approval prompt takes: two of text inside a border. */
const APPROVAL_ROWS = 4;

/**
 * Two regions, on purpose.
 *
 * `Static` prints a line once and never touches it again — that is what makes
 * the scrollback copyable and the redraws cheap. So only lines that are final
 * go there; everything that still changes lives in the Box below it.
 *
 * That Box has to stay shorter than the screen. The moment it is as tall, ink
 * can no longer redraw it in place: it wipes the screen and prints everything
 * again on every frame, which leaves a copy in the scrollback for each word of
 * the answer. So its height is worked out here, not hoped for. What is under
 * the answer never wraps and is counted row by row; the answer and the tools
 * still running get the rows that are left and are cut off at the top beyond
 * them.
 */
export function App(props: AppProps): React.ReactElement {
  const { state, pending } = props;
  const { rows, columns } = useWindowSize();
  const { settled, live } = settle(state.done);
  const busy = props.busy ?? false;

  // Ctrl-C has to be caught here. With ink in raw mode the terminal no longer
  // turns it into SIGINT, so a process-level handler never fires and the first
  // press would do nothing at all.
  useInput(
    (input, key) => {
      if (key.ctrl && input === "c") props.onInterrupt?.();
      // At an approval prompt Esc is an answer, and belongs to the prompt.
      // And while a search or a list is open, Esc closes that and stops nothing.
      else if (key.escape && busy && pending === null && !props.input?.search && !props.picker) props.onEscape?.();
    },
    { isActive: Boolean(props.onInterrupt) },
  );

  const gap = rows >= 12;
  const list = props.picker && pending === null ? pickerView(props.picker, columns, rows) : null;
  const look =
    props.input && props.onKey && !props.picker
      ? promptLook({
          state: props.input,
          columns,
          rows,
          busy,
          disabled: pending !== null,
          ...(props.queued !== undefined ? { queued: props.queued } : {}),
          ...(props.commands ? { commands: props.commands } : {}),
          ...(props.files ? { files: props.files } : {}),
        })
      : null;
  const notice = props.interrupting || props.quitHint;
  const under = (pending ? APPROVAL_ROWS : 0) + (notice ? 1 : 0) + (look ? look.height : 0) + (list ? list.height : 0) + (gap ? 2 : 1);
  const room = Math.max(0, rows - 1 - under);

  return (
    <Box flexDirection="column">
      <Static items={settled}>{(line, i) => <LineView key={i} line={line} />}</Static>

      {room > 0 ? (
        <Box flexDirection="column" maxHeight={room} overflow="hidden" justifyContent="flex-end">
          <Box flexDirection="column" flexShrink={0}>
            {live.map((line, i) => <LineView key={i} line={line} />)}
            {/* One column less than there is: a block of code is drawn one column in. */}
            {state.streaming ? <Markdown text={lastRows(state.streaming, room, columns - 1)} live /> : null}
            {state.thinking && !state.streaming ? <Text dimColor>thinking…</Text> : null}
          </Box>
        </Box>
      ) : null}

      {pending ? (
        <Approval
          request={pending}
          onAnswer={props.onAnswer}
          quietMs={props.approvalQuietMs ?? APPROVAL_QUIET_MS}
          saves={props.savesApprovals ?? false}
        />
      ) : null}

      {props.interrupting ? (
        <Text color={tint("yellow")} wrap="truncate">Interrupting… press Ctrl-C again to quit.</Text>
      ) : props.quitHint ? (
        <Text dimColor wrap="truncate">Press Ctrl-C again to quit.</Text>
      ) : null}

      {look && props.onKey ? (
        <Prompt look={look} onKey={props.onKey} disabled={pending !== null} {...(props.onPaste ? { onPaste: props.onPaste } : {})} />
      ) : null}

      {list && props.onPickerKey ? <Picker view={list} onKey={props.onPickerKey} /> : null}

      <Status {...props} gap={gap} />
    </Box>
  );
}

function LineView({ line }: { line: Line }): React.ReactElement {
  if (line.kind === "text") return <Markdown text={line.text} />;
  if (line.kind === "note") return <Text dimColor>{`⎯ ${line.text}`}</Text>;
  if (line.kind === "warning") return <Text color={tint("yellow")}>{`⚠ ${line.text}`}</Text>;
  if (line.kind === "change") return <Change preview={line.preview} />;
  if (line.kind === "user") {
    return (
      <Box marginTop={1}>
        <Text color={tint("red")}>{"❯ "}</Text>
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
        <Text color={tint(colour)}>{statusIcon(line.status)}</Text> <Text bold>{line.name}</Text>{" "}
        <Text dimColor>{clip(line.label ?? line.target, 70)}</Text>
        {line.stats ? (
          <Text dimColor>
            {"  "}
            <Text color={tint("green")}>{`+${line.stats.added}`}</Text> <Text color={tint("red")}>{`-${line.stats.removed}`}</Text>
          </Text>
        ) : null}
        {line.output && line.earlier ? <Text dimColor>{`  ${line.earlier + line.output.length} lines, the last:`}</Text> : null}
      </Text>
      {/* While it runs only the latest, so that this stays shorter than the screen. */}
      {line.looked ? <Text dimColor>{`  · ${line.status === "running" ? line.looked.at(-1) : line.looked.join(" · ")}`}</Text> : null}
      {line.detail ? <Text dimColor>{`  ${line.detail}`}</Text> : null}
      {/* Each on one row, cut at the edge: a row that wrapped would make the call as tall as its output is wide. */}
      {line.output?.map((row, i) => (
        <Text key={i} dimColor wrap="truncate-end">{`  │ ${row}`}</Text>
      ))}
    </Box>
  );
}

/** How each kind of piece is drawn. One quiet colour for code, and three more for what stands out in it. */
function look(tone: Tone): { color?: string | undefined; bold?: boolean; dimColor?: boolean } {
  switch (tone) {
    case "code":
      return { color: tint("cyan") };
    case "keyword":
      return { color: tint("magenta") };
    case "string":
      return { color: tint("green") };
    case "comment":
    case "dim":
    case "address":
      return { dimColor: true };
    case "bold":
    case "heading":
      return { bold: true };
    case "plain":
      return {};
  }
}

function Spans({ spans }: { spans: Span[] }): React.ReactElement {
  return (
    <>
      {spans.map((span, i) => (
        <Text key={i} {...look(span.tone)}>
          {span.text}
        </Text>
      ))}
    </>
  );
}

function isBlank(row: Row): boolean {
  return row.spans.every((span) => span.text === "");
}

/** Rows that follow one another and wrap like ordinary text are drawn as one piece of it. */
function grouped(rows: Row[]): Array<Row | Row[]> {
  const out: Array<Row | Row[]> = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (row.lead !== undefined || row.fixed) out.push(row);
    else if (Array.isArray(last)) last.push(row);
    else out.push([row]);
  }
  return out;
}

function Prose({ text, columns, live }: { text: string; columns: number; live: boolean }): React.ReactElement {
  return (
    <>
      {grouped(prose(text, columns, { wrap: !live })).map((part, index) =>
        Array.isArray(part) ? (
          <Text key={index}>
            {part.map((row, i) => (
              <React.Fragment key={i}>
                {i > 0 ? "\n" : null}
                {/* An empty line keeps its row: with nothing in it, it would take none at the edge of a piece. */}
                {isBlank(row) ? " " : <Spans spans={row.spans} />}
              </React.Fragment>
            ))}
          </Text>
        ) : part.fixed ? (
          <Text key={index} wrap="truncate-end">
            <Spans spans={part.spans} />
          </Text>
        ) : (
          // The mark of a list item stays where it is, and the item wraps beside it.
          <Box key={index}>
            <Box flexShrink={0}>
              <Text>{part.lead}</Text>
            </Box>
            <Text>
              <Spans spans={part.spans} />
            </Text>
          </Box>
        ),
      )}
    </>
  );
}

/**
 * An answer as it is drawn: code with a little colour, tables lined up, lists
 * with their marks, links with their addresses. `live` is for an answer that
 * is still arriving, which must never be drawn taller than it was measured.
 */
export function Markdown({ text, live = false }: { text: string; live?: boolean }): React.ReactElement {
  const { columns } = useWindowSize();
  return (
    <Box flexDirection="column">
      {segment(text).map((part, index) =>
        part.kind === "code" ? (
          <Box key={index} flexDirection="column" marginY={part.open ? 0 : 1} paddingLeft={1}>
            {part.lang ? <Text dimColor>{part.lang}</Text> : null}
            <Text>
              {highlight(part.text, part.lang).map((line, i) => (
                <React.Fragment key={i}>
                  {i > 0 ? "\n" : null}
                  <Spans spans={line} />
                </React.Fragment>
              ))}
            </Text>
          </Box>
        ) : (
          // The empty lines at its ends are the gap around a block of code, which the block leaves by itself.
          <Prose key={index} text={part.text.replace(/^\n+|\n+$/g, "")} columns={Math.max(20, columns - 1)} live={live} />
        ),
      )}
    </Box>
  );
}

function Picker({ view, onKey }: { view: PickerView; onKey: (key: PickerKeys) => void }): React.ReactElement {
  useInput((_input, key) => {
    // Ctrl-C belongs to the app, which closes the list with it.
    if (key.ctrl) return;
    onKey(key);
  });
  return (
    <Box flexDirection="column" marginTop={view.gap ? 1 : 0}>
      <Text bold wrap="truncate">{view.title}</Text>
      {view.above > 0 ? <Text dimColor wrap="truncate">{`  … ${view.above} more above`}</Text> : null}
      {view.rows.map((row, i) => (
        <Text key={i} wrap="truncate">
          <Text color={tint("red")}>{row.chosen ? "❯ " : "  "}</Text>
          <Text bold={row.chosen}>{row.label}</Text>
          <Text dimColor>{row.detail}</Text>
        </Text>
      ))}
      {view.below > 0 ? <Text dimColor wrap="truncate">{`  … ${view.below} more below`}</Text> : null}
      {view.note ? <Text color={tint("yellow")} wrap="truncate">{`  ${view.note}`}</Text> : null}
      <Text dimColor wrap="truncate">{`  ${view.hint}`}</Text>
    </Box>
  );
}

function Approval({
  request,
  onAnswer,
  quietMs,
  saves,
}: {
  request: ApprovalRequest;
  onAnswer: (answer: Answer) => void;
  quietMs: number;
  saves: boolean;
}): React.ReactElement {
  // A key answers only once the prompt has been on screen, untouched, for a
  // moment. Without that, a key that bounces approves the next question
  // before it has been read, and so does the next letter of a message that was
  // being typed when the prompt appeared. Each key that comes too early starts
  // the wait again.
  const asked = useRef<ApprovalRequest | null>(null);
  const quietUntil = useRef(0);
  const [live, setLive] = useState(quietMs <= 0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const wait = (): void => {
    quietUntil.current = Date.now() + quietMs;
    if (timer.current) clearTimeout(timer.current);
    if (quietMs <= 0) return;
    setLive(false);
    timer.current = setTimeout(() => setLive(true), quietMs);
  };
  // A second question straight after the first is a new prompt, even where
  // React keeps the same component for it.
  if (asked.current !== request) {
    asked.current = request;
    quietUntil.current = Date.now() + quietMs;
  }
  useEffect(() => {
    wait();
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [request]);

  useInput((input, key) => {
    if (key.ctrl && input === "c") return; // Ctrl-C belongs to the app, not to this prompt
    if (Date.now() < quietUntil.current) {
      wait();
      return;
    }
    const answer = answerKey(input, key);
    if (answer) onAnswer(answer);
  });

  const { added, removed } = request.preview.stats;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={tint("yellow")} paddingX={1}>
      <Text wrap="truncate">
        <Text color={tint("yellow")} bold>
          unmask
        </Text>{" "}
        <Text bold>{request.tool}</Text> <Text dimColor>{clip(request.target, 60)}</Text>
        {added || removed ? <Text dimColor>{`  +${added} -${removed}`}</Text> : null}
      </Text>
      <Text dimColor wrap="truncate">{live ? `[y]es · [n]o · [a]lways this session${saves ? " · [A]lways from now on, in this project" : ""}` : "one moment…"}</Text>
    </Box>
  );
}

function Change({ preview }: { preview: Preview }): React.ReactElement {
  return (
    <Box flexDirection="column" marginTop={1} paddingLeft={2}>
      <Text bold>{preview.title}</Text>
      {preview.diff.length === 0 && !preview.title.endsWith(preview.body) ? <Text dimColor>{preview.body}</Text> : null}
      {preview.diff.map((line, i) => (
        <Text
          key={i}
          color={tint(line.kind === "add" ? "green" : line.kind === "del" ? "red" : undefined)}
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

function Status(props: AppProps & { gap: boolean }): React.ReactElement {
  const { state, tier, model } = props;
  const parts = [model, `turn ${state.turns}`];

  // The point of the product, on screen at all times: which mask, how full the
  // ledger is, how much is actually being sent.
  if (props.contextLimit && props.wireTokens !== undefined) {
    parts.push(`ledger ${Math.round((props.wireTokens / props.contextLimit) * 100)}%`);
  }
  if (props.wireTokens !== undefined) parts.push(`${thousands(props.wireTokens)} tok`);
  if (state.costUsd !== null) parts.push(dollars(state.costUsd));
  if (props.ridotto) parts.push(`ridotto ${props.ridotto}`);

  // One row, whatever the width: the left side gives way, the version does not.
  return (
    <Box marginTop={props.gap ? 1 : 0} justifyContent="space-between">
      <Text wrap="truncate">
        <Text color={tint(tier === "sealed" ? "green" : "yellow")}>{tierBadge(tier)}</Text>
        {props.plan ? <Text color={tint("cyan")}>{" plan"}</Text> : null}
        <Text dimColor>{` ${parts.join(" · ")}`}</Text>
      </Text>
      {props.version ? (
        <Box flexShrink={0}>
          <Text dimColor>{` v${props.version}`}</Text>
        </Box>
      ) : null}
    </Box>
  );
}

function thousands(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
}
