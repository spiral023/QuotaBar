import path from "node:path";
import { BrowserWindow, screen, type Rectangle } from "electron";
import type { TrayCommand } from "../shared/ipcContract";
import type { TrayMenuModel } from "./menu";
import { hardenRendererWindow, rendererIpc } from "./rendererSecurity";

export function menuBounds(area: Rectangle, anchor: Rectangle, contentHeight = 672): Rectangle {
  const width = Math.min(411, area.width);
  const height = Math.min(Math.max(180, contentHeight), 672, area.height);
  const centerX = anchor.x + anchor.width / 2;
  const above = anchor.y - height - 8;
  const below = anchor.y + anchor.height + 8;
  const targetY = above >= area.y || below + height > area.y + area.height ? above : below;
  return {
    width, height,
    x: Math.max(area.x, Math.min(Math.round(centerX - width / 2), area.x + area.width - width)),
    y: Math.max(area.y, Math.min(targetY, area.y + area.height - height)),
  };
}

export class TrayMenuWindow {
  private window: BrowserWindow | null = null;
  private anchor: Rectangle | null = null;
  private model: TrayMenuModel | null = null;

  constructor(private readonly fallback: () => void) {
    rendererIpc.on("tray:ready", (event, height: number) => {
      const win = this.window;
      if (!win || win.isDestroyed() || win.webContents !== event.sender || !this.anchor) return;
      const area = screen.getDisplayNearestPoint(this.anchor).workArea;
      const bounds = menuBounds(area, this.anchor, height);
      if (win.getBounds().height !== bounds.height) win.setBounds(bounds);
      if (win.isVisible()) return;
      win.show();
      win.focus();
    });
    rendererIpc.on("tray:command", (event, id: TrayCommand) => {
      const win = this.window;
      if (!win || win.isDestroyed() || win.webContents !== event.sender || !win.isVisible()) return;
      const run = this.model?.actions.get(id);
      if (!run) return;
      if (id !== "startup") win.close();
      run();
    });
  }

  update(model: TrayMenuModel): void {
    this.model = model;
    const win = this.window;
    if (win && !win.isDestroyed()) {
      // Send only the fields displayed in the menu. Keep snapshots, identities and
      // privileged callbacks in the main process.
      win.webContents.send("tray:state", { providers: model.providers, buttons: model.buttons, updated: model.updated });
    }
  }

  async show(model: TrayMenuModel, anchor: Rectangle): Promise<void> {
    this.model = model;
    if (this.window && !this.window.isDestroyed()) {
      this.update(model);
      if (this.window.isVisible()) this.window.focus();
      return;
    }
    this.anchor = anchor;
    const display = screen.getDisplayNearestPoint(anchor);
    const win = new BrowserWindow({
      ...menuBounds(display.workArea, anchor),
      frame: false, show: false, skipTaskbar: true, alwaysOnTop: true,
      resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      backgroundColor: "#0d1015",
      webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: true,
        preload: path.join(__dirname, "preload.js"),
      },
    });
    this.window = win;
    const file = path.join(__dirname, "../../src/renderer/tray.html");
    hardenRendererWindow(win, file, "tray");
    win.once("closed", () => { if (this.window === win) this.window = null; });
    win.on("blur", () => { if (!win.isDestroyed()) win.close(); });
    const fail = () => {
      if (this.window !== win || win.isDestroyed()) return;
      win.destroy();
      this.fallback();
    };
    win.webContents.once("render-process-gone", fail);
    win.webContents.once("preload-error", fail);
    const timeout = setTimeout(() => {
      if (!win.isDestroyed() && !win.isVisible()) fail();
    }, 3500);
    win.once("show", () => clearTimeout(timeout));
    win.once("closed", () => clearTimeout(timeout));
    try {
      await win.loadFile(file);
      if (win.isDestroyed()) return;
      this.update(this.model);
    } catch { fail(); }
  }
}
