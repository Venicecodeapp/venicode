/// <reference lib="dom" />
import { updateBlocks } from "./markdown.js";
import { foldGaps, linesBelow } from "./approval.js";
import { missingSetup, sendsMessage } from "./setup.js";
import { addToggle, markResult, recordedTool, toolDetail, toolRow } from "./toolrow.js";
import { mentionAt, step, takeMention, type Mention } from "./mention.js";
import { copyMark, findSessions, sessionName } from "./sessionlist.js";
import type { AgentEvent, DiffLine, RidottoMeta } from "@venicode/core";
import type { ShownMessage } from "../main/sessions.js";
import type { ShownChange } from "../main/toolrows.js";
import type { RecentFolder } from "../main/recent.js";

/**
 * What the main process sends of a running task. A tool's arguments and
 * output do not come as they are: the main process cuts and cleans them.
 */
type WindowEvent =
  | Exclude<AgentEvent, { type: "tool-start" | "tool-end" | "usage" }>
  | (Extract<AgentEvent, { type: "usage" }> & { usedText: string })
  | { type: "tool-start"; name: string; target: string; label?: string; change?: ShownChange }
  | { type: "tool-end"; name: string; target: string; ok: boolean; output: string; cut: number };

interface ApprovalPayload {
  id: string;
  tool: string;
  target: string;
  title: string;
  diff: DiffLine[];
  body: string;
  stats: { added: number; removed: number };
}

interface ConfigPayload {
  cwd: string;
  model: string | null;
  tier: string;
  effort: string | null;
  maxCostUsd: number | null;
  /** Tokens at which a long session is folded, or "window" for the model's window alone. */
  compactAt: number | "window";
  hasApiKey: boolean;
  /** Where the key in use comes from; null when there is none. */
  keySource: "environment" | "stored" | "project" | null;
  /** The app itself holds a key, rather than the environment or .env.local. */
  hasStoredKey: boolean;
  /** The project folder is the home folder, or one that holds it. */
  cwdHoldsHome: boolean;
}

/** `stopped`: Stop was pressed while the task was still starting. */
interface StartResult { ok: boolean; error?: string; stopped?: boolean; sessionId?: string; tier?: string; model?: string; said?: string }
/** Where a task stands, for a window that was not there when it started. */
interface SessionState {
  running: boolean; starting: boolean; sessionId: string | null; tier: string | null; model: string | null;
  demo: boolean; plan: boolean; approval: ApprovalPayload | null; messages: ShownMessage[];
  /** The part of an answer that had arrived when this was asked. */
  arriving: string;
}
interface ModelRow { id: string; supportsFunctionCalling: boolean; meetsTier: boolean; traits: string[]; efforts: string[] }

declare global {
  interface Window {
    venicode: {
      platform: string;
      copyText(text: string): Promise<void>;
      getConfig(): Promise<ConfigPayload>;
      setConfig(patch: Partial<ConfigPayload>): Promise<{ ok: boolean; error?: string }>;
      recentFolders(): Promise<RecentFolder[]>;
      openRecentFolder(path: string): Promise<{ ok: boolean; error?: string; cwd?: string }>;
      forgetRecentFolder(path: string): Promise<RecentFolder[]>;
      matchFiles(typed: string): Promise<{ files: string[]; capped: boolean }>;
      renameSession(id: string, title: string): Promise<{ ok: boolean; error?: string; title?: string | null }>;
      forkSession(id: string, nth: number, text: string): Promise<{ ok: boolean; error?: string; cancelled?: boolean; id?: string; files?: string }>;
      setApiKey(key: string): Promise<{ ok: boolean; error?: string; checked?: boolean; text?: string }>;
      forgetApiKey(): Promise<void>;
      pickFolder(): Promise<string | null>;
      listModels(): Promise<{ ok: boolean; models?: ModelRow[]; error?: string }>;
      listSessions(cwd: string): Promise<RidottoMeta[]>;
      loadSession(cwd: string, id: string): Promise<{ ok: boolean; error?: string; meta?: RidottoMeta; messages?: ShownMessage[]; undoable?: number; usedText?: string }>;
      deleteSession(id: string): Promise<{ ok: boolean; error?: string; deleted?: boolean }>;
      undo(id: string): Promise<{ ok: boolean; error?: string; text?: string; undoable?: number }>;
      exportSession(id: string): Promise<{ ok: boolean; error?: string; saved?: boolean; path?: string }>;
      listCommands(): Promise<{ name: string; about: string }[]>;
      start(options: {
        task: string; demo?: boolean; resumeId?: string | null; tier?: string; model?: string;
        plan?: boolean; images?: { name: string; bytes: Uint8Array }[];
      }): Promise<StartResult>;
      sessionState(settled: boolean): Promise<SessionState>;
      abort(): Promise<unknown>;
      respondApproval(id: string, decision: string): Promise<unknown>;
      onEvent(fn: (event: WindowEvent) => void): () => void;
      onApproval(fn: (req: ApprovalPayload) => void): () => void;
      onFinished(fn: (result: { reason: string; turns: number; sessionId: string; undoable: number }) => void): () => void;
      onError(fn: (err: { message: string; undoable: number }) => void): () => void;
      onMcpError(fn: (failure: { server: string; message: string }) => void): () => void;
      onNotice(fn: (notice: { text: string }) => void): () => void;
    };
  }
}

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const transcript = $("transcript");
const empty = $("empty");
const input = $<HTMLTextAreaElement>("input");
const sendBtn = $<HTMLButtonElement>("send-btn");
const stopBtn = $<HTMLButtonElement>("stop-btn");
const composerHint = $("composer-hint");
const badge = $("badge");
const modelLabel = $("model");
const turnsLabel = $("turns");
const approval = $<HTMLDialogElement>("approval");
const settings = $<HTMLDialogElement>("settings");

let config: ConfigPayload = {
  cwd: "", model: null, tier: "private", effort: null, maxCostUsd: null, compactAt: 200_000,
  hasApiKey: false, keySource: null, hasStoredKey: false, cwdHoldsHome: false,
};
let running = false;
/** The tier and model of the task that is running. Settings may say something else by now. */
let run: { tier: string; model: string | null } | null = null;
let activeSessionId: string | null = null;
/** The demo runs in a throwaway folder; its ridotto must not be resumed by a real task. */
let demoRunning = false;
let demoSeen = false;
/** Plan mode: the next message is answered with a plan and changes nothing. */
let plan = false;
/** Whether the task that is running was sent in plan mode. */
let planned = false;
interface Picture { name: string; bytes: Uint8Array; url: string }
/** Waiting for the next message. */
let pictures: Picture[] = [];
/** The element the model's text is currently streaming into. */
let streamTarget: HTMLElement | null = null;
/** The raw markdown behind each assistant message, drawn again as it grows. */
const rawText = new WeakMap<HTMLElement, string>();
const renderQueued = new Set<HTMLElement>();

const TIER_BADGE: Record<string, string> = {
  open: "○ open", private: "◐ private", tee: "◑ tee", sealed: "● sealed",
};

