import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, Notification, shell, type IpcMainInvokeEvent } from "electron";
import { writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Charter, Daybook, INIT_TASK, anyInBackground, asImage, describePutBack, describeUndo, describeUse, expandCommand, migrateUserDir, readOwnCommands, splitCommand, transcriptMarkdown } from "@venicode/core";
import { VeniceClient, VeniceHttpError, isTier, keyVerdict, meetsTier, noModelMessage, pickCodingModel, type PrivacyTier } from "@venicode/venice";
import { keyStoreProblem, loadConfig, openApiKey, saveConfig, sealApiKey, resolveApiKey, resolveKey } from "./config.js";
import { checkPatch, type AppConfig } from "./settings.js";
import { DesktopSession, asDecision, stoppableFetch, type StartOptions, type StartResult } from "./session.js";
import { listFiles, matchFiles, type FileList } from "./files.js";
import { recentFolders, withRecent, withoutRecent } from "./recent.js";
import { createDemoProject, DEMO_TASK } from "./demo.js";
import { folderProblem, holdsHome } from "./folder.js";
import { menuTemplate } from "./menu.js";
import type { Notice } from "./notices.js";
import { placeOfRequest, shownMessages } from "./sessions.js";

let window: BrowserWindow | null = null;
let config: AppConfig;
/** Set once the task has been stopped for quitting, so the second quit goes through. */
let quitting = false;

/** How long quitting waits for a task to end. Past this the app goes anyway: quitting must always work. */
const QUIT_WAIT_MS = 5_000;

/** Commands the app answers itself. One of the project's own cannot take their place. */
const BUILT_IN = [{ name: "/init", about: "Look at the project and write VENICODE.md, the instructions venicode reads here" }];

/** Shown by the system, and kept from the garbage collector until they are gone. */
const notifications = new Set<Notification>();

/**
 * Tell the user through the system, but only while the window is not the one
 * in front: a window that is being looked at says it itself.
 */
function notify(notice: Notice): void {
  if (!window || window.isDestroyed() || window.isFocused() || !Notification.isSupported()) return;
  const shown = new Notification({ title: notice.title, body: notice.body });
  notifications.add(shown);
  shown.on("click", () => {
    notifications.delete(shown);
    showWindow();
  });
  shown.on("close", () => notifications.delete(shown));
  shown.show();
}

/** One for the life of the app: a window that is opened again finds its task where it left it. */
const session = new DesktopSession(null, { notify });

