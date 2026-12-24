import type { MenuItemConstructorOptions } from "electron";

/**
 * The app's own menu, in place of Electron's default one.
 *
 * The default View menu has Reload and the developer tools. Reloading throws
 * away what the window knows about a running task, and neither is of use to
 * someone using the app, so they are only there when it runs from source.
 */
export function menuTemplate(opts: { mac: boolean; fromSource: boolean }): MenuItemConstructorOptions[] {
  const view: MenuItemConstructorOptions[] = [
    { role: "resetZoom" },
    { role: "zoomIn" },
    { role: "zoomOut" },
    { type: "separator" },
    { role: "togglefullscreen" },
    ...(opts.fromSource ? ([{ type: "separator" }, { role: "reload" }, { role: "toggleDevTools" }] as const) : []),
  ];
  return [
    ...(opts.mac ? ([{ role: "appMenu" }] as const) : []),
    { role: "fileMenu" },
    { role: "editMenu" },
    { label: "View", submenu: view },
    { role: "windowMenu" },
  ];
}