async function boot(): Promise<void> {
  document.documentElement.dataset.platform = window.venicode.platform;
  // Wired before anything is asked of the main process. Whatever goes wrong
  // after this, the buttons work and the reason can be read.
  wire();
  try {
    config = await window.venicode.getConfig();
    renderConfig();
    renderEffort();
    await resume();
    await refreshSessions();
  } catch (err) {
    line("msg error", `venicode could not finish starting. ${(err as Error).message}`);
  }
}

/**
 * A window that was loaded again, or opened again, while a task runs picks
 * the task up where it is: Stop, the tier and model it runs with, what was
 * said so far, and the question it may be waiting on.
 */
async function resume(): Promise<void> {
  let state = await window.venicode.sessionState(false);
  if (!state.running) return;
  setRunning(true);
  // Still starting: the answer went to the page that asked, which is gone.
  if (state.starting) state = await window.venicode.sessionState(true);
  if (!state.running) {
    endRun();
    return;
  }
  demoRunning = state.demo;
  planned = state.plan;
  activeSessionId = state.demo ? null : state.sessionId;
  run = state.demo || !state.tier ? null : { tier: state.tier, model: state.model };
  renderStatus();
  clearTranscript();
  showMessages(state.messages);
  line("msg system", "The window was loaded again. The task is still running.");
  // The answer goes on where it was: what comes next is added to this.
  if (state.arriving) streamTarget = assistantLine(state.arriving);
  decorate();
  toEnd();
  if (state.approval) showApproval(state.approval);
}

/** The bar at the top: what the running task uses, or what the next one will. */
function renderStatus(): void {
  if (demoRunning) {
    // The scripted model never reaches Venice; the badge must not claim a tier.
    badge.textContent = "◌ demo";
    badge.dataset.tier = "demo";
    modelLabel.textContent = "scripted";
  } else {
    const tier = run?.tier ?? config.tier;
    badge.textContent = TIER_BADGE[tier] ?? tier;
    badge.dataset.tier = tier;
    modelLabel.textContent = (run ? run.model : config.model) ?? "auto";
  }
  // Settings can be changed while a task runs; they then describe the next one.
  const note = $("run-note");
  note.hidden = run === null;
  note.textContent = run
    ? `The task that is running uses "${run.tier}"${run.model ? ` and ${run.model}` : ""}. What you change here applies from the next message.`
    : "";
}

function renderConfig(): void {
  $("folder-path").textContent = config.cwd || "Choose a folder…";
  $("folder-caution").hidden = !config.cwdHoldsHome;
  renderStatus();
  $<HTMLSelectElement>("tier").value = config.tier;

  // A saved model must show as selected before the catalogue is refreshed,
  // or the select claims "auto" while the app sends something else.
  const select = $<HTMLSelectElement>("model-select");
  if (config.model && ![...select.options].some((o) => o.value === config.model)) {
    const option = document.createElement("option");
    option.value = config.model;
    option.textContent = config.model;
    select.append(option);
  }
  select.value = config.model ?? "";
  $<HTMLInputElement>("max-cost").value = config.maxCostUsd === null ? "" : String(config.maxCostUsd);
  $("forget-key").hidden = !config.hasStoredKey;
  $("key-state").className = "note";
  $("key-state").textContent = "A key pasted here is checked with Venice, then stored encrypted by your system.";
  // Its own line: the one above it is also where a key that was just pasted is answered.
  $("key-source").textContent = KEY_IN_USE[config.keySource ?? "none"]!(config.hasStoredKey);
  const window_ = config.compactAt === "window";
  $<HTMLInputElement>("fold-window").checked = window_;
  $<HTMLInputElement>("fold-at").disabled = window_;
  $<HTMLInputElement>("fold-at").value = window_ ? "" : String(config.compactAt);
  renderSetup();
}

/** Which key a task is sent with, said in Settings. The order is the main process's. */
const KEY_IN_USE: Record<string, (stored: boolean) => string> = {
  none: () => "No key yet. Paste one here, or set VENICE_API_KEY.",
  stored: () => "In use: the key stored here, encrypted by your system. It is used before a key in the project's .env.local.",
  environment: (stored) =>
    `In use: VENICE_API_KEY from the environment the app was started in.${stored ? " The key stored here is used when that is not set." : ""}`,
  project: () => "In use: VENICE_API_KEY from this project's .env.local. A key stored here is used in place of it.",
};

/** Until there is a key and a folder, the empty window says how to get them. */
function renderSetup(): void {
  // Looked up inside `empty`: while there is a transcript it is not in the page.
  const part = (id: string): HTMLElement => empty.querySelector<HTMLElement>(`#${id}`)!;
  const ready = config.hasApiKey && config.cwd !== "";
  part("setup").hidden = ready;
  part("ready").hidden = !ready;
  part("setup-missing").textContent = "";
  empty.classList.toggle("setting-up", !ready);
  part("step-demo").classList.toggle("done", demoSeen);
  part("step-key").classList.toggle("done", config.hasApiKey);
  part("step-folder").classList.toggle("done", config.cwd !== "");
}

/** Check a key with Venice and store it. Says what came of it in `result`. */
async function saveKey(field: HTMLInputElement, result: HTMLElement): Promise<void> {
  const key = field.value.trim();
  if (!key) return;
  result.classList.remove("good", "bad");
  result.textContent = "Checking with Venice…";
  const saved = await window.venicode.setApiKey(key);
  if (saved.ok) {
    field.value = "";
    config = await window.venicode.getConfig();
    renderConfig();
    void refreshModels();
  }
  if (!saved.ok || saved.checked) result.classList.add(saved.ok ? "good" : "bad");
  result.textContent = saved.text ?? saved.error ?? "The key could not be stored.";
}

async function pickFolder(): Promise<void> {
  if (running) return;
  const picked = await window.venicode.pickFolder();
  if (!picked) return;
  await folderChanged();
}

/** The project folder is another one now: an empty window, and the settings as they are for it. */
async function folderChanged(): Promise<void> {
  // A project can bring its own key in .env.local, used when no other is set.
  config = await window.venicode.getConfig();
  $<HTMLInputElement>("session-search").value = "";
  newSession();
  renderConfig();
  if (config.hasApiKey) input.focus();
}

const recentBtn = $<HTMLButtonElement>("recent-btn");
const recentMenu = $("recent-menu");

function closeRecent(): void {
  recentMenu.hidden = true;
  recentBtn.setAttribute("aria-expanded", "false");
}

/** The menu of folders used last. Asked for each time it opens: a folder may be gone by now. */
async function openRecent(): Promise<void> {
  drawRecent(await window.venicode.recentFolders());
  recentMenu.hidden = false;
  recentBtn.setAttribute("aria-expanded", "true");
  (recentMenu.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? recentBtn).focus();
}