async function createWindow(): Promise<void> {
  const created = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 720,
    minHeight: 520,
    title: "venicode",
    backgroundColor: "#14110F",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    // Windows and Linux keep the menu out of sight; Alt brings it up.
    autoHideMenuBar: process.platform !== "darwin",
    webPreferences: {
      preload: join(__dirname, "../preload/index.cjs"),
      // A tool that promises privacy does not get to be careless with its own
      // renderer: no node, isolated context, sandboxed.
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  window = created;

  // Never let the page navigate itself somewhere else, and open real links
  // in the user's browser rather than inside the app.
  created.webContents.setWindowOpenHandler(({ url }) => {
    // Web pages only: a model's answer can hold any link, and the system would
    // open file:, smb: and every app's own scheme just as readily.
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  created.webContents.on("will-navigate", (event) => event.preventDefault());

  created.on("closed", () => {
    if (window !== created) return;
    window = null;
    session.attach(null);
    // With the window gone nobody can answer an approval or press Stop, so
    // the task ends with it. On macOS the app itself stays open.
    void session.stop();
  });

  session.attach(created);
  await created.loadFile(join(__dirname, "../renderer/index.html"));
}

/** Bring the window to the front, or open one when there is none. */
function showWindow(): void {
  if (!app.isReady()) return;
  if (!window || window.isDestroyed()) {
    void createWindow();
    return;
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

// One copy at a time. Two would each keep their own idea of the settings and
// write the same file over each other.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showWindow);

  app.whenReady().then(async () => {
    await migrateUserDir();
    config = await loadConfig();
    // The folder in use is the most recent one, also where the list is new.
    config = { ...config, recentFolders: withRecent(config.recentFolders, config.cwd) };
    Menu.setApplicationMenu(Menu.buildFromTemplate(menuTemplate({ mac: process.platform === "darwin", fromSource: !app.isPackaged })));
    registerHandlers();
    await createWindow();

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
  });
}

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

// A task must not outlive the app: its request would go on being paid for and
// a command it started would run with nothing left to stop it.
app.on("before-quit", (event) => {
  if (quitting || (!session.isBusy && !anyInBackground())) return;
  event.preventDefault();
  quitting = true;
  const waited = new Promise<void>((resolve) => setTimeout(resolve, QUIT_WAIT_MS));
  void Promise.race([session.stop(), waited]).then(() => app.quit());
});

type StartRequest = {
  task?: unknown;
  demo?: boolean;
  resumeId?: string | null;
  tier?: PrivacyTier;
  model?: string;
  plan?: boolean;
  images?: { name: string; bytes: Uint8Array }[];
};

/** What the window is told about a start, beyond whether it worked. */
type StartExtras = { tier?: PrivacyTier; model?: string; said?: string };

/**
 * Everything that has to be known before a task starts: the folder, the
 * command behind a slash, the pictures, the key and the model. `signal` ends
 * with Stop, which has to work while this is still looking things up.
 */
async function prepare(options: StartRequest, signal: AbortSignal, extras: StartExtras): Promise<StartOptions | StartResult> {
  const demo = options.demo === true;
  const task = typeof options.task === "string" ? options.task : "";
  const cwd = demo ? await createDemoProject() : config.cwd;
  if (!cwd) return { ok: false, error: "Choose a project folder first." };
  if (!demo) {
    const problem = await folderProblem(cwd);
    if (problem) return { ok: false, error: problem };
  }

  const typed = demo ? null : splitCommand(task);
  const builtIn = typed?.name === "/init" ? INIT_TASK : null;
  const said = typed && builtIn === null ? expandCommand(task, await readOwnCommands(cwd)) : null;
  if (typed && builtIn === null && said === null) {
    return { ok: false, error: `There is no command ${typed.name} here. Your own go in .venicode/commands, one text file each.` };
  }

  // Checked here again: what a picture is gets decided by its bytes, not by the window.
  const images = demo ? [] : (options.images ?? []).map(({ name, bytes }) => asImage(String(name), new Uint8Array(bytes)));

  const apiKey = demo ? null : await resolveApiKey(config);
  // Only a tier that exists; the renderer is not trusted to send one.
  const tier = isTier(options.tier) ? options.tier : config.tier;
  let model = typeof options.model === "string" ? options.model : config.model;

  if (!demo) {
    if (!apiKey) {
      return { ok: false, error: "No Venice API key. Add one in settings, or run the demo." };
    }
    if (!model) {
      try {
        const models = await new VeniceClient({ apiKey, fetchImpl: stoppableFetch(signal) }).models();
        model = pickCodingModel(models, tier, { images: images.length })?.id ?? null;
      } catch (err) {
        return { ok: false, error: (err as Error).message };
      }
    }
    if (!model) {
      return { ok: false, error: noModelMessage(tier, images.length) };
    }
    extras.tier = tier;
    extras.model = model;
  }
  if (said !== null) extras.said = said;

  return {
    task: demo ? DEMO_TASK : builtIn ?? said ?? task,
    cwd,
    model: model ?? "demo-model",
    tier,
    apiKey,
    demo,
    effort: config.effort,
    maxCostUsd: config.maxCostUsd,
    compactAt: config.compactAt === "window" ? Infinity : config.compactAt,
    // The demo always starts clean in its own throwaway folder.
    resumeId: demo ? null : options.resumeId ?? null,
    plan: !demo && options.plan === true,
    images,
  };
}

/** The project's files as last listed. Typing a name asks many times a second; the folder is walked once in a while. */
let listed: { cwd: string; at: number; list: Promise<FileList> } | null = null;
const LISTING_HOLDS_MS = 10_000;

function projectFiles(cwd: string): Promise<FileList> {
  if (listed && listed.cwd === cwd && Date.now() - listed.at < LISTING_HOLDS_MS) return listed.list;
  const list = Charter.load(cwd)
    // What the agent may never read is not offered to be pointed at either.
    .then((charter) => listFiles(cwd, (path) => charter.isDeniedAlways("read", path)))
    .catch((): FileList => ({ files: [], capped: false }));
  listed = { cwd, at: Date.now(), list };
  return list;
}

/**
 * A channel the window can call. Only our own window is answered: nothing
 * else should be asking, and a handler that reads the settings or starts a
 * task is not something to leave open to whatever frame turns up.
 */
function handle<Args extends unknown[]>(channel: string, answer: (...args: Args) => unknown): void {
  ipcMain.handle(channel, (event: IpcMainInvokeEvent, ...args: unknown[]) => {
    if (!window || event.sender !== window.webContents) throw new Error("Not the venicode window.");
    return answer(...(args as Args));
  });
}

function registerHandlers(): void {
  handle("config:get", async () => {
    const { key, source } = await resolveKey(config);
    return {
      ...config,
      apiKeySealed: null,
      hasApiKey: key !== null,
      hasStoredKey: openApiKey(config.apiKeySealed) !== null,
      // Which of the keys a task would be sent with now.
      keySource: source,
      // Allowed, but the window says what it means.
      cwdHoldsHome: await holdsHome(config.cwd, homedir()),
    };
  });

  handle("config:set", async (patch: unknown) => {
    const checked = checkPatch(patch);
    if (!checked.ok) return checked;
    config = { ...config, ...checked.patch };
    await saveConfig(config);
    return { ok: true };
  });

  handle("config:set-key", async (typed: unknown) => {
    const key = String(typed ?? "").trim();
    if (!key) return { ok: false, error: "Paste a key first." };
    // Asked before the key goes anywhere: one that cannot be kept is not tried either.
    const problem = keyStoreProblem();
    if (problem) return { ok: false, error: problem };

    // Tried before it is stored: a key with a character missing should be
    // found out here, not in the middle of the first task.
    let said = "The key works.";
    let checked = true;
    try {
      const { balanceUsd, balanceDiem } = await new VeniceClient({ apiKey: key, retry: { retries: 1 } }).checkKey();
      if (balanceUsd !== null) said += ` USD balance: $${balanceUsd.toFixed(2)}.`;
      if (balanceDiem !== undefined) said += ` DIEM balance: ${balanceDiem.toFixed(2)}.`;
    } catch (err) {
      // Only a key Venice says is wrong is turned away. A key that is fine but
      // may not do this one thing is kept, with Venice's own sentence.
      if (keyVerdict(err) === "wrong-key") {
        return { ok: false, error: "Venice does not accept this key. Check that you copied all of it." };
      }
      checked = false;
      said = `Saved, but not checked. ${(err as Error).message}`;
    }

    const sealed = sealApiKey(key);
    if (!sealed) {
      return { ok: false, error: "This system cannot encrypt stored secrets. Set VENICE_API_KEY in the environment instead." };
    }
    config = { ...config, apiKeySealed: sealed };
    await saveConfig(config);
    return { ok: true, checked, text: said };
  });

  handle("config:forget-key", async () => {
    config = { ...config, apiKeySealed: null };
    await saveConfig(config);
  });

  // The copy buttons on code blocks. The sandboxed renderer has no clipboard
  // of its own; this takes text only.
  handle("clipboard:write", (text: unknown) => {
    if (typeof text === "string" && text.length <= 5_000_000) clipboard.writeText(text);
  });

  handle("dialog:pick-folder", async () => {
    if (!window) return null;
    const result = await dialog.showOpenDialog(window, {
      properties: ["openDirectory", "createDirectory"],
      defaultPath: config.cwd || app.getPath("home"),
    });
    if (result.canceled || !result.filePaths[0]) return null;
    config = { ...config, cwd: result.filePaths[0], recentFolders: withRecent(config.recentFolders, result.filePaths[0]) };
    await saveConfig(config);
    return config.cwd;
  });

  // The folders used last, each with whether it is still there.
  handle("folders:recent", () => recentFolders(config.recentFolders));

  // Only a folder from the list: the window cannot point the agent at a path
  // of its own making. Any other folder is chosen in the system's dialog.
  handle("folders:open", async (asked: unknown) => {
    if (session.isRunning) return { ok: false, error: "Wait until the task is finished, or stop it." };
    const folder = config.recentFolders.find((path) => path === asked);
    if (folder === undefined) return { ok: false, error: "That folder is not in the list. Choose it with the folder button." };
    const problem = await folderProblem(folder);
    if (problem) return { ok: false, error: problem };
    config = { ...config, cwd: folder, recentFolders: withRecent(config.recentFolders, folder) };
    await saveConfig(config);
    return { ok: true, cwd: folder };
  });

  // Takes the folder off the list. The folder itself, and the sessions in it, are not touched.
  handle("folders:forget", async (asked: unknown) => {
    config = { ...config, recentFolders: withoutRecent(config.recentFolders, asked) };
    await saveConfig(config);
    return recentFolders(config.recentFolders);
  });

  // Names for the list after an `@`. Names only: nothing here opens a file.
  handle("files:match", async (typed: unknown) => {
    if (typeof typed !== "string" || typed.length > 200 || !config.cwd) return { files: [], capped: false };
    const { files, capped } = await projectFiles(config.cwd);
    return { files: matchFiles(files, typed), capped };
  });

  handle("venice:models", async () => {
    const apiKey = await resolveApiKey(config);
    if (!apiKey) return { ok: false, error: "No API key." };
    try {
      const models = await new VeniceClient({ apiKey }).models();
      return {
        ok: true,
        models: [...models.values()].map((m) => ({
          id: m.id,
          privacy: m.privacy,
          supportsE2EE: m.supportsE2EE,
          supportsTeeAttestation: m.supportsTeeAttestation,
          supportsFunctionCalling: m.supportsFunctionCalling,
          meetsTier: meetsTier(config.tier, m),
          traits: m.traits,
          efforts: m.efforts ?? [],
        })),
      };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Read here, not by the core's own listing: that one trusts every
  // meta.json it finds, and the folder may be somebody else's repository.
  // The agent's own listing passes by records that are not records, and marks
  // the ones that came with the project. A folder that cannot be read has none.
  handle("session:list", async (cwd: unknown) => {
    const folder = typeof cwd === "string" && cwd ? cwd : config.cwd;
    return folder ? Daybook.list(folder).catch(() => []) : [];
  });

  handle("session:load", async (asked: { cwd?: unknown; id?: unknown } | null) => {
    try {
      const db = await Daybook.open(typeof asked?.cwd === "string" && asked.cwd ? asked.cwd : config.cwd, String(asked?.id));
      return { ok: true, meta: db.info, messages: shownMessages(db.messages), undoable: await db.changes.count(), usedText: db.info.used ? describeUse(db.info.used).join("\n") : "" };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Where a task stands, for a window that has just loaded. With `settled`
  // the answer waits until a task that is still starting has started or not:
  // the page that asked for it may be gone, and with it the reply.
  handle("session:state", async (settled: unknown) => {
    if (settled === true) await session.whenStarted();
    return { ...session.state(), messages: shownMessages(session.messages), arriving: session.arriving };
  });

  // A name for the session, in place of its first request; an empty one takes the name away again.
  handle("session:rename", async (asked: { id?: unknown; title?: unknown } | null) => {
    const { id, title } = asked ?? {};
    if (typeof id !== "string" || typeof title !== "string" || title.length > 1000) return { ok: false, error: "A session is named with a line of text." };
    // The running task holds this session's description and would write the old one back.
    if (session.isRunning && session.sessionId === id) return { ok: false, error: "This session is running. Name it when the task has finished." };
    try {
      const db = await Daybook.open(config.cwd, id);
      await db.setTitle(title);
      return { ok: true, title: db.info.title ?? null };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  // Going back in a conversation: a copy that ends just before one of the
  // user's messages. The session it is taken from is left as it is. Where
  // files were changed since, the user is asked whether they go back too. `nth` counts the user's messages as the window
  // shows them, and `text` is that message, so a window that has drifted from
  // the record is told so in place of cutting somewhere else.
  handle("session:fork", async (asked: { id?: unknown; nth?: unknown; text?: unknown } | null) => {
    const { id, nth, text } = asked ?? {};
    if (typeof id !== "string" || typeof nth !== "number" || !Number.isInteger(nth) || nth < 0 || typeof text !== "string") {
      return { ok: false, error: "A copy is cut at one of your messages in a session." };
    }
    if (session.isRunning) return { ok: false, error: "Wait until the task is finished, or stop it." };
    try {
      const from = await Daybook.open(config.cwd, id);
      const upTo = placeOfRequest(from.messages, nth, text);
      if (upTo === null) {
        return { ok: false, error: "The record of this session does not hold that message where the window shows it. Open the session from the list again, then try once more." };
      }
      const { files, commands } = await from.changes.from(upTo);
      const after = commands > 0 ? " What commands did cannot be taken back." : "";
      let told = commands > 0 ? "Commands were run since then, and what they did is not taken back." : "";
      let putBack = false;
      if (files.length > 0 && window) {
        const shown = files.slice(0, 12).map((path) => `  ${JSON.stringify(path).slice(1, -1)}`);
        if (files.length > shown.length) shown.push(`  and ${files.length - shown.length} more`);
        const { response } = await dialog.showMessageBox(window, {
          type: "question",
          buttons: ["Leave the files", "Put them back", "Cancel"],
          defaultId: 0,
          cancelId: 2,
          message: "Put the files back too?",
          detail: `Changed from that message on:\n${shown.join("\n")}\n\nPutting them back leaves each as it was before the message.${after}`,
        });
        if (response === 2) return { ok: false, cancelled: true };
        putBack = response === 1;
        told = "Files are not put back: the project is as the later messages left it.";
      }
      // The copy first: when it cannot be made, nothing has been touched.
      const copy = await Daybook.fork(config.cwd, id, { upTo });
      await copy.close();
      if (putBack) told = describePutBack(await from.undoFrom(upTo));
      return { ok: true, id: copy.id, files: told };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  handle("session:delete", async (id: string) => {
    if (session.isRunning && session.sessionId === id) {
      return { ok: false, error: "This session is running. Stop it first." };
    }
    if (!window) return { ok: false, error: "No window." };
    const { response } = await dialog.showMessageBox(window, {
      type: "question",
      buttons: ["Delete", "Cancel"],
      defaultId: 1,
      cancelId: 1,
      message: "Delete this session?",
      detail: "Its record is removed for good, and with it the copies that undo needs. Your project's files stay as they are.",
    });
    if (response !== 0) return { ok: true, deleted: false };
    try {
      await Daybook.remove(config.cwd, id);
      return { ok: true, deleted: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  handle("session:undo", async (id: string) => {
    if (session.isRunning) return { ok: false, error: "Wait until the task is finished, or stop it." };
    try {
      const db = await Daybook.open(config.cwd, id);
      return { ok: true, text: describeUndo(await db.undo()), undoable: await db.changes.count() };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  handle("session:start", async (options: StartRequest | null) => {
    if (typeof options !== "object" || options === null) return { ok: false, error: "Nothing to start." };
    const extras: StartExtras = {};
    try {
      const started = await session.start((signal) => prepare(options, signal, extras));
      return started.ok ? { ...started, ...extras } : started;
    } catch (err) {
      // A throw here (unreadable folder, missing ridotto) must come back as an
      // answer; a rejected invoke would leave the window stuck on "working…".
      return { ok: false, error: (err as Error).message };
    }
  });

  handle("commands:list", async () => {
    const own = config.cwd ? (await readOwnCommands(config.cwd)).map(({ name, about }) => ({ name, about })) : [];
    return [...BUILT_IN, ...own.filter((command) => !BUILT_IN.some((b) => b.name === command.name))];
  });

  // The conversation as a file the user chooses. What tools returned stays out
  // of it, as it does in the terminal's /export.
  handle("session:export", async (id: string) => {
    if (!window) return { ok: false, error: "No window." };
    try {
      const db = await Daybook.open(config.cwd, String(id));
      const { canceled, filePath } = await dialog.showSaveDialog(window, {
        title: "Save the conversation",
        defaultPath: join(config.cwd, `venicode-${db.id}.md`),
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (canceled || !filePath) return { ok: true, saved: false };
      const { model, tier, createdAt } = db.info;
      await writeFile(filePath, transcriptMarkdown(db.messages, { id: db.id, model, tier, createdAt }), "utf8");
      return { ok: true, saved: true, path: filePath };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  handle("session:abort", () => {
    session.abort();
    return { ok: true };
  });

  handle("approval:respond", (answer: { id?: unknown; decision?: unknown } | null) => {
    const { id, decision } = answer ?? {};
    // Anything that is not one of the answers is a "no": silence is not consent.
    session.respond(String(id), asDecision(decision));
    return { ok: true };
  });
}
