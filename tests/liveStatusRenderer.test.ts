import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServiceReading } from "../src/providers/serviceStatus";

const source = fs.readFileSync(path.resolve("src/renderer/tabs/live-details.js"), "utf8");

function display() {
  const panel = { hidden: false };
  const slot = { dataset: { serviceFor: "codex" }, hidden: true, contains: () => false, textContent: "", innerHTML: "" };
  const document = { getElementById: () => panel, querySelectorAll: () => [slot], hidden: false, addEventListener: vi.fn() };
  const invoke = vi.fn<() => Promise<ServiceReading[]>>();
  const settings = { serviceStatusEnabled: false };
  const QB = { settings, windowVisible: true, ipc: { invoke },
    esc: (value: string) => value.replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;") };
  const context = vm.createContext({ Date, setTimeout, clearTimeout, QB, document });
  vm.runInContext(source, context);
  const refresh = vm.runInContext("QB.liveDetails.refreshStatus", context) as () => Promise<void>;
  return { settings, invoke, panel, document, QB, slot, refresh };
}

afterEach(() => vi.useRealTimers());

describe("public status in Live", () => {
  it("uses the age of an already cached reading on re-open and waits while hidden", async () => {
    vi.useFakeTimers();
    const ui = display();
    await ui.refresh();
    expect(ui.invoke).not.toHaveBeenCalled();
    ui.settings.serviceStatusEnabled = true;
    ui.invoke.mockResolvedValueOnce([{ provider: "codex", state: "operational", checkedAt: Date.now() - 299000 }])
      .mockImplementation(async () => [{ provider: "codex", state: "maintenance", checkedAt: Date.now() }]);
    await ui.refresh();
    expect(ui.slot.hidden).toBe(false);
    expect(ui.slot.innerHTML).toContain("Operational");
    await vi.advanceTimersByTimeAsync(999);
    expect(ui.invoke).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(ui.invoke).toHaveBeenCalledTimes(2);
    expect(ui.slot.innerHTML).toContain("Maintenance");
    ui.QB.windowVisible = false;
    await vi.advanceTimersByTimeAsync(310000);
    ui.QB.windowVisible = true;
    ui.panel.hidden = true;
    await ui.refresh();
    ui.panel.hidden = false;
    ui.document.hidden = true;
    await ui.refresh();
    expect(ui.invoke).toHaveBeenCalledTimes(2);
    ui.document.hidden = false;
    await ui.refresh();
    expect(ui.invoke).toHaveBeenCalledTimes(3);
  });

  it("rejects late replies after opt-out and never renders untrusted markup from an incident", async () => {
    vi.useFakeTimers();
    const ui = display();
    let finish!: (rows: ServiceReading[]) => void;
    ui.settings.serviceStatusEnabled = true;
    ui.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const first = ui.refresh();
    await ui.refresh();
    expect(ui.invoke).toHaveBeenCalledTimes(1);
    expect(ui.slot.innerHTML).toContain("Checking");
    ui.settings.serviceStatusEnabled = false;
    await ui.refresh();
    expect(ui.slot.hidden).toBe(true);
    ui.settings.serviceStatusEnabled = true;
    ui.invoke.mockResolvedValueOnce([{ provider: "codex", state: "incident", title: "<b>Busy</b>",
      component: "CLI", checkedAt: Date.now(), reportedAt: Date.now() - 15000 }]);
    await ui.refresh();
    finish([{ provider: "codex", state: "operational", checkedAt: Date.now() }]);
    await first;
    expect(ui.slot.innerHTML).toContain("Incident");
    expect(ui.slot.innerHTML).toContain("Updated");
    expect(ui.slot.innerHTML).toContain("Checked");
    expect(ui.slot.innerHTML).toContain("&lt;b&gt;Busy");
    expect(ui.slot.innerHTML).not.toContain("<b>");
    expect(ui.slot.innerHTML).not.toContain("Operational");
    ui.invoke.mockRejectedValueOnce(new Error("offline"));
    await vi.advanceTimersByTimeAsync(300000);
    expect(ui.slot.innerHTML).toContain("Status unavailable");
    expect(ui.slot.innerHTML).toContain("unconfirmed");
    expect(ui.slot.innerHTML).not.toContain("Incident");
  });
});