function drawRecent(folders: RecentFolder[]): void {
  if (folders.length === 0) {
    const none = document.createElement("p");
    none.className = "hint";
    none.textContent = "No folders yet. The ones you choose are listed here.";
    recentMenu.replaceChildren(none);
    return;
  }
  recentMenu.replaceChildren(...folders.map((folder) => {
    const item = document.createElement("div");
    item.className = "recent-item";
    const open = document.createElement("button");
    open.type = "button";
    open.className = "recent-open";
    open.title = folder.path;
    // The folder's own name first: it is what tells one project from another.
    // The path it stands in goes under it, cut from the left when it is long.
    const cut = Math.max(folder.path.lastIndexOf("/"), folder.path.lastIndexOf("\\"));
    const name = document.createElement("span");
    name.className = "recent-name";
    name.textContent = folder.path.slice(cut + 1) || folder.path;
    const path = document.createElement("span");
    path.className = "recent-path";
    const whole = document.createElement("span");
    whole.textContent = folder.path;
    path.append(whole);
    open.append(name, path);
    if (folder.gone) {
      // Shown, so it can be taken off the list, but there is nothing to open.
      open.disabled = true;
      item.classList.add("gone");
      const gone = document.createElement("span");
      gone.className = "recent-gone";
      gone.textContent = "not there any more";
      open.append(gone);
    } else if (folder.path === config.cwd) {
      open.setAttribute("aria-current", "true");
    }
    open.onclick = async () => {
      if (running) return;
      closeRecent();
      if (folder.path === config.cwd) return;
      const opened = await window.venicode.openRecentFolder(folder.path);
      if (!opened.ok) {
        line("msg error", opened.error ?? "That folder could not be opened.");
        return;
      }
      await folderChanged();
    };
    const forget = document.createElement("button");
    forget.type = "button";
    forget.className = "recent-forget";
    forget.textContent = "×";
    forget.title = "Take it off this list. The folder itself is not touched.";
    forget.setAttribute("aria-label", `Remove from the list: ${folder.path}`);
    forget.onclick = async () => {
      drawRecent(await window.venicode.forgetRecentFolder(folder.path));
      (recentMenu.querySelector<HTMLButtonElement>("button:not(:disabled)") ?? recentBtn).focus();
    };
    item.append(open, forget);
    return item;
  }));
}

/** An empty window, ready for a new session. */
function newSession(): void {
  activeSessionId = null;
  setUndoable(0);
  turn = 0;
  costUsd = null;
  used = "";
  renderTurns();
  clearTranscript();
  transcript.append(empty);
  void refreshSessions();
}

function runDemo(): void {
  if (running) return;
  newSession();
  line("msg system", "Demo: a throwaway project and a recorded model. Everything else is real.");
  void send("", { demo: true });
}

function clearTranscript(): void {
  transcript.replaceChildren();
  streamTarget = null;
}

/** Within a few lines of the end: the reader is following along, not reading back. */
function atEnd(): boolean {
  return transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
}

function toEnd(): void {
  transcript.scrollTop = transcript.scrollHeight;
}

/**
 * Change the transcript, and follow it down only if the view was at the end.
 * Someone who scrolled up to read is not pulled away by the next tool row.
 */
function following(change: () => void): void {
  const follow = atEnd();
  change();
  if (follow) toEnd();
}

function line(cls: string, text: string): HTMLElement {
  const el = document.createElement("div");
  el.className = cls;
  el.textContent = text;
  following(() => transcript.append(el));
  return el;
}

/** What each of the user's messages said, to put it back in the box or to send it again. */
const said = new WeakMap<HTMLElement, { text: string; urls: string[] }>();

function userLine(text: string, urls: string[] = []): HTMLElement {
  const el = line("msg user", text);
  said.set(el, { text, urls });
  if (urls.length > 0) {
    const row = document.createElement("div");
    row.className = "pictures";
    for (const url of urls) {
      const img = document.createElement("img");
      img.src = url;
      img.alt = "";
      row.append(img);
    }
    el.append(row);
  }
  // What the user just said is always brought into view.
  toEnd();
  return el;
}

/** A session's messages, as they were said. */
function showMessages(messages: ShownMessage[]): void {
  for (const message of messages) {
    if (message.role === "tool") transcript.append(...recordedTool(document, message, following));
    else if (message.role === "assistant") assistantLine(message.content);
    else userLine(message.content, (message.images ?? []).map((image) => `data:${image.mediaType};base64,${image.data}`));
  }
}

/** A small button under a message. `idle`: it cannot be used while a task runs. */
function actionButton(label: string, title: string, idle: boolean, act: (button: HTMLButtonElement) => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = idle ? "msg-action needs-idle" : "msg-action";
  button.textContent = label;
  button.title = title;
  button.disabled = idle && running;
  button.onclick = () => act(button);
  return button;
}

/**
 * The buttons under the messages, made anew for the transcript as it is now:
 * Copy under each answer, "Edit and send again" under each of the user's
 * messages the record holds, "Try again" under the last answer. The user's
 * messages are counted here the way the main process counts them in the
 * record, which is how it finds the one that is meant.
 */
