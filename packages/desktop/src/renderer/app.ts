/// <reference lib="dom" />
import { parseMarkdown, renderBlocks } from "./markdown.js";
import type { AgentEvent, DiffLine, RidottoMeta } from "@venicode/core";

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
  hasApiKey: boolean;
}

interface StartResult { ok: boolean; error?: string; sessionId?: string }
interface ModelRow { id: string; supportsFunctionCalling: boolean; meetsTier: boolean; traits: string[] }

declare global {
  interface Window {
    venicode: {
      platform: string;
      copyText(text: string): Promise<void>;
      getConfig(): Promise<ConfigPayload>;
      setConfig(patch: Partial<ConfigPayload>): Promise<{ ok: boolean }>;
      setApiKey(key: string): Promise<{ ok: boolean; error?: string }>;
      pickFolder(): Promise<string | null>;
      listModels(): Promise<{ ok: boolean; models?: ModelRow[]; error?: string }>;
      listSessions(cwd: string): Promise<RidottoMeta[]>;
      loadSession(cwd: string, id: string): Promise<{ ok: boolean; messages?: Array<{ role: string; content: string | null }> }>;
      start(options: { task: string; demo?: boolean; resumeId?: string | null; tier?: string; model?: string }): Promise<StartResult>;
      abort(): Promise<unknown>;
      respondApproval(id: string, decision: string): Promise<unknown>;
      onEvent(fn: (event: AgentEvent) => void): () => void;
      onApproval(fn: (req: ApprovalPayload) => void): () => void;
      onFinished(fn: (result: { reason: string; turns: number; sessionId: string }) => void): () => void;
      onError(fn: (err: { message: string }) => void): () => void;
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

let config: ConfigPayload = { cwd: "", model: null, tier: "private", hasApiKey: false };
let running = false;
let activeSessionId: string | null = null;
/** The demo runs in a throwaway folder; its ridotto must not be resumed by a real task. */
let demoRunning = false;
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
  $("key-state").textContent = config.hasApiKey
    ? "A key is available. Env and .env.local take precedence over the stored one."
    : "No key yet. Paste one here, or set VENICE_API_KEY.";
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
  turnsLabel.textContent = [turn > 0 ? `turn ${turn}` : "", cost].filter(Boolean).join(" · ");
}

const pendingTools = new Map<string, HTMLElement>();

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
      pendingTools.set(`${event.name}:${event.target}`, toolLine(event.name, event.target));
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
    sub.textContent = `${meta.updatedAt.replace("T", " ").slice(0, 16)} · ${meta.turns} turns`;
    btn.append(sub);
    btn.onclick = () => void openSession(meta);
    li.append(btn);
    list.append(li);
  }
}

async function openSession(meta: RidottoMeta): Promise<void> {
  const loaded = await window.venicode.loadSession(config.cwd, meta.id);
  if (!loaded.ok) return;
  activeSessionId = meta.id;
  turn = 0;
  costUsd = meta.costUsd ?? null;
  renderTurns();
  clearTranscript();
  for (const message of loaded.messages ?? []) {
    if (message.role === "user") line("msg user", message.content ?? "");
    else if (message.role === "assistant" && message.content) assistantLine(message.content);
  }
  line("msg system", `— resumed ridotto ${meta.id} —`);
  await refreshSessions();
}

async function send(task: string, opts: { demo?: boolean } = {}): Promise<void> {
  if (running || (!task && !opts.demo)) return;
  if (empty.isConnected) empty.remove();
  if (task) line("msg user", task);

  setRunning(true);
  demoRunning = opts.demo === true;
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
    });
  } catch (err) {
    result = { ok: false, error: (err as Error).message };
  }

  if (!result.ok) {
    line("msg error", result.error ?? "Could not start.");
    endRun();
    return;
  }
  activeSessionId = result.sessionId ?? null;
}

function endRun(): void {
  setRunning(false);
  closeApproval();
  if (demoRunning) {
    demoRunning = false;
    activeSessionId = null;
    renderConfig();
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
  });
  window.venicode.onFinished((result) => {
    turn = result.turns;
    renderTurns();
    if (result.reason === "max-turns") line("msg system", "Stopped: turn limit reached.");
    if (result.reason === "aborted") line("msg system", "Interrupted.");
    activeSessionId = result.sessionId;
    endRun();
    void refreshSessions();
  });

  $<HTMLFormElement>("composer").onsubmit = (e) => {
    e.preventDefault();
    const task = input.value.trim();
    input.value = "";
    void send(task);
  };

  input.onkeydown = (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      $<HTMLFormElement>("composer").requestSubmit();
    }
  };

  stopBtn.onclick = () => void window.venicode.abort();

  $("demo-btn").onclick = () => {
    clearTranscript();
    activeSessionId = null;
    line("msg system", "Demo: a throwaway project and a scripted model. Everything else is real.");
    void send("", { demo: true });
  };

  $("new-btn").onclick = () => {
    activeSessionId = null;
    turn = 0;
    costUsd = null;
    renderTurns();
    clearTranscript();
    transcript.append(empty);
    void refreshSessions();
  };

  $("folder-btn").onclick = async () => {
    const picked = await window.venicode.pickFolder();
    if (!picked) return;
    config = { ...config, cwd: picked };
    activeSessionId = null;
    renderConfig();
    await refreshSessions();
  };

  $("settings-btn").onclick = () => { $("settings").hidden = false; };
  $("settings-close").onclick = async () => {
    $("settings").hidden = true;
    const key = $<HTMLInputElement>("api-key").value.trim();
    if (key) {
      const stored = await window.venicode.setApiKey(key);
      $<HTMLInputElement>("api-key").value = "";
      if (!stored.ok) line("msg error", stored.error ?? "Could not store the key.");
    }
    config = await window.venicode.getConfig();
    renderConfig();
  };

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
  };

  $("refresh-models").onclick = () => void refreshModels();
}

async function refreshModels(): Promise<void> {
  const result = await window.venicode.listModels();
  const select = $<HTMLSelectElement>("model-select");
  if (!result.ok) {
    $("key-state").textContent = result.error ?? "Could not reach Venice.";
    return;
  }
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
}

void boot();
