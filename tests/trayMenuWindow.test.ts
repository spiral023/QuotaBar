import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrayMenuModel } from "../src/main/menu";
import { TrayMenuWindow } from "../src/main/trayMenuWindow";

const ipc = new EventEmitter();
const area = { x: 0, y: 0, width: 1400, height: 900 };
const anchor = { x: 1200, y: 900, width: 24, height: 24 };
const windows: Popup[] = [];
class Popup extends EventEmitter {
  webContents = Object.assign(new EventEmitter(), { send: vi.fn() });
  visible = false;
  destroyed = false;
  bounds = area;
  constructor() { super(); windows.push(this); }
  isDestroyed() { return this.destroyed; }
  isVisible() { return this.visible; }
  loadFile = vi.fn(async () => {});
  focus = vi.fn();
  getBounds() { return this.bounds; }
  setBounds(bounds: typeof area) { this.bounds = bounds; }
  show() { this.visible = true; this.emit("show"); }
  hide() { this.visible = false; this.emit("hide"); }
  destroy() { this.destroyed = true; this.emit("closed"); }
  ready(height = 450) {
    const revision = this.webContents.send.mock.calls.at(-1)?.[1].revision;
    ipc.emit("tray:ready", { sender: this.webContents }, { height, revision });
  }
}

vi.mock("electron", () => ({
  get BrowserWindow() { return Popup; },
  screen: { getDisplayNearestPoint: () => ({ workArea: area }) },
}));
vi.mock("../src/main/rendererSecurity", () => ({
  hardenRendererWindow: vi.fn(), get rendererIpc() { return ipc; },
}));

const refresh = vi.fn();
const menu: TrayMenuModel = { providers: [], buttons: [], updated: "", actions: new Map([["refresh", refresh]]) };
const fallback = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  windows.length = 0;
  ipc.removeAllListeners();
  vi.clearAllMocks();
});
afterEach(() => { vi.useRealTimers(); });

describe("reusable tray popup", () => {
  it("preloads invisibly, reuses the renderer and ignores late replies and hidden commands", async () => {
    const popup = new TrayMenuWindow(fallback);
    await popup.prepare(menu);
    const [win] = windows;
    win.ready();
    expect(win.visible).toBe(false);
    await popup.show(menu, anchor);
    win.ready();
    expect(win.visible).toBe(true);
    win.emit("blur");
    win.ready();
    ipc.emit("tray:command", { sender: win.webContents }, "refresh");
    expect(win.visible).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    const old = win.webContents.send.mock.calls.at(-1)![1].revision;
    await popup.show(menu, { ...anchor, x: 350 });
    ipc.emit("tray:ready", { sender: win.webContents }, { height: 220, revision: old });
    expect(win.visible).toBe(false);
    win.ready();
    expect(win.visible).toBe(true);
    expect(win.bounds).toMatchObject({ x: 157, height: 450 });
    ipc.emit("tray:command", { sender: win.webContents }, "refresh");
    expect(refresh).toHaveBeenCalledOnce();
    expect(win.visible).toBe(false);
    expect(windows).toHaveLength(1);
    expect(win.loadFile).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4000);
    expect(fallback).not.toHaveBeenCalled();
  });

  it("keeps background crashes silent and falls back once on a stalled opening", async () => {
    const popup = new TrayMenuWindow(fallback);
    await popup.prepare(menu);
    windows[0].webContents.emit("render-process-gone");
    expect(fallback).not.toHaveBeenCalled();
    await popup.show(menu, anchor);
    await vi.advanceTimersByTimeAsync(3500);
    expect(windows[1].destroyed).toBe(true);
    expect(fallback).toHaveBeenCalledOnce();
    await popup.show(menu, anchor);
    windows[2].ready();
    expect(windows[2].visible).toBe(true);
  });

  it("applies new actions without replacing identical content and remeasures changes", async () => {
    const popup = new TrayMenuWindow(fallback);
    await popup.show(menu, anchor);
    const [win] = windows;
    win.ready();
    const startup = vi.fn();
    const updated: TrayMenuModel = { ...menu, actions: new Map([["startup", startup]]) };
    popup.update(updated);
    expect(win.webContents.send).toHaveBeenCalledOnce();
    ipc.emit("tray:command", { sender: win.webContents }, "startup");
    expect(startup).toHaveBeenCalledOnce();
    expect(win.visible).toBe(true);
    popup.update({ ...updated, updated: "14:00" });
    expect(win.webContents.send).toHaveBeenCalledTimes(2);
    win.ready(520);
    expect(win.bounds.height).toBe(520);
    ipc.emit("tray:dismiss", { sender: win.webContents });
    expect(win.visible).toBe(false);
  });
});