function decorate(): void {
  following(() => {
    for (const old of transcript.querySelectorAll(".msg-actions")) old.remove();
    const bar = (after: HTMLElement, buttons: HTMLButtonElement[], latest: boolean): void => {
      const row = document.createElement("div");
      row.className = latest ? "msg-actions latest" : "msg-actions";
      row.append(...buttons);
      after.after(row);
    };
    // A message that was not sent, or a command as it was typed, is not in the record.
    const asked = [...transcript.querySelectorAll<HTMLElement>(".msg.user:not(.unsent):not(.typed)")];
    const answers = [...transcript.querySelectorAll<HTMLElement>(".msg.assistant")];
    // The demo's session is thrown away with its folder: there is nothing to copy.
    const canGoBack = activeSessionId !== null && !demoRunning;
    const lastAsked = asked.at(-1);
    const lastAnswer = answers.at(-1);
    if (canGoBack) {
      asked.forEach((el, nth) => bar(el, [
        actionButton("Edit and send again", GO_BACK_TITLE, true, () => void goBack(el, nth, false)),
      ], el === lastAsked));
    }
    for (const el of answers) {
      const buttons = [actionButton("Copy", "Copy this answer as it was written, in Markdown.", false, (button) => {
        void window.venicode.copyText(rawText.get(el) ?? el.textContent ?? "");
        button.textContent = "Copied";
        setTimeout(() => (button.textContent = "Copy"), 1200);
      })];
      const answersLast = lastAsked !== undefined && (lastAsked.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      if (canGoBack && el === lastAnswer && answersLast) {
        buttons.push(actionButton("Try again", `Send your last message once more. ${GO_BACK_TITLE}`, true, () => void goBack(lastAsked, asked.length - 1, true)));
      }
      bar(el, buttons, el === lastAnswer);
    }
  });
}

const GO_BACK_TITLE = "Starts a copy of this session that ends just before the message. If files were changed since, you are asked whether to put them back. The session as it is now stays in the list.";

/** A picture that was shown in the transcript, as one that waits to be sent. */
function pictureAgain(url: string, n: number): Picture | null {
  const found = /^data:(image\/(png|jpeg|webp));base64,(.*)$/s.exec(url);
  if (!found) return null;
  try {
    const bytes = Uint8Array.from(atob(found[3]!), (ch) => ch.charCodeAt(0));
    return { name: `picture-${n + 1}.${found[2] === "jpeg" ? "jpg" : found[2]}`, bytes, url };
  } catch {
    return null;
  }
}

/**
 * Go back to one of the user's messages: a copy of the session that ends just
 * before it, with the message back in the box, or sent again as it was. The
 * record is never rewritten, so the session as it was is still in the list.
 * Where files were changed since, the main process asks whether they go back.
 */
async function goBack(el: HTMLElement, nth: number, sendAgain: boolean): Promise<void> {
  const message = said.get(el);
  if (running || !activeSessionId || !message) return;
  const copied = await window.venicode.forkSession(activeSessionId, nth, message.text);
  if (copied.cancelled) return;
  if (!copied.ok || !copied.id) {
    line("msg error", copied.error ?? "The session could not be copied.");
    return;
  }
  if (!(await showSession(copied.id))) return;
  line(
    "msg system",
    "This is a copy of the session that ends just before that message. The earlier session is still in the list." +
      (copied.files ? `\n${copied.files}` : ""),
  );
  pictures = message.urls.map(pictureAgain).filter((picture) => picture !== null);
  renderPictures();
  if (sendAgain) {
    void send(message.text);
    return;
  }
  input.value = message.text;
  fitInput();
  input.focus();
  toEnd();
}

function setPlan(on: boolean): void {
  plan = on;
  $("plan-btn").setAttribute("aria-pressed", String(on));
}

function setUndoable(count: number): void {
  $("undo-btn").hidden = count === 0 || activeSessionId === null;
  // Called wherever the session on screen changes, so the other button that needs one follows it.
  $("export-btn").hidden = activeSessionId === null || demoRunning;
}

async function attach(files: Iterable<File>): Promise<void> {
  for (const file of files) {
    if (!/^image\/(?:png|jpeg|webp)$/.test(file.type)) {
      line("msg error", `${file.name} is not a PNG, JPEG or WebP picture.`);
      continue;
    }
    const url = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(file);
    });
    pictures.push({ name: file.name, bytes: new Uint8Array(await file.arrayBuffer()), url });
  }
  renderPictures();
}

