import { contextBridge, ipcRenderer } from "electron";

/**
 * The only surface the renderer gets. No node, no fs, no network —
 * everything goes through these named channels.
 */
const api = {
  /** Only to lay the window out: macOS draws its buttons inside the title bar. */
  platform: process.platform,
  getConfig: () => ipcRenderer.invoke("config:get"),
  copyText: (text: string) => ipcRenderer.invoke("clipboard:write", text),
  setConfig: (patch: unknown) => ipcRenderer.invoke("config:set", patch),
  setApiKey: (key: string) => ipcRenderer.invoke("config:set-key", key),
  forgetApiKey: () => ipcRenderer.invoke("config:forget-key"),
  pickFolder: () => ipcRenderer.invoke("dialog:pick-folder"),
  recentFolders: () => ipcRenderer.invoke("folders:recent"),
  openRecentFolder: (path: string) => ipcRenderer.invoke("folders:open", path),
  forgetRecentFolder: (path: string) => ipcRenderer.invoke("folders:forget", path),
  /** Project files whose name or path holds `typed`. Names only. */
  matchFiles: (typed: string) => ipcRenderer.invoke("files:match", typed),

  listModels: () => ipcRenderer.invoke("venice:models"),
  listSessions: (cwd: string) => ipcRenderer.invoke("session:list", cwd),
  loadSession: (cwd: string, id: string) => ipcRenderer.invoke("session:load", { cwd, id }),
  renameSession: (id: string, title: string) => ipcRenderer.invoke("session:rename", { id, title }),
  /** A copy of the session that ends just before the user's `nth` message, which reads `text`. */
  forkSession: (id: string, nth: number, text: string) => ipcRenderer.invoke("session:fork", { id, nth, text }),

  deleteSession: (id: string) => ipcRenderer.invoke("session:delete", id),
  undo: (id: string) => ipcRenderer.invoke("session:undo", id),
  exportSession: (id: string) => ipcRenderer.invoke("session:export", id),

  listCommands: () => ipcRenderer.invoke("commands:list"),
  start: (options: unknown) => ipcRenderer.invoke("session:start", options),
  /** Where a task stands; with `settled`, once one that is starting has started or failed. */
  sessionState: (settled: boolean) => ipcRenderer.invoke("session:state", settled),
  abort: () => ipcRenderer.invoke("session:abort"),
  respondApproval: (id: string, decision: string) =>
    ipcRenderer.invoke("approval:respond", { id, decision }),

  onEvent: (fn: (event: unknown) => void) => {
    const listener = (_e: unknown, payload: unknown) => fn(payload);
    ipcRenderer.on("agent:event", listener);
    return () => ipcRenderer.removeListener("agent:event", listener);
  },
  onApproval: (fn: (req: unknown) => void) => {
    const listener = (_e: unknown, payload: unknown) => fn(payload);
    ipcRenderer.on("approval:request", listener);
    return () => ipcRenderer.removeListener("approval:request", listener);
  },
  onFinished: (fn: (result: unknown) => void) => {
    const listener = (_e: unknown, payload: unknown) => fn(payload);
    ipcRenderer.on("agent:finished", listener);
    return () => ipcRenderer.removeListener("agent:finished", listener);
  },
  onError: (fn: (err: unknown) => void) => {
    const listener = (_e: unknown, payload: unknown) => fn(payload);
    ipcRenderer.on("agent:error", listener);
    return () => ipcRenderer.removeListener("agent:error", listener);
  },
  onNotice: (fn: (notice: unknown) => void) => {
    const listener = (_e: unknown, payload: unknown) => fn(payload);
    ipcRenderer.on("app:notice", listener);
    return () => ipcRenderer.removeListener("app:notice", listener);
  },
  onMcpError: (fn: (failure: unknown) => void) => {
    const listener = (_e: unknown, payload: unknown) => fn(payload);
    ipcRenderer.on("mcp:error", listener);
    return () => ipcRenderer.removeListener("mcp:error", listener);
  },
};

contextBridge.exposeInMainWorld("venicode", api);

export type VenicodeApi = typeof api;
