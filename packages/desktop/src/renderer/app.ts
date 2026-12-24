/// <reference lib="dom" />
import { parseMarkdown, renderBlocks } from "./markdown.js";
import type { AgentEvent, DiffLine, RidottoMeta } from "@venicode/core";
import type { Message } from "@venicode/venice";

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
  hasApiKey: boolean;
  /** The app itself holds a key, rather than the environment or .env.local. */
  hasStoredKey: boolean;
}

interface StartResult { ok: boolean; error?: string; sessionId?: string; model?: string; said?: string }
interface ModelRow { id: string; supportsFunctionCalling: boolean; meetsTier: boolean; traits: string[]; efforts: string[] }

declare global {
  interface Window {
    venicode: {
      platform: string;
      copyText(text: string): Promise<void>;
      getConfig(): Promise<ConfigPayload>;
      setConfig(patch: Partial<ConfigPayload>): Promise<{ ok: boolean; error?: string }>;
      setApiKey(key: string): Promise<{ ok: boolean; error?: string; checked?: boolean; text?: string }>;
      forgetApiKey(): Promise<void>;
      pickFolder(): Promise<string | null>;
      listModels(): Promise<{ ok: boolean; models?: ModelRow[]; error?: string }>;
      listSessions(cwd: string): Promise<RidottoMeta[]>;
      loadSession(cwd: string, id: string): Promise<{ ok: boolean; error?: string; messages?: Message[]; undoable?: number }>;
      deleteSession(id: string): Promise<{ ok: boolean; error?: string; deleted?: boolean }>;
      undo(id: string): Promise<{ ok: boolean; error?: string; text?: string; undoable?: number }>;
      exportSession(id: string): Promise<{ ok: boolean; error?: string; saved?: boolean; path?: string }>;
      listCommands(): Promise<{ name: string; about: string }[]>;
      start(options: {
        task: string; demo?: boolean; resumeId?: string | null; tier?: string; model?: string;
        plan?: boolean; images?: { name: string; bytes: Uint8Array }[];
      }): Promise<StartResult>;
      abort(): Promise<unknown>;
      respondApproval(id: string, decision: string): Promise<unknown>;
      onEvent(fn: (event: AgentEvent) => void): () => void;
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

let config: ConfigPayload = { cwd: "", model: null, tier: "private", effort: null, maxCostUsd: null, hasApiKey: false, hasStoredKey: false };
let running = false;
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
/** The raw markdown behind each assistant message, re-rendered as it grows. */
const rawText = new WeakMap<HTMLElement, string>();
const renderQueued = new Set<HTMLElement>();

const TIER_BADGE: Record<string, string> = {
  open: "○ open", private: "◐ private", tee: "◑ tee", sealed: "● sealed",
};

async function boot(): Promise<void> {
  document.documentElement.dataset.platform = window.venicode.platform;
  config = await window.venicode.getConfig();
  renderConfig();
  renderEffort();
  await refreshSessions();
  wire();
}

function renderConfig(): void {
  $("folder-path").textContent = config.cwd || "Choose a folder…";
  badge.textContent = TIER_BADGE[config.tier] ?? config.tier;
  badge.dataset.tier = config.tier;
  modelLabel.textContent = config.model ?? "auto";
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
  $("key-state").textContent = !config.hasApiKey
    ? "No key yet. Paste one here, or set VENICE_API_KEY."
    : config.hasStoredKey
      ? "A key is stored, encrypted by your system. VENICE_API_KEY and .env.local are used before it."
      : "A key comes from VENICE_API_KEY or .env.local.";
  renderSetup();
}

/** Until there is a key and a folder, the empty window says how to get them. */
function renderSetup(): void {
  // Looked up inside `empty`: while there is a transcript it is not in the page.
  const part = (id: string): HTMLElement => empty.querySelector<HTMLElement>(`#${id}`)!;
  const ready = config.hasApiKey && config.cwd !== "";
  part("setup").hidden = ready;
  part("ready").hidden = !ready;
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
  config = { ...config, cwd: picked };
  // A project can bring its own key in .env.local.
  config = await window.venicode.getConfig();
  newSession();
  renderConfig();
  if (config.hasApiKey) input.focus();
}

/** An empty window, ready for a new session. */
function newSession(): void {
  activeSessionId = null;
  setUndoable(0);
  turn = 0;
  costUsd = null;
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

function line(cls: string, text: string): HTMLElement {
  const el = document.createElement("div");
  el.className = cls;
  el.textContent = text;
  transcript.append(el);
  transcript.scrollTop = transcript.scrollHeight;
  return el;
}

function userLine(text: string, urls: string[] = []): void {
  const el = line("msg user", text);
  if (urls.length === 0) return;
  const row = document.createElement("div");
  row.className = "pictures";
  for (const url of urls) {
    const img = document.createElement("img");
    img.src = url;
    img.alt = "";
    row.append(img);
  }
  el.append(row);
  transcript.scrollTop = transcript.scrollHeight;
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
  el.replaceChildren(renderBlocks(parseMarkdown(text), document, markdownOptions));
  return el;
}

/**
 * Tokens arrive far faster than the screen refreshes; re-parse at most once
 * a frame, whatever has arrived by then.
 */
function appendStreamed(el: HTMLElement, fragment: string): void {
  rawText.set(el, (rawText.get(el) ?? "") + fragment);
  if (renderQueued.has(el)) return;
  renderQueued.add(el);
  requestAnimationFrame(() => {
    renderQueued.delete(el);
    const atBottom = transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 40;
    el.replaceChildren(renderBlocks(parseMarkdown(rawText.get(el) ?? ""), document, markdownOptions));
    if (atBottom) transcript.scrollTop = transcript.scrollHeight;
  });
}

function toolLine(name: string, target: string): HTMLElement {
  const row = document.createElement("div");
  row.className = "tool";
  const dot = document.createElement("span");
  dot.textContent = "⏺";
  const nameEl = document.createElement("span");
  nameEl.className = "name";
  nameEl.textContent = name;
  const targetEl = document.createElement("span");
  targetEl.className = "target";
  targetEl.textContent = target;
  const mark = document.createElement("span");
  mark.className = "mark";
  row.append(dot, nameEl, targetEl, mark);
  transcript.append(row);
  transcript.scrollTop = transcript.scrollHeight;
  return row;
}

let turn = 0;
/** What the open session has cost so far, when Venice's prices are known. */
let costUsd: number | null = null;

function renderTurns(): void {
  const cost = costUsd === null ? "" : `$${costUsd.toFixed(costUsd < 1 ? 4 : 2)}`;
  turnsLabel.textContent = [turn > 0 ? `turn ${turn}` : "", cost].filter(Boolean).join(" · ") || "idle";
}

const pendingTools = new Map<string, HTMLElement>();

const NUDGE = {
  "cut-off": "the answer was cut off at the length limit; carrying on",
  empty: "the answer was empty; asking again",
  unchecked: "code changed but nothing was run; asking for a check",
};

function onAgentEvent(event: AgentEvent): void {
  if (empty.isConnected) empty.remove();

  switch (event.type) {
    case "turn":
      turn = event.n;
      renderTurns();
      streamTarget = null;
      composerHint.textContent = "working…";
      break;
    case "thinking":
      composerHint.textContent = "thinking…";
      break;
    case "retry": {
      // The answer starts over, so the half that arrived is taken back.
      streamTarget?.remove();
      streamTarget = null;
      const seconds = Math.max(1, Math.round(event.delayMs / 1000));
      line("msg note", `⎯ ${event.reason}; trying again in ${seconds} s (${event.attempt} of ${event.of})`);
      break;
    }
    case "nudge":
      streamTarget = null;
      line("msg note", `⎯ ${NUDGE[event.why]}`);
      break;
    case "usage":
      costUsd = event.costUsd;
      renderTurns();
      break;
    case "text":
      if (!streamTarget) streamTarget = assistantLine("");
      appendStreamed(streamTarget, event.text);
      break;
    case "tool-start": {
      streamTarget = null;
      pendingTools.set(`${event.name}:${event.target}`, toolLine(event.name, event.label ?? event.target));
      break;
    }
    case "helper": {
      const row = pendingTools.get(`explore:${event.question}`);
      if (!row) break;
      let looked = row.nextElementSibling;
      if (!looked?.classList.contains("looked")) {
        looked = document.createElement("div");
        looked.className = "looked";
        row.after(looked);
      }
      const look = `${event.name} ${event.target || "."}`;
      const all = looked.textContent ? looked.textContent.split(" · ") : [];
      if (!all.includes(look)) looked.textContent = [...all, look].join(" · ");
      transcript.scrollTop = transcript.scrollHeight;
      break;
    }
    case "tool-end": {
      const key = `${event.name}:${event.target}`;
      const row = pendingTools.get(key);
      pendingTools.delete(key);
      const mark = row?.querySelector(".mark");
      if (mark) {
        mark.textContent = event.ok ? "✓" : "✗";
        mark.className = event.ok ? "mark mark-ok" : "mark mark-fail";
      }
      if (!event.ok) {
        const err = document.createElement("div");
        err.className = "tool-error";
        err.textContent = event.result.split("\n")[0] ?? "";
        transcript.append(err);
      }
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

function showApproval(req: ApprovalPayload): void {
  $("approval-title").textContent = req.title;
  $("approval-stats").textContent =
    req.stats.added || req.stats.removed ? `+${req.stats.added} −${req.stats.removed}` : "";

  const body = $("approval-body");
  body.replaceChildren();
  if (req.diff.length === 0) {
    body.textContent = req.body;
  } else {
    for (const diffLine of req.diff) {
      const span = document.createElement("span");
      span.className = diffLine.kind;
      const prefix = diffLine.kind === "add" ? "+" : diffLine.kind === "del" ? "-" : diffLine.kind === "ctx" ? " " : "";
      span.textContent = `${prefix}${diffLine.text}\n`;
      body.append(span);
    }
  }

  const overlay = $("approval");
  overlay.hidden = false;

  const answer = (decision: string) => {
    overlay.hidden = true;
    void window.venicode.respondApproval(req.id, decision);
  };
  $("approve-yes").onclick = () => answer("yes");
  $("approve-no").onclick = () => answer("no");
  $("approve-always").onclick = () => answer("always");
}

/** A run that ended (finished, failed, interrupted) can no longer use an answer. */
function closeApproval(): void {
  $("approval").hidden = true;
}

function setRunning(next: boolean): void {
  running = next;
  sendBtn.disabled = next;
  stopBtn.hidden = !next;
  composerHint.textContent = next ? "working…" : "";
}

async function refreshSessions(): Promise<void> {
  const list = $("sessions");
  list.replaceChildren();
  if (!config.cwd) return;

  for (const meta of await window.venicode.listSessions(config.cwd)) {
    const li = document.createElement("li");
    const btn = document.createElement("button");
    btn.type = "button";
    if (meta.id === activeSessionId) btn.classList.add("active");
    btn.append(document.createTextNode(meta.task || meta.id));
    const sub = document.createElement("span");
    sub.className = "meta";
    const when = new Date(meta.updatedAt).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "short" });
    sub.textContent = `${when} · ${meta.turns} ${meta.turns === 1 ? "turn" : "turns"}`;
    btn.append(sub);
    btn.onclick = () => void openSession(meta);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "delete";
    remove.textContent = "×";
    remove.setAttribute("aria-label", `Delete session: ${meta.task || meta.id}`);
    remove.onclick = async () => {
      const result = await window.venicode.deleteSession(meta.id);
      if (!result.ok) line("msg error", result.error ?? "The session could not be deleted.");
      if (!result.deleted) return;
      if (meta.id === activeSessionId) newSession();
      else await refreshSessions();
    };
    li.append(btn, remove);
    list.append(li);
  }
}

async function openSession(meta: RidottoMeta): Promise<void> {
  // The transcript on screen belongs to the task that is running.
  if (running) return;
  const loaded = await window.venicode.loadSession(config.cwd, meta.id);
  if (!loaded.ok) {
    line("msg error", loaded.error ?? "This session could not be opened.");
    return;
  }
  activeSessionId = meta.id;
  setUndoable(loaded.undoable ?? 0);
  turn = 0;
  costUsd = meta.costUsd ?? null;
  renderTurns();
  clearTranscript();
  for (const message of loaded.messages ?? []) {
    if (message.role === "user") {
      const urls = (message.images ?? []).map((image) => `data:${image.mediaType};base64,${image.data}`);
      userLine(message.content ?? "", urls);
    }
    else if (message.role === "assistant" && message.content) assistantLine(message.content);
  }
  line("msg system", `— resumed ridotto ${meta.id} —`);
  await refreshSessions();
}

async function send(task: string, opts: { demo?: boolean } = {}): Promise<void> {
  if (running || (!task && !opts.demo)) return;
  if (empty.isConnected) empty.remove();
  const attached = opts.demo ? [] : pictures;
  if (task) userLine(task, attached.map((picture) => picture.url));

  setRunning(true);
  demoRunning = opts.demo === true;
  planned = plan && !demoRunning;
  if (demoRunning) {
    // The scripted model never reaches Venice; the badge must not claim a tier.
    badge.textContent = "◌ demo";
    badge.dataset.tier = "demo";
    modelLabel.textContent = "scripted";
  }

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
    if (task && !input.value) input.value = task;
    line("msg error", result.error ?? "Could not start.");
    endRun();
    return;
  }
  // The model hears the text of the command, so it is on screen too.
  if (result.said) userLine(result.said, []);
  pictures = pictures.filter((picture) => !attached.includes(picture));
  renderPictures();
  activeSessionId = result.sessionId ?? null;
  // "auto" says nothing about what the code is being sent to.
  if (!demoRunning && result.model) modelLabel.textContent = result.model;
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
  row.append(button);
  transcript.scrollTop = transcript.scrollHeight;
}

function endRun(): void {
  setRunning(false);
  closeApproval();
  if (demoRunning) {
    demoRunning = false;
    demoSeen = true;
    activeSessionId = null;
    renderConfig();
    if (!config.hasApiKey || !config.cwd) offer("That was the demo. Next, set it up for your own project.", "Continue", newSession);
  }
}

function wire(): void {
  window.venicode.onEvent(onAgentEvent);
  window.venicode.onApproval(showApproval);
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
    const task = input.value.trim();
    input.value = "";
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

  input.placeholder = `Describe the change… (${window.venicode.platform === "darwin" ? "⌘↵" : "Ctrl+Enter"} to send)`;
  input.oninput = async () => {
    if (running) return;
    // One word that starts with a slash: show which commands it could become.
    const start = /^\/[\w-]*$/.exec(input.value)?.[0].toLowerCase();
    const fitting = start === undefined ? [] : (await window.venicode.listCommands()).filter(({ name }) => name.startsWith(start));
    if (!running) composerHint.textContent = fitting.slice(0, 4).map(({ name, about }) => `${name}  ${about}`).join("   ·   ");
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      $<HTMLFormElement>("composer").requestSubmit();
    }
  };

  stopBtn.onclick = () => void window.venicode.abort();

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
    $("settings").hidden = false;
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
    $("settings").hidden = true;
  };
  $("settings-close").onclick = () => void closeSettings();
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || $("settings").hidden) return;
    $<HTMLInputElement>("api-key").value = "";
    $("settings").hidden = true;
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
  select.replaceChildren(...names.map((name) => new Option(name || "the model's default", name)));
  select.value = config.effort && names.includes(config.effort) ? config.effort : "";
  select.disabled = levels.length === 0;
}

void boot();