function renderPictures(): void {
  const row = $("attachments");
  row.hidden = pictures.length === 0;
  row.replaceChildren(...pictures.map((picture) => {
    const item = document.createElement("div");
    item.className = "attachment";
    const img = document.createElement("img");
    img.src = picture.url;
    img.alt = picture.name;
    img.title = picture.name;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Remove ${picture.name}`);
    remove.onclick = () => {
      pictures = pictures.filter((p) => p !== picture);
      renderPictures();
    };
    item.append(img, remove);
    return item;
  }));
}

const markdownOptions = {
  copy: (text: string) => void window.venicode.copyText(text),
  // window.open is caught in the main process and handed to the user's browser.
  open: (href: string) => void window.open(href, "_blank"),
};

/** An assistant message, drawn from markdown. */
function assistantLine(text: string): HTMLElement {
  const el = line("msg assistant md", "");
  rawText.set(el, text);
  following(() => updateBlocks(el, text, document, markdownOptions));
  return el;
}

/**
 * Tokens arrive far faster than the screen refreshes; re-parse at most once
 * a frame, whatever has arrived by then. Only what changed is drawn again, so
 * text that is already there can be selected and its buttons pressed.
 */
function appendStreamed(el: HTMLElement, fragment: string): void {
  rawText.set(el, (rawText.get(el) ?? "") + fragment);
  if (renderQueued.has(el)) return;
  renderQueued.add(el);
  requestAnimationFrame(() => {
    renderQueued.delete(el);
    following(() => updateBlocks(el, rawText.get(el) ?? "", document, markdownOptions));
  });
}

function toolLine(name: string, target: string): HTMLElement {
  const row = toolRow(document, name, target);
  following(() => transcript.append(row));
  return row;
}

/** What goes with a tool's row sits under it, after what its helper looked at. */
function under(row: Element): Element {
  return row.nextElementSibling?.classList.contains("looked") ? row.nextElementSibling : row;
}

function hint(text: string): void {
  composerHint.textContent = text;
  // The line is cut where it runs long; pointing at it shows all of it.
  composerHint.title = text;
}

let turn = 0;
/** What the open session has cost so far, when Venice's prices are known. */
let costUsd: number | null = null;
/** The tokens it has used, in words, for whoever points at the cost. */
let used = "";

function renderTurns(): void {
  const cost = costUsd === null ? "" : `$${costUsd.toFixed(costUsd < 1 ? 4 : 2)}`;
  turnsLabel.textContent = [turn > 0 ? `turn ${turn}` : "", cost].filter(Boolean).join(" · ") || "idle";
  turnsLabel.title = used;
}

/** The calls that have started and not ended: each one's row, and the change it asked for. */
const pendingTools = new Map<string, { row: HTMLElement; change?: ShownChange }>();

const NUDGE = {
  "cut-off": "the answer was cut off at the length limit; carrying on",
  dropped: "the connection dropped in the middle of the answer; carrying on from there",
  empty: "the answer was empty; asking again",
  unchecked: "code changed but nothing was run; asking for a check",
};

function onAgentEvent(event: WindowEvent): void {
  if (empty.isConnected) empty.remove();

  switch (event.type) {
    case "turn":
      turn = event.n;
      renderTurns();
      streamTarget = null;
      hint("working…");
      break;
    case "thinking":
      hint("thinking…");
      break;
    case "retry": {
      // The answer starts over, so the half that arrived is taken back.
      streamTarget?.remove();
      streamTarget = null;
      const seconds = Math.max(1, Math.round(event.delayMs / 1000));
      line("msg note", `⎯ ${event.reason}; trying again in ${seconds} s (${event.attempt} of ${event.of})`);
      break;
    }
    case "notice":
      line("msg note", `⎯ ${event.text}`);
      break;
    case "nudge":
      streamTarget = null;
      line("msg note", `⎯ ${NUDGE[event.why]}`);
      break;
    case "usage":
      costUsd = event.costUsd;
      used = event.usedText;
      renderTurns();
      break;
    case "text":
      if (!streamTarget) streamTarget = assistantLine("");
      appendStreamed(streamTarget, event.text);
      break;
    case "tool-start": {
      streamTarget = null;
      pendingTools.set(`${event.name}:${event.target}`, {
        row: toolLine(event.name, event.label ?? event.target),
        ...(event.change ? { change: event.change } : {}),
      });
      break;
    }
    case "helper": {
      const row = pendingTools.get(`explore:${event.question}`)?.row;
      if (!row) break;
      following(() => {
        let looked = row.nextElementSibling;
        if (!looked?.classList.contains("looked")) {
          looked = document.createElement("div");
          looked.className = "looked";
          row.after(looked);
        }
        const look = `${event.name} ${event.target || "."}`;
        const all = looked.textContent ? looked.textContent.split(" · ") : [];
        if (!all.includes(look)) looked.textContent = [...all, look].join(" · ");
      });
      break;
    }
    case "tool-end": {
      const key = `${event.name}:${event.target}`;
      const pending = pendingTools.get(key);
      pendingTools.delete(key);
      const row = pending?.row;
      if (row) markResult(row, event.ok);
      following(() => {
        // Under the call they belong to, not at the end where another call's row may be.
        let last: Element | null = row ? under(row) : null;
        const put = (el: HTMLElement): void => {
          if (last) last.after(el);
          else transcript.append(el);
          last = el;
        };
        if (!event.ok) {
          const err = document.createElement("div");
          err.className = "tool-error";
          err.textContent = event.output.split("\n")[0] ?? "";
          put(err);
        }
        const detail = row ? toolDetail(document, pending?.change, event) : null;
        if (row && detail) {
          addToggle(document, row, detail, event.name, following);
          put(detail);
        }
      });
      break;
    }
    case "ledger": {
      streamTarget = null;
      const note = line("msg note", "");
      const what = [
        event.summarised > 0 ? `folded ${event.summarised} older messages` : null,
        event.elided > 0 ? `trimmed ${event.elided} oversized tool results` : null,
      ].filter(Boolean).join(" and ");
      note.textContent =
        `\u23af ledger \u2014 ${what} ` +
        `(${event.before.toLocaleString()} \u2192 ${event.after.toLocaleString()} tokens)`;
      break;
    }
    default:
      break;
  }
}

/** `hidden` goes with `open`: a closed dialog is as absent as the overlay it replaced. */
function openDialog(dialog: HTMLDialogElement): void {
  dialog.hidden = false;
  if (!dialog.open) dialog.showModal();
}

function closeDialog(dialog: HTMLDialogElement): void {
  if (dialog.open) dialog.close();
  dialog.hidden = true;
}

/** The question on screen, if there is one. */
let asked: ApprovalPayload | null = null;

function showApproval(req: ApprovalPayload): void {
  asked = req;
  $("approval-title").textContent = req.title;
  $("approval-stats").textContent =
    req.stats.added || req.stats.removed ? `+${req.stats.added} −${req.stats.removed}` : "";

  const body = $("approval-body");
  body.replaceChildren();
  if (req.diff.length === 0) {
    // A command, an address, a tool's arguments: all of it shows, and where a
    // stretch of nothing was folded away a mark says how much.
    for (const piece of foldGaps(req.body)) {
      if (piece.kind === "text") {
        body.append(piece.text);
        continue;
      }
      const mark = document.createElement("span");
      mark.className = "gap";
      mark.textContent = piece.text;
      body.append(mark);
    }
  } else {
    for (const diffLine of req.diff) {
      const span = document.createElement("span");
      span.className = diffLine.kind;
      const prefix = diffLine.kind === "add" ? "+" : diffLine.kind === "del" ? "-" : diffLine.kind === "ctx" ? " " : "";
      span.textContent = `${prefix}${diffLine.text}\n`;
      body.append(span);
    }
  }

  openDialog(approval);
  body.scrollTop = 0;
  renderMore();
  // Deny has the focus: a key pressed a moment too late must not allow anything.
  $("approve-no").focus();
}

/** Under the approval: how much of it is below what shows, so a cut is a visible cut. */
function renderMore(): void {
  const body = $("approval-body");
  const below = linesBelow(body, parseFloat(getComputedStyle(body).lineHeight));
  const more = $("approval-more");
  more.hidden = below === 0;
  more.textContent = below === 0 ? "" : `${below} more ${below === 1 ? "line" : "lines"} below. Scroll down to read all of it.`;
}

function answer(decision: "yes" | "no" | "always" | "forever"): void {
  const req = asked;
  if (!req) return;
  closeApproval();
  void window.venicode.respondApproval(req.id, decision);
}

/** A run that ended (finished, failed, interrupted) can no longer use an answer. */
function closeApproval(): void {
  asked = null;
  if (!approval.open) return;
  closeDialog(approval);
  // Back to where the next message is typed, unless Settings is open above the window.
  if (!settings.open) input.focus();
}

function setRunning(next: boolean): void {
  running = next;
  sendBtn.disabled = next;
  for (const button of transcript.querySelectorAll<HTMLButtonElement>(".msg-action.needs-idle")) button.disabled = next;
  stopBtn.hidden = !next;
  hint(next ? "working…" : "");
  renderStatus();
}

/** The folder's sessions as last listed; the search box picks from these. */
let sessions: RidottoMeta[] = [];

async function refreshSessions(): Promise<void> {
  let metas: RidottoMeta[] = [];
  try {
    if (config.cwd) metas = await window.venicode.listSessions(config.cwd);
  } catch {
    // A folder whose records cannot be read has no sessions to show; the app goes on.
  }
  sessions = metas;
  renderSessions();
}

function renderSessions(): void {
  const list = $("sessions");
  const search = $<HTMLInputElement>("session-search");
  search.hidden = sessions.length === 0 && search.value === "";
  const found = findSessions(sessions, search.value);
  if (found.length === 0 && sessions.length > 0) {
    const none = document.createElement("li");
    none.className = "hint";
    none.textContent = "No session has that in its name or its first request.";
    list.replaceChildren(none);
    return;
  }

  // Built first and put in at once: two refreshes at the same time must not list everything twice.
  list.replaceChildren(...found.map((meta) => {
    const name = sessionName(meta);
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "open";
    if (meta.id === activeSessionId) btn.classList.add("active");
    // The whole name on hover: the row shows one line of it.
    btn.title = meta.title && meta.task ? `${name}\nFirst request: ${meta.task}` : name;
    btn.append(document.createTextNode(name));
    const sub = document.createElement("span");
    sub.className = "meta";
    const when = new Date(meta.updatedAt).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
    // A session that came with the project is somebody else's words; say so before it is opened.
    sub.textContent = `${when} · ${meta.turns} ${meta.turns === 1 ? "turn" : "turns"}${meta.foreign ? " · not made on this computer" : ""}`;
    btn.append(sub);
    const copy = copyMark(meta, sessions);
    if (copy) {
      const mark = document.createElement("span");
      mark.className = "meta copy-mark";
      mark.textContent = copy;
      btn.append(mark);
    }
    btn.onclick = () => void openSession(meta);
    const rename = document.createElement("button");
    rename.type = "button";
    rename.className = "row-action rename";
    rename.textContent = "✎";
    rename.title = "Rename (F2)";
    rename.setAttribute("aria-label", `Rename session: ${name}`);
    rename.onclick = () => renameInPlace(li, meta);
    btn.onkeydown = (e) => {
      if (e.key !== "F2") return;
      e.preventDefault();
      renameInPlace(li, meta);
    };
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "row-action delete";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Delete session: ${name}`);
    remove.onclick = async () => {
      const result = await window.venicode.deleteSession(meta.id);
      if (!result.ok) line("msg error", result.error ?? "The session could not be deleted.");
      if (!result.deleted) return;
      if (meta.id === activeSessionId) newSession();
      else await refreshSessions();
    };
    li.append(btn, rename, remove);
    return li;
  }));
}

