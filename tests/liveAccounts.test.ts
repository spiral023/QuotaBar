import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultSettings } from "../src/config/settings";
import { bindAccount, loginBinding, type AccountReading } from "../src/providers/linkedAccounts";
import type { UsageSnapshot } from "../src/providers/types";
import { LiveAccounts } from "../src/main/liveAccounts";
import { validIpcArguments } from "../src/shared/ipcContract";

const settings = { ...defaultSettings, additionalAccounts: true };
const at = new Date().toISOString();
const primary = (accountId: string): UsageSnapshot => ({
  provider: "codex", status: "ok", updatedAt: at, identity: { email: "work@example.invalid", accountId },
  windows: [{ name: "weekly", usedPercent: 33 }],
});
const secondary = (accountId: string) => bindAccount({
  id: "20000000-0000-4000-8000-000000000001", provider: "codex", label: "Codex · Account 2",
  status: "ok", measuredAt: Date.parse(at), metrics: ["5h 10.0% used", "Week 28.0% used"],
}, loginBinding("codex", primary(accountId).identity));

describe("device-local aliases and one specific pinned account", () => {
  let directory: string;
  let file: string;
  let rows: AccountReading[];
  const read = vi.fn(async () => rows);
  const onChange = vi.fn();
  async function load(config = settings) {
    const accounts = new LiveAccounts(read, onChange, file);
    await accounts.start(config);
    return accounts;
  }
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "quotabar-live-accounts-"));
    file = path.join(directory, "live-accounts.json");
    rows = [secondary("workspace-b")];
    vi.clearAllMocks();
  });
  afterEach(async () => { await fs.rm(directory, { recursive: true, force: true }); });

  it("writes only on edit and restores the correct login across restarts and role changes", async () => {
    const accounts = await load();
    const first = primary("workspace-a");
    await accounts.update([first]);
    expect(read).not.toHaveBeenCalled();
    const [row] = await accounts.additional(settings);
    expect(await fs.readdir(directory)).toEqual([]);
    const handle = row.liveAccount!.handle;
    expect(await accounts.edit({ handle, pinned: true, alias: "  Office  " })).toBe(true);
    expect(accounts.pin).toMatchObject({ label: "Codex · Office", source: "Additional CLI", metrics: row.metrics });
    const data = await fs.readFile(file, "utf8");
    for (const raw of ["workspace-b", "work@example.invalid", handle, row.id!, "28.0%"]) expect(data).not.toContain(raw);
    expect(JSON.stringify(row)).not.toContain(loginBinding("codex", primary("workspace-b").identity));
    const reopened = await load();
    await reopened.update([primary("workspace-b")]);
    expect(reopened.pin).toMatchObject({ label: "Codex · Office", source: "Primary CLI", metrics: ["Week 33.0% used"] });
    expect(reopened.primary(primary("workspace-b"))).toMatchObject({ alias: "Office", pinned: true });
    expect(reopened.primary(first)?.alias).toBeUndefined();
    expect(await reopened.edit({ handle, pinned: false })).toBe(false);
    expect(await reopened.edit({ clearPin: true })).toBe(true);
    expect((await load()).pin).toBeNull();
  });

  it("shows a known cooldown after restart without offering an unverified login for editing", async () => {
    const accounts = await load();
    const [row] = await accounts.additional(settings);
    await accounts.edit({ handle: row.liveAccount!.handle, pinned: true, alias: "Office" });
    const retryAt = Date.now() + 90000;
    rows = [bindAccount({ ...rows[0], status: "limited", metrics: [], measuredAt: undefined, retryAt },
      loginBinding("codex", primary("workspace-b").identity))];
    const restarted = await load();
    await restarted.update([primary("workspace-a")]);
    expect(restarted.pin).toMatchObject({ label: "Codex · Office", source: "Additional CLI",
      status: "Rate limited", metrics: [], retryAt });
    expect((await restarted.additional(settings))[0].liveAccount).toBeUndefined();
    expect(await restarted.edit({ clearPin: true })).toBe(true);
  });

  it("never substitutes another workspace or login and blocks writes from retired handles", async () => {
    const accounts = await load();
    await accounts.update([primary("workspace-a")]);
    const old = accounts.primary(primary("workspace-a"))!;
    expect(await accounts.edit({ handle: old.handle, pinned: true, alias: "Personal" })).toBe(true);
    await accounts.update([primary("workspace-c")]);
    expect(accounts.pin).toMatchObject({ status: "Unavailable", metrics: [] });
    expect(accounts.primary(primary("workspace-c"))).toMatchObject({ pinned: false });
    expect(await accounts.edit({ handle: old.handle, pinned: true, alias: "Old" })).toBe(false);
    expect(accounts.primary({ ...primary("a"), identity: undefined })).toBeUndefined();
    expect(loginBinding("codex", { accountId: "team", email: "a@example.invalid" }))
      .not.toBe(loginBinding("codex", { accountId: "team", email: "b@example.invalid" }));
  });

  it("masks names without deleting them and does not poll after the linked provider is disabled", async () => {
    const accounts = await load();
    const [row] = await accounts.additional(settings);
    const handle = row.liveAccount!.handle;
    await accounts.edit({ handle, pinned: true, alias: "Private" });
    const masked = { ...settings, anonymizeAccounts: true };
    await accounts.configure(masked);
    expect(JSON.stringify([accounts.pin, await accounts.additional(masked)])).not.toContain("Private");
    expect(await accounts.edit({ handle, alias: "New", pinned: true })).toBe(false);
    read.mockClear();
    await accounts.configure({ ...masked, additionalAccounts: false });
    await accounts.update([primary("other")]);
    expect(read).not.toHaveBeenCalled();
    expect(accounts.pin).toMatchObject({ status: "Unavailable", metrics: [] });
    await accounts.configure(settings);
    expect(accounts.pin?.label).toBe("Codex · Private");
  });

  it("hides aliases immediately while the new privacy settings are still loading", async () => {
    const accounts = await load();
    const [row] = await accounts.additional(settings);
    await accounts.edit({ handle: row.liveAccount!.handle, pinned: true, alias: "Private" });
    let finish!: (value: AccountReading[]) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = accounts.configure({ ...settings, anonymizeAccounts: true });
    expect(accounts.pin?.label).toBe("Codex");
    expect(onChange.mock.lastCall?.[0]?.label).toBe("Codex");
    finish(rows);
    await pending;
    expect(accounts.pin?.label).toBe("Codex");
    expect(await accounts.edit({ clearPin: true })).toBe(true);
  });

  it("shares a simultaneous full read while giving every caller the complete account list", async () => {
    const accounts = await load();
    const responses = await Promise.all(Array.from({ length: 10 }, () => accounts.additional({ ...settings })));
    expect(responses.map(response => response.length)).toEqual(Array(10).fill(1));
    expect(new Set(responses.map(response => response[0].liveAccount!.handle)).size).toBe(1);
    expect(read).toHaveBeenCalledTimes(1);
    await accounts.additional(settings);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("does not share a pending response across privacy or login changes", async () => {
    const accounts = await load();
    let finish!: (value: AccountReading[]) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = accounts.additional(settings);
    const hidden = { ...settings, anonymizeAccounts: true };
    await accounts.configure(hidden);
    const fresh = accounts.additional(hidden);
    finish(rows);
    expect(await pending).toEqual([]);
    expect(await fresh).toHaveLength(1);
    expect(read).toHaveBeenCalledTimes(2);
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const previous = accounts.additional(hidden);
    await accounts.update([primary("different-login")]);
    const next = accounts.additional(hidden);
    finish(rows);
    expect(await previous).toEqual([]);
    expect(await next).toHaveLength(1);
  });

  it("keeps the refreshed pin when a different manual response arrives late", async () => {
    const accounts = await load();
    const [first] = rows;
    const second = bindAccount({ ...first, id: "20000000-0000-4000-8000-000000000002" },
      loginBinding("codex", primary("workspace-c").identity));
    rows = [first, second];
    const [pin] = await accounts.additional(settings);
    const handle = pin.liveAccount!.handle;
    await accounts.edit({ handle, pinned: true, alias: "Studio" });
    let finish!: (value: AccountReading[]) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = accounts.additional(settings, second.id);
    const refreshed = bindAccount({ ...first, metrics: ["Week 50.0% used"], status: "limited" },
      loginBinding("codex", primary("workspace-b").identity));
    rows = [refreshed, second];
    await accounts.additional(settings, first.id);
    finish([first, second]);
    await pending;
    expect(accounts.pin).toMatchObject({ status: "Rate limited", metrics: refreshed.metrics });
    expect(await accounts.edit({ handle, pinned: false, alias: " " })).toBe(true);
    expect(accounts.pin).toBeNull();
    expect((await accounts.additional(settings))[0].liveAccount?.alias).toBeUndefined();
  });

  it("retires the editor handle when the background check loses the login", async () => {
    const accounts = await load();
    const [row] = await accounts.additional(settings);
    const handle = row.liveAccount!.handle;
    await accounts.edit({ handle, pinned: true });
    rows = [];
    await accounts.update([]);
    expect(accounts.pin?.status).toBe("Unavailable");
    expect(await accounts.edit({ handle, pinned: true, alias: "Old" })).toBe(false);
    expect(accounts.pin?.metrics).toEqual([]);
  });

  it("does not restore old accounts after a full refresh or provider opt-out", async () => {
    const accounts = await load();
    const [row] = await accounts.additional(settings);
    const handle = row.liveAccount!.handle;
    let finish!: (value: AccountReading[]) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = accounts.additional(settings, row.id);
    read.mockResolvedValueOnce([]);
    await accounts.additional(settings);
    finish(rows);
    expect(await pending).toEqual([]);
    expect(await accounts.edit({ handle, pinned: true })).toBe(false);
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const old = accounts.additional(settings);
    await accounts.configure({ ...settings, additionalAccounts: false });
    finish(rows);
    expect(await old).toEqual([]);
  });

  it("ignores an outdated background response after a different account was pinned", async () => {
    const accounts = await load();
    await accounts.update([primary("a")]);
    const [row] = await accounts.additional(settings);
    await accounts.edit({ handle: row.liveAccount!.handle, pinned: true });
    let finish!: (value: AccountReading[]) => void;
    read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = accounts.update([primary("a")]);
    const handle = accounts.primary(primary("a"))!.handle;
    await accounts.edit({ handle, pinned: true, alias: "Main" });
    finish(rows);
    await pending;
    expect(accounts.pin).toMatchObject({ source: "Primary CLI", label: "Codex · Main" });
  });

  it("does not overwrite damaged preferences or enable edits for unverified readings", async () => {
    await fs.writeFile(file, "{broken");
    const accounts = await load();
    await accounts.update([primary("first")]);
    const handle = accounts.primary(primary("first"))!.handle;
    expect(await accounts.edit({ handle, pinned: true })).toBe(false);
    expect(await fs.readFile(file, "utf8")).toBe("{broken");
    const invalid = JSON.stringify({ aliases: { invalid: "label" }, pin: "unknown" });
    await fs.writeFile(file, invalid);
    expect(await accounts.edit({ clearPin: true })).toBe(false);
    expect(await fs.readFile(file, "utf8")).toBe(invalid);
    rows = [{ provider: "claude", label: "Claude", status: "unavailable", metrics: [] }];
    expect((await accounts.additional(settings))[0].liveAccount).toBeUndefined();
  });

  it("allows only opaque handles, bounded names and a dedicated unpin command", () => {
    const handle = "10000000-0000-4000-8000-000000000003";
    for (const alias of ["Office", "Österreich", ""]) {
      expect(validIpcArguments("accounts:edit", [{ handle, alias, pinned: true }])).toBe(true);
    }
    for (const invalid of [{ handle, alias: "x".repeat(33), pinned: true }, { handle, alias: "a\nb", pinned: true },
      { handle, pinned: 1 }, { handle: "a@example.invalid", pinned: true }, { clearPin: true, handle }, {}]) {
      expect(validIpcArguments("accounts:edit", [invalid])).toBe(false);
    }
  });
});
