import path from "node:path";
import { isDeepStrictEqual } from "node:util";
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
  private loaded = false;
  private revision = 0;
  private timeout?: ReturnType<typeof setTimeout>;

  constructor(private readonly fallback: () => void) {
    rendererIpc.on("tray:ready", (event, { height, revision }: { height: number; revision: number }) => {
      const win = this.window;
      if (!win || win.isDestroyed() || win.webContents !== event.sender || !this.anchor || revision !== this.revision) return;
      const area = screen.getDisplayNearestPoint(this.anchor).workArea;
      const bounds = menuBounds(area, this.anchor, height);
      const current = win.getBounds();
      if (current.height !== bounds.height || current.width !== bounds.width
        || current.x !== bounds.x || current.y !== bounds.y) win.setBounds(bounds);
      clearTimeout(this.timeout);
      if (win.isVisible()) return;
      win.show();
      win.focus();
    });
    rendererIpc.on("tray:dismiss", event => {
      const win = this.window;
      if (win && !win.isDestroyed() && win.webContents === event.sender && win.isVisible()) this.hide(win);
    });
    rendererIpc.on("tray:command", (event, id: TrayCommand) => {
      const win = this.window;
      if (!win || win.isDestroyed() || win.webContents !== event.sender || !win.isVisible()) return;
      const run = this.model?.actions.get(id);
      if (!run) return;
      if (id !== "startup") this.hide(win);
      run();
    });
  }

  isVisible(): boolean {
    return !!this.window && !this.window.isDestroyed() && this.window.isVisible();
  }

  update(model: TrayMenuModel): void {
    const previous = this.model;
    this.model = model;
    if (!this.anchor || !this.loaded) return;
    // A refresh immediately after opening often produces identical content.
    // Replace callbacks without rebuilding the DOM under the user's pointer.
    if (previous?.updated === model.updated && isDeepStrictEqual(previous.buttons, model.buttons)
      && isDeepStrictEqual(previous.pin, model.pin) && isDeepStrictEqual(previous.providers, model.providers)) return;
    this.render(false);
  }

  private render(opening: boolean): void {
    const win = this.window;
    if (!win || win.isDestroyed() || !this.model) return;
    // Keep callbacks and identities in the main process. Ignore measurements
    // from an earlier opening or a superseded render.
    const { providers, buttons, updated, pin } = this.model;
    win.webContents.send("tray:state", { providers, buttons, updated, ...(pin && { pin }), opening, revision: ++this.revision });
  }

  private hide(win: BrowserWindow): void {
    if (this.window !== win || win.isDestroyed()) return;
    this.anchor = null;
    clearTimeout(this.timeout);
    if (win.isVisible()) win.hide();
  }

  private fail(win: BrowserWindow): void {
    if (this.window !== win || win.isDestroyed()) return;
    const requested = this.anchor !== null;
    win.destroy();
    if (requested) this.fallback();
  }

  /** Load once without stealing focus. A failed preload must never pop up a menu. */
  async prepare(model: TrayMenuModel): Promise<void> {
    if (this.window && !this.window.isDestroyed()) return;
    this.model = model;
    const win = new BrowserWindow({
      width: 411, height: 672,
      frame: false, show: false, skipTaskbar: true, alwaysOnTop: true,
      resizable: false, maximizable: false, minimizable: false, fullscreenable: false,
      backgroundColor: "#0d1015",
      webPreferences: {
        nodeIntegration: false, contextIsolation: true, sandbox: true,
        preload: path.join(__dirname, "preload.js"),
      },
    });
    this.window = win;
    this.loaded = false;
    const file = path.join(__dirname, "../../src/renderer/tray.html");
    win.once("closed", () => {
      if (this.window !== win) return;
      clearTimeout(this.timeout);
      this.window = null;
      this.anchor = null;
      this.loaded = false;
    });
    win.on("blur", () => this.hide(win));
    const fail = () => this.fail(win);
    win.webContents.once("render-process-gone", fail);
    win.webContents.once("preload-error", fail);
    try {
      hardenRendererWindow(win, file, "tray");
      await win.loadFile(file);
      if (this.window !== win || win.isDestroyed()) return;
      this.loaded = true;
      this.render(true);
    } catch { fail(); }
  }

  async show(model: TrayMenuModel, anchor: Rectangle): Promise<void> {
    this.model = model;
    this.anchor = anchor;
    const loading = this.prepare(model);
    const win = this.window;
    if (!win) return loading;
    try {
      if (!win.isVisible()) {
        clearTimeout(this.timeout);
        this.timeout = setTimeout(() => this.fail(win), 3500);
        // Layout can change when moving to a narrower display.
        const area = screen.getDisplayNearestPoint(anchor).workArea;
        if (win.getBounds().width !== Math.min(area.width, 411)) win.setBounds(menuBounds(area, anchor));
      }
      if (this.loaded) this.render(!win.isVisible());
      if (win.isVisible()) win.focus();
    } catch { this.fail(win); }
    await loading;
  }
}