/**
 * The row becomes a box with the session's name in it. Enter keeps what was
 * typed, Esc or leaving the box keeps the old name, and an empty name goes
 * back to showing the first request.
 */
function renameInPlace(li: HTMLElement, meta: RidottoMeta): void {
  const field = document.createElement("input");
  field.type = "text";
  field.className = "rename-field";
  field.value = meta.title ?? "";
  field.placeholder = meta.task || meta.id;
  field.maxLength = 120;
  field.setAttribute("aria-label", `Name for session: ${sessionName(meta)}. Enter to save, Escape to leave it.`);
  let over = false;
  const finish = async (save: boolean): Promise<void> => {
    if (over) return;
    over = true;
    if (save && field.value.trim() !== (meta.title ?? "")) {
      const renamed = await window.venicode.renameSession(meta.id, field.value);
      if (!renamed.ok) line("msg error", renamed.error ?? "The session could not be renamed.");
    }
    await refreshSessions();
    // Back on the row that was renamed, so the keyboard goes on from there.
    const rows = [...$("sessions").querySelectorAll<HTMLButtonElement>("button.open")];
    rows[findSessions(sessions, $<HTMLInputElement>("session-search").value).findIndex((other) => other.id === meta.id)]?.focus();
  };
  field.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      void finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      void finish(false);
    }
  };
  field.onblur = () => void finish(false);
  li.replaceChildren(field);
  field.focus();
  field.select();
}

async function openSession(meta: RidottoMeta): Promise<void> {
  if (await showSession(meta.id)) line("msg system", `— resumed ridotto ${meta.id} —`);
  toEnd();
}

/** Put a session of this folder on screen, as its record has it. False when it could not be read. */
async function showSession(id: string): Promise<boolean> {
  // The transcript on screen belongs to the task that is running.
  if (running) return false;
  const loaded = await window.venicode.loadSession(config.cwd, id);
  if (!loaded.ok) {
    line("msg error", loaded.error ?? "This session could not be opened.");
    return false;
  }
  activeSessionId = id;
  setUndoable(loaded.undoable ?? 0);
  turn = 0;
  costUsd = loaded.meta?.costUsd ?? null;
  used = loaded.usedText ?? "";
  renderTurns();
  clearTranscript();
  showMessages(loaded.messages ?? []);
  decorate();
  toEnd();
  await refreshSessions();
  return true;
}

async function send(task: string, opts: { demo?: boolean } = {}): Promise<void> {
  if (running || (!task && !opts.demo)) return;
  if (empty.isConnected) empty.remove();
  const attached = opts.demo ? [] : pictures;
  const shown = task ? userLine(task, attached.map((picture) => picture.url)) : null;

  demoRunning = opts.demo === true;
  planned = plan && !demoRunning;
  // What was asked for. The answer says what it became: "auto" turns into a model.
  run = demoRunning ? null : { tier: config.tier, model: config.model };
  setRunning(true);

  let result: StartResult;
  try {
    result = await window.venicode.start({
      task,
      demo: demoRunning,
      resumeId: demoRunning ? null : activeSessionId,
      tier: config.tier,
      ...(config.model ? { model: config.model } : {}),
      plan: planned,
      images: attached.map(({ name, bytes }) => ({ name, bytes })),
    });
  } catch (err) {
    result = { ok: false, error: (err as Error).message };
  }

  if (!result.ok) {
    // Nothing was sent, so nothing that was written or attached is lost.
    if (task && !input.value) {
      input.value = task;
      fitInput();
    }
    // It is on screen but not in the record: no going back to it.
    shown?.classList.add("unsent");
    // Stop, pressed while the task was still starting, is not an error.
    if (result.stopped) line("msg system", "Interrupted.");
    else line("msg error", result.error ?? "Could not start.");
    endRun();
    return;
  }
  // The model hears the text of the command, so it is on screen too.
  // The record holds that text, and not the command as it was typed.
  if (result.said) {
    shown?.classList.add("typed");
    userLine(result.said, []);
  }
  pictures = pictures.filter((picture) => !attached.includes(picture));
  renderPictures();
  activeSessionId = result.sessionId ?? null;
  // "auto" says nothing about what the code is being sent to. A task that is
  // already over has taken its line from the bar again.
  if (running && !demoRunning) {
    run = { tier: result.tier ?? config.tier, model: result.model ?? null };
    renderStatus();
  }
}

/** A line with one button: the obvious next step. */
function offer(text: string, label: string, next: () => void): void {
  const row = line("msg next", text);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "primary";
  button.textContent = label;
  button.onclick = () => {
    if (running) return;
    row.remove();
    next();
  };
  following(() => row.append(button));
}

function endRun(): void {
  const demo = demoRunning;
  demoRunning = false;
  run = null;
  setRunning(false);
  closeApproval();
  decorate();
  if (demo) {
    demoSeen = true;
    activeSessionId = null;
    renderConfig();
    decorate();
    if (!config.hasApiKey || !config.cwd) offer("That was the demo. Next, set it up for your own project.", "Continue", newSession);
  }
}

/** The message box is as tall as its text; the style sheet stops it at two fifths of the window. */
function fitInput(): void {
  following(() => {
    input.style.height = "auto";
    // scrollHeight leaves out the border, which the box's height includes.
    input.style.height = `${input.scrollHeight + 2}px`;
  });
}

/**
 * A task typed before the app is set up. The steps are the way forward, so
 * they stay on screen and the reason is said with them.
 */
function sayNotReady(text: string): void {
  if (!empty.isConnected) {
    line("msg error", text);
    return;
  }
  empty.querySelector("#setup-missing")!.textContent = text;
  transcript.scrollTop = 0;
}

