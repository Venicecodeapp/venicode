import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from "electron";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Daybook, INIT_TASK, asImage, describeUndo, expandCommand, isOnlyNote, migrateUserDir, readOwnCommands, splitCommand, transcriptMarkdown, withoutNotes } from "@venicode/core";
import { VeniceClient, VeniceHttpError, isTier, meetsTier, noModelMessage, pickCodingModel, type PrivacyTier } from "@venicode/venice";
import { isCostLimit, loadConfig, openApiKey, saveConfig, sealApiKey, resolveApiKey, type AppConfig } from "./config.js";
import { DesktopSession, type ApprovalDecision } from "./session.js";
import { createDemoProject, DEMO_TASK } from "./demo.js";

let window: BrowserWindow | null = null;
let session: DesktopSession | null = null;
let config: AppConfig;

/** Commands the app answers itself. One of the project's own cannot take their place. */
const BUILT_IN = [{ name: "/init", about: "Look at the project and write VENICODE.md, the instructions venicode reads here" }];

async function createWindow(): Promise<void> {
  window = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: 720,
    minHeight: 520,
    title: "venicode",
    backgroundColor: "#14110F",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    // Windows and Linux would otherwise show Electron's File/Edit/View menu,
    // which has nothing of venicode's in it. Alt still brings it up.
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

  // Never let the page navigate itself somewhere else, and open real links
  // in the user's browser rather than inside the app.
  window.webContents.setWindowOpenHandler(({ url }) => {
    // Web pages only: a model's answer can hold any link, and the system would
    // open file:, smb: and every app's own scheme just as readily.
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());

  session = new DesktopSession(window);
  await window.loadFile(join(__dirname, "../renderer/index.html"));
}

app.whenReady().then(async () => {
  await migrateUserDir();
  config = await loadConfig();
  registerHandlers();
  await createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) void createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

function registerHandlers(): void {
  ipcMain.handle("config:get", async () => ({
    ...config,
    apiKeySealed: null,
    hasApiKey: (await resolveApiKey(config)) !== null,
    hasStoredKey: openApiKey(config.apiKeySealed) !== null,
  }));

  ipcMain.handle("config:set", async (_e, patch: Partial<AppConfig>) => {
    if (patch.tier !== undefined && !isTier(patch.tier)) {
      return { ok: false, error: `Unknown privacy tier "${String(patch.tier)}".` };
    }
    if (patch.maxCostUsd !== undefined && !isCostLimit(patch.maxCostUsd)) {
      return { ok: false, error: "The spending limit is an amount in dollars, more than 0." };
    }
    config = { ...config, ...patch, apiKeySealed: config.apiKeySealed };
    await saveConfig(config);
    return { ok: true };
  });

  ipcMain.handle("config:set-key", async (_e, typed: unknown) => {
    const key = String(typed ?? "").trim();
    if (!key) return { ok: false, error: "Paste a key first." };

    // Tried before it is stored: a key with a character missing should be
    // found out here, not in the middle of the first task.
    let said = "The key works.";
    let checked = true;
    try {
      const { balanceUsd } = await new VeniceClient({ apiKey: key, retry: { retries: 1 } }).checkKey();
      if (balanceUsd !== null) said += ` USD balance: $${balanceUsd.toFixed(2)}.`;
    } catch (err) {
      if (err instanceof VeniceHttpError && err.isAuth) {
        return { ok: false, error: "Venice does not accept this key. Check that you copied all of it." };
      }
      checked = false;
      said = `Saved, but not checked. ${(err as Error).message}`;
    }

    const sealed = sealApiKey(key);
    if (!sealed) {
      return { ok: false, error: "This system cannot encrypt stored secrets. Use VENICE_API_KEY instead." };
    }
    config = { ...config, apiKeySealed: sealed };
    await saveConfig(config);
    return { ok: true, checked, text: said };
  });

  ipcMain.handle("config:forget-key", async () => {
    config = { ...config, apiKeySealed: null };
    await saveConfig(config);
  });

  // The copy buttons on code blocks. The sandboxed renderer has no clipboard
  // of its own; this takes text only, and only from our window.
  ipcMain.handle("clipboard:write", (event, text: unknown) => {
    if (event.sender !== window?.webContents) return;
    if (typeof text === "string" && text.length <= 5_000_000) clipboard.writeText(text);
  });

  ipcMain.handle("dialog:pick-folder", async () => {
    if (!window) return null;
    const result = await dialog.showOpenDialog(window, {
      properties: ["openDirectory", "createDirectory"],
      defaultPath: config.cwd || app.getPath("home"),
    });
    if (result.canceled || !result.filePaths[0]) return null;
    config = { ...config, cwd: result.filePaths[0] };
    await saveConfig(config);
    return config.cwd;
  });

  ipcMain.handle("venice:models", async () => {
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

  ipcMain.handle("session:list", async (_e, cwd: string) => Daybook.list(cwd || config.cwd));

  ipcMain.handle("session:load", async (_e, { cwd, id }: { cwd: string; id: string }) => {
    try {
      const db = await Daybook.open(cwd || config.cwd, id);
      // For showing: what venicode added for the model is not what the user typed.
      const messages = db.messages.filter((m) => m.role !== "user" || !isOnlyNote(m.content)).map((m) => (m.role === "user" ? { ...m, content: withoutNotes(m.content ?? "") } : m));
      return { ok: true, meta: db.info, messages, undoable: await db.changes.count() };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("session:delete", async (_e, id: string) => {
    if (session?.isRunning && session.sessionId === id) {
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

  ipcMain.handle("session:undo", async (_e, id: string) => {
    if (session?.isRunning) return { ok: false, error: "Wait until the task is finished, or stop it." };
    try {
      const db = await Daybook.open(config.cwd, id);
      return { ok: true, text: describeUndo(await db.undo()), undoable: await db.changes.count() };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle("session:start", async (_e, options: {
    task: string;
    demo?: boolean;
    resumeId?: string | null;
    tier?: PrivacyTier;
    model?: string;
    plan?: boolean;
    images?: { name: string; bytes: Uint8Array }[];
  }) => {
    if (!session) return { ok: false, error: "No window." };
    try {
      return await startSession(session, options);
    } catch (err) {
      // A throw here (unreadable folder, missing ridotto) must come back as an
      // answer; a rejected invoke would leave the window stuck on "working…".
      return { ok: false, error: (err as Error).message };
    }
  });

  async function startSession(session: DesktopSession, options: {
    task: string;
    demo?: boolean;
    resumeId?: string | null;
    tier?: PrivacyTier;
    model?: string;
    plan?: boolean;
    images?: { name: string; bytes: Uint8Array }[];
  }): Promise<{ ok: boolean; error?: string; sessionId?: string; model?: string; said?: string }> {
    const demo = options.demo === true;
    const cwd = demo ? await createDemoProject() : config.cwd;
    if (!cwd) return { ok: false, error: "Choose a project folder first." };

    const typed = demo ? null : splitCommand(options.task);
    const builtIn = typed?.name === "/init" ? INIT_TASK : null;
    const said = typed && builtIn === null ? expandCommand(options.task, await readOwnCommands(cwd)) : null;
    if (typed && builtIn === null && said === null) {
      return { ok: false, error: `There is no command ${typed.name} here. Your own go in .venicode/commands, one text file each.` };
    }

    // Checked here again: what a picture is gets decided by its bytes, not by the window.
    const images = demo ? [] : (options.images ?? []).map(({ name, bytes }) => asImage(String(name), new Uint8Array(bytes)));

    const apiKey = demo ? null : await resolveApiKey(config);
    // Only a tier that exists; the renderer is not trusted to send one.
    const tier = isTier(options.tier) ? options.tier : config.tier;
    let model = options.model ?? config.model;

    if (!demo) {
      if (!apiKey) {
        return { ok: false, error: "No Venice API key. Add one in settings, or run the demo." };
      }
      if (!model) {
        try {
          const models = await new VeniceClient({ apiKey }).models();
          model = pickCodingModel(models, tier, { images: images.length })?.id ?? null;
        } catch (err) {
          return { ok: false, error: (err as Error).message };
        }
      }
      if (!model) {
        return { ok: false, error: noModelMessage(tier, images.length) };
      }
    }

    const started = await session.start({
      task: demo ? DEMO_TASK : builtIn ?? said ?? options.task,
      cwd,
      model: model ?? "demo-model",
      tier,
      apiKey,
      demo,
      effort: config.effort,
      maxCostUsd: config.maxCostUsd,
      // The demo always starts clean in its own throwaway folder.
      resumeId: demo ? null : options.resumeId ?? null,
      plan: !demo && options.plan === true,
      images,
    });
    return { ...started, ...(model ? { model } : {}), ...(said !== null ? { said } : {}) };
  }

  ipcMain.handle("commands:list", async () => {
    const own = config.cwd ? (await readOwnCommands(config.cwd)).map(({ name, about }) => ({ name, about })) : [];
    return [...BUILT_IN, ...own.filter((command) => !BUILT_IN.some((b) => b.name === command.name))];
  });

  // The conversation as a file the user chooses. What tools returned stays out
  // of it, as it does in the terminal's /export.
  ipcMain.handle("session:export", async (_e, id: string) => {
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

  ipcMain.handle("session:abort", () => {
    session?.abort();
    return { ok: true };
  });

  ipcMain.handle("approval:respond", (_e, { id, decision }: { id: string; decision: ApprovalDecision }) => {
    session?.respond(id, decision);
    return { ok: true };
  });
}