function wire(): void {
  window.venicode.onEvent(onAgentEvent);
  window.venicode.onApproval(showApproval);
  $("approve-yes").onclick = () => answer("yes");
  $("approve-no").onclick = () => answer("no");
  $("approve-always").onclick = () => answer("always");
  $("approve-forever").onclick = () => answer("forever");
  // Esc closes a dialog. Here that can only mean no.
  approval.addEventListener("cancel", (e) => {
    e.preventDefault();
    answer("no");
  });
  $("approval-body").onscroll = renderMore;
  window.addEventListener("resize", () => {
    if (approval.open) renderMore();
  });
  window.venicode.onNotice((notice) => {
    line("msg system", notice.text);
  });
  window.venicode.onMcpError((failure) => {
    line("msg error", `MCP server "${failure.server}" did not start and was skipped: ${failure.message}`);
  });
  window.venicode.onError((err) => {
    line("msg error", err.message);
    endRun();
    setUndoable(err.undoable);
  });
  window.venicode.onFinished((result) => {
    turn = result.turns;
    renderTurns();
    if (result.reason === "max-turns") line("msg system", "Stopped: turn limit reached.");
    if (result.reason === "dropped") line("msg system", "Stopped: the connection kept dropping in the middle of the answer. What arrived is kept; send \"continue\" to go on.");
    if (result.reason === "cut-off") line("msg system", "Stopped: the answer kept running into the model's length limit.");
    if (result.reason === "filtered") line("msg system", "Stopped: a content filter on the model's side ended the answer. Another model may not have it.");
    if (result.reason === "budget") line("msg system", "Stopped: this session has reached its spending limit. Raise it in Settings, or start a new session.");
    if (result.reason === "aborted") line("msg system", "Interrupted.");
    activeSessionId = result.sessionId;
    if (planned && result.reason === "stop") {
      offer("Nothing was changed. Say what to change in the plan, or", "Go ahead", () => {
        setPlan(false);
        void send("Go ahead with the plan.");
      });
    }
    endRun();
    setUndoable(result.undoable);
    void refreshSessions();
  });

  $<HTMLFormElement>("composer").onsubmit = (e) => {
    e.preventDefault();
    // Typed while the agent works: kept in the box, not sent and not thrown away.
    if (running) {
      hint("Still working. Your message stays in the box until this task ends.");
      return;
    }
    const task = input.value.trim();
    if (!task) return;
    const missing = missingSetup(config);
    if (missing) {
      sayNotReady(missing);
      return;
    }
    input.value = "";
    fitInput();
    void send(task);
  };

  $("plan-btn").onclick = () => setPlan(!plan);
  $("undo-btn").onclick = async () => {
    if (running || !activeSessionId) return;
    const result = await window.venicode.undo(activeSessionId);
    line(result.ok ? "msg note undone" : "msg error", result.text ?? result.error ?? "Could not undo.");
    if (result.ok) setUndoable(result.undoable ?? 0);
  };

  $("export-btn").onclick = async () => {
    if (!activeSessionId) return;
    const result = await window.venicode.exportSession(activeSessionId);
    if (!result.ok) line("msg error", result.error ?? "Could not save the conversation.");
    else if (result.saved) line("msg note", `Saved the conversation to ${result.path}. What tools returned is not in it.`);
  };

  const picker = $<HTMLInputElement>("attach-input");
  $("attach-btn").onclick = () => picker.click();
  picker.onchange = () => {
    void attach([...(picker.files ?? [])]);
    picker.value = "";
  };
  input.onpaste = (e) => {
    const files = [...(e.clipboardData?.files ?? [])];
    if (files.length === 0) return;
    e.preventDefault();
    void attach(files);
  };
  // Dropped anywhere in the window, a file must not open in place of the app.
  const composer = $("composer");
  document.ondragover = (e) => {
    e.preventDefault();
    composer.classList.add("dropping");
  };
  document.ondragleave = (e) => {
    if (!e.relatedTarget) composer.classList.remove("dropping");
  };
  document.ondrop = (e) => {
    e.preventDefault();
    composer.classList.remove("dropping");
    void attach([...(e.dataTransfer?.files ?? [])]);
  };

  input.placeholder = "Describe the change… (Enter to send, Shift+Enter for a new line, @ to name a file)";
  input.oninput = async () => {
    fitInput();
    void offerFiles();
    if (running) return;
    // One word that starts with a slash: show which commands it could become.
    const start = /^\/[\w-]*$/.exec(input.value)?.[0].toLowerCase();
    const fitting = start === undefined ? [] : (await window.venicode.listCommands()).filter(({ name }) => name.startsWith(start));
    if (!running) hint(fitting.slice(0, 4).map(({ name, about }) => `${name}  ${about}`).join("   ·   "));
  };
  input.onkeydown = (e) => {
    // While file names are offered, the keys that would send or move belong to the list.
    if (offered && !e.isComposing) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        markOffered(step(offered.marked, e.key === "ArrowDown" ? 1 : -1, offered.files.length));
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && offered.files[offered.marked] !== undefined) {
        e.preventDefault();
        takeOffered(offered.files[offered.marked]!);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        closeOffered();
        return;
      }
    }
    if (!sendsMessage(e)) return;
    e.preventDefault();
    $<HTMLFormElement>("composer").requestSubmit();
  };
  // The caret moved without typing: the list may belong to another word now.
  input.onclick = () => void offerFiles();
  input.onblur = closeOffered;

  $<HTMLInputElement>("session-search").oninput = renderSessions;
  $<HTMLInputElement>("session-search").onkeydown = (e) => {
    if (e.key !== "Escape") return;
    (e.target as HTMLInputElement).value = "";
    renderSessions();
  };

  recentBtn.onclick = () => {
    if (recentMenu.hidden) void openRecent();
    else closeRecent();
  };
  recentMenu.onkeydown = (e) => {
    if (e.key !== "Escape") return;
    e.preventDefault();
    closeRecent();
    recentBtn.focus();
  };
  document.addEventListener("click", (e) => {
    if (!recentMenu.hidden && !recentMenu.contains(e.target as Node) && !recentBtn.contains(e.target as Node)) closeRecent();
  });

  stopBtn.onclick = () => {
    hint("stopping…");
    void window.venicode.abort();
  };

  $("demo-btn").onclick = runDemo;
  $("setup-demo").onclick = runDemo;
  $("new-btn").onclick = () => {
    if (!running) newSession();
  };
  $("folder-btn").onclick = () => void pickFolder();
  $("setup-folder").onclick = () => void pickFolder();
  $("get-key").onclick = () => void window.open("https://venice.ai/settings/api", "_blank");
  $("setup-key-form").onsubmit = (e) => {
    e.preventDefault();
    void saveKey($<HTMLInputElement>("setup-key"), $("setup-key-result"));
  };

  $("settings-btn").onclick = () => {
    openDialog(settings);
    if (config.hasApiKey && !modelsLoaded) void refreshModels();
  };
  $("key-form").onsubmit = (e) => {
    e.preventDefault();
    void saveKey($<HTMLInputElement>("api-key"), $("key-state"));
  };
  $("forget-key").onclick = async () => {
    await window.venicode.forgetApiKey();
    config = await window.venicode.getConfig();
    renderConfig();
  };
  const closeSettings = async () => {
    // A key pasted but not saved is still meant to be used.
    const field = $<HTMLInputElement>("api-key");
    if (field.value.trim()) {
      await saveKey(field, $("key-state"));
      if (field.value) return; // refused: stay, so the reason can be read
    }
    closeDialog(settings);
  };
  $("settings-close").onclick = () => void closeSettings();
  // Esc leaves without saving a key that was only pasted.
  settings.addEventListener("cancel", (e) => {
    e.preventDefault();
    $<HTMLInputElement>("api-key").value = "";
    closeDialog(settings);
  });

  $<HTMLSelectElement>("tier").onchange = async (e) => {
    const tier = (e.target as HTMLSelectElement).value;
    config = { ...config, tier };
    await window.venicode.setConfig({ tier });
    renderConfig();
    // Which models may be chosen depends on the tier.
    if (config.hasApiKey) await refreshModels();
  };

  $<HTMLSelectElement>("model-select").onchange = async (e) => {
    const model = (e.target as HTMLSelectElement).value || null;
    config = { ...config, model };
    await window.venicode.setConfig({ model });
    renderConfig();
    renderEffort();
  };

  $<HTMLSelectElement>("effort").onchange = async (e) => {
    const effort = (e.target as HTMLSelectElement).value || null;
    config = { ...config, effort };
    await window.venicode.setConfig({ effort });
  };

  $<HTMLInputElement>("max-cost").onchange = async (e) => {
    const field = e.target as HTMLInputElement;
    const typed = field.value.trim().replace(/^\$/, "").replace(",", ".");
    const maxCostUsd = typed === "" ? null : Number(typed);
    const saved = await window.venicode.setConfig({ maxCostUsd });
    $("max-cost-state").textContent = saved.ok
      ? maxCostUsd === null ? "No limit." : `A session stops asking the model once it has cost $${maxCostUsd.toFixed(2)}.`
      : saved.error ?? "That is not an amount.";
    if (saved.ok) config = { ...config, maxCostUsd };
    else field.value = config.maxCostUsd === null ? "" : String(config.maxCostUsd);
  };

  $("refresh-models").onclick = () => void refreshModels();

  const saveFold = async (): Promise<void> => {
    const field = $<HTMLInputElement>("fold-at");
    const typed = field.value.replace(/[\s,._]/g, "");
    const compactAt = $<HTMLInputElement>("fold-window").checked ? "window" : typed === "" ? 200_000 : Number(typed);
    const saved = await window.venicode.setConfig({ compactAt });
    $("fold-state").textContent = saved.ok
      ? compactAt === "window"
        ? "A session is folded only when the model's own window is full. Until then every request carries all of it, and costs accordingly."
        : `Once a session is larger than ${compactAt.toLocaleString("en-US")} tokens, its older part is summed up. The record on disk stays whole.`
      : saved.error ?? "That is not a number of tokens.";
    if (saved.ok) config = { ...config, compactAt };
    renderConfig();
  };
  $<HTMLInputElement>("fold-at").onchange = () => void saveFold();
  $<HTMLInputElement>("fold-window").onchange = () => void saveFold();
}

/** The file names on offer for the mention the caret is in, and which is marked. */
let offered: { mention: Mention; files: string[]; marked: number } | null = null;
/** Counts the questions, so an answer that comes late is not shown over a newer one. */
let offers = 0;
const offeredList = $("mentions");

function closeOffered(): void {
  offers++;
  offered = null;
  offeredList.hidden = true;
  offeredList.replaceChildren();
  input.removeAttribute("aria-activedescendant");
  input.setAttribute("aria-expanded", "false");
}

/** After an `@` and part of a name: ask the main process which of the project's files fit. */
async function offerFiles(): Promise<void> {
  const mention = input.selectionStart === input.selectionEnd ? mentionAt(input.value, input.selectionStart) : null;
  if (!mention || !config.cwd) {
    if (offered) closeOffered();
    return;
  }
  const asked = ++offers;
  let found: { files: string[]; capped: boolean };
  try {
    found = await window.venicode.matchFiles(mention.query);
  } catch {
    found = { files: [], capped: false };
  }
  if (asked !== offers) return;
  if (found.files.length === 0) {
    closeOffered();
    return;
  }
  offered = { mention, files: found.files, marked: 0 };
  offeredList.replaceChildren(...found.files.map((path, n) => {
    const option = document.createElement("div");
    option.className = "mention";
    option.id = `mention-${n}`;
    option.setAttribute("role", "option");
    const cut = path.lastIndexOf("/") + 1;
    const folder = document.createElement("span");
    folder.className = "mention-folder";
    folder.textContent = path.slice(0, cut);
    option.append(folder, path.slice(cut));
    // The message box keeps the focus, so the caret is still where the name goes.
    option.onmousedown = (e) => {
      e.preventDefault();
      takeOffered(path);
    };
    return option;
  }));
  if (found.capped) {
    const more = document.createElement("div");
    more.className = "mention-note";
    more.textContent = "The project has more files than are searched here. A path typed in full works all the same.";
    offeredList.append(more);
  }
  offeredList.hidden = false;
  input.setAttribute("aria-expanded", "true");
  markOffered(0);
}

function markOffered(index: number): void {
  if (!offered) return;
  offered.marked = index;
  [...offeredList.querySelectorAll(".mention")].forEach((option, n) => {
    option.setAttribute("aria-selected", String(n === index));
    if (n === index) option.scrollIntoView({ block: "nearest" });
  });
  input.setAttribute("aria-activedescendant", `mention-${index}`);
}

/** The name goes into the message as `@path`: text for the model, which reads the file itself if it wants it. */
function takeOffered(path: string): void {
  if (!offered) return;
  const taken = takeMention(input.value, input.selectionStart, offered.mention, path);
  closeOffered();
  input.value = taken.text;
  input.setSelectionRange(taken.caret, taken.caret);
  fitInput();
}

/** The catalogue has been fetched since the app opened. */
let modelsLoaded = false;

async function refreshModels(): Promise<void> {
  const result = await window.venicode.listModels();
  const select = $<HTMLSelectElement>("model-select");
  if (!result.ok) {
    $("key-state").textContent = result.error ?? "Could not reach Venice.";
    return;
  }
  modelsLoaded = true;
  select.replaceChildren();
  const auto = document.createElement("option");
  auto.value = "";
  auto.textContent = "auto: Venice's pick for code at your tier";
  select.append(auto);
  for (const model of result.models ?? []) {
    if (!model.supportsFunctionCalling) continue;
    const option = document.createElement("option");
    option.value = model.id;
    // Listed but not selectable: starting with it would only be refused.
    option.disabled = !model.meetsTier;
    option.textContent = model.meetsTier ? model.id : `${model.id} (does not meet ${config.tier})`;
    select.append(option);
  }
  // A saved model that Venice has stopped listing still shows as what is
  // chosen, with the reason, in place of a select with nothing in it.
  if (config.model && ![...select.options].some((option) => option.value === config.model)) {
    const gone = document.createElement("option");
    gone.value = config.model;
    gone.textContent = `${config.model} (no longer listed by Venice)`;
    select.append(gone);
  }
  select.value = config.model ?? "";
  efforts = new Map((result.models ?? []).map((model) => [model.id, model.efforts]));
  renderEffort();
}

/** The levels each model takes, once the catalogue is here. */
let efforts = new Map<string, string[]>();

function renderEffort(): void {
  const select = $<HTMLSelectElement>("effort");
  // With "auto" the model is not known yet, so neither are its levels.
  const levels = config.model ? efforts.get(config.model) ?? (config.effort ? [config.effort] : []) : [];
  const names = ["", ...levels];
  // What `defaultEffort` picks when nothing is chosen.
  const usual = levels.length === 0 ? "default" : `default (${levels.includes("high") ? "high" : "the model's own"})`;
  select.replaceChildren(...names.map((name) => new Option(name || usual, name)));
  select.value = config.effort && names.includes(config.effort) ? config.effort : "";
  select.disabled = levels.length === 0;
}

void boot();
