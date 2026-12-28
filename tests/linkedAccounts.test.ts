import { afterEach, describe, expect, it, vi } from "vitest";
import { RateLimitError } from "../src/shared/errors";
import { defaultSettings } from "../src/config/settings";
import { sanitizeImportedSettings } from "../src/portable/archiveManifest";
import { LinkedAccounts, balanceMetrics, bindingFor, loginBinding } from "../src/providers/linkedAccounts";
import { validIpcArguments } from "../src/shared/ipcContract";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), claude: vi.fn(), codex: vi.fn(), candidates: vi.fn() }));
vi.mock("../src/main/httpClient", () => ({ httpFetch: mocks.fetch }));
vi.mock("../src/auth/codexAuth", async importOriginal => ({
  ...await importOriginal<typeof import("../src/auth/codexAuth")>(),
  readCodexCandidates: mocks.candidates,
}));
vi.mock("../src/config/paths", async importOriginal => ({
  ...await importOriginal<typeof import("../src/config/paths")>(),
  getClaudeCredentialPaths: () => ["primary", "second", "copy"],
}));
vi.mock("../src/auth/claudeAuth", () => ({
  loadClaudeCredentials: async () => ({ sourcePath: "primary", accessToken: "fixture-primary" }),
  readClaudeCredentialsFile: async () => ({ accessToken: "fixture-secondary" }),
  isClaudeTokenExpired: () => false,
}));
vi.mock("../src/providers/claude", () => ({ readClaudeAccount: mocks.claude, parseRetryAfterMs: () => 60000 }));
vi.mock("../src/providers/codex", () => ({ readCodexAccount: mocks.codex }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe("additional account readings", () => {
  it("does not use accounts by default or carry opt-in across machines", async () => {
    expect(await new LinkedAccounts().read(defaultSettings, [])).toEqual([]);
    expect(mocks.candidates).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(sanitizeImportedSettings({ additionalAccounts: true, openRouterEnabled: true, deepSeekEnabled: true }, "fixture"))
      .toMatchObject({ additionalAccounts: false, openRouterEnabled: false, deepSeekEnabled: false });
    expect(validIpcArguments("accounts:get", [{ path: "custom" }])).toBe(false);
  });

  it("deduplicates primary and copied credentials and isolates a failed login", async () => {
    const primary = { credentials: { accountId: "first", accessToken: "fixture-1" } };
    const additional = { credentials: { accountId: "second", accessToken: "fixture-2" } };
    mocks.candidates.mockResolvedValue([primary, additional, additional, primary]);
    mocks.claude.mockRejectedValue(new Error("private provider failure"));
    mocks.codex.mockResolvedValue({ status: "ok", identity: { email: "private@example.invalid", accountId: "second" },
      windows: [{ name: "weekly", usedPercent: 51.2 }, { name: "credits", usedPercent: 0 }] });
    const reader = new LinkedAccounts();
    const settings = { ...defaultSettings, additionalAccounts: true, anonymizeAccounts: true };
    const [a,b] = await Promise.all([reader.read(settings, []), reader.read(settings, [])]);
    expect(a).toEqual(b);
    expect(a).toMatchObject([
      { provider: "claude", label: "Claude · Account 2", status: "unavailable", metrics: [] },
      { provider: "codex", label: "Codex · Account 2", status: "ok", metrics: ["Week 51.2% used"] },
    ]);
    expect(mocks.codex.mock.calls.length).toBe(1);
    expect(mocks.claude.mock.calls.length).toBe(1);
    const plain = await reader.read({ ...settings, anonymizeAccounts: false }, []);
    expect(plain[1].label).toContain("private@example.invalid");
  });

  it("separates users in the same workspace and refreshes only the pinned login", async () => {
    const people = ["first", "second", "SECOND", "third"].map((user, i) => ({
      credentials: { accountId: "team", email: user + "@example.invalid", accessToken: "fixture-" + i },
    }));
    mocks.candidates.mockResolvedValue(people);
    mocks.codex.mockImplementation(async ({ accountId, email }) => ({
      status: "ok", identity: { accountId, email }, windows: [{ name: "weekly", usedPercent: 18 }],
    }));
    const settings = { ...defaultSettings, additionalAccounts: true, anonymizeAccounts: true };
    const key = loginBinding("codex", people[1].credentials)!;
    const reader = new LinkedAccounts();
    const pinned = await reader.read(settings, [], undefined, key);
    expect(mocks.claude).not.toHaveBeenCalled();
    expect(mocks.codex).toHaveBeenCalledTimes(1);
    expect(pinned).toHaveLength(1);
    expect(bindingFor(pinned[0])).toBe(key);
    expect(JSON.stringify(pinned)).not.toContain(key);
    expect(JSON.stringify(pinned)).not.toContain("@example.invalid");
    mocks.claude.mockRejectedValue(new Error("offline"));
    const full = (await reader.read(settings, [])).filter(row => row.provider === "codex");
    expect(full).toHaveLength(2);
    expect(bindingFor(full[0])).not.toBe(bindingFor(full[1]));
    expect(mocks.codex).toHaveBeenCalledTimes(2);
  });

  it("keeps a known pin and its cooldown when the very first reading is rate limited", async () => {
    vi.useFakeTimers();
    const people = ["first", "second"].map(accountId => ({
      credentials: { accountId, accessToken: "fixture-" + accountId },
    }));
    mocks.candidates.mockResolvedValue(people);
    mocks.codex.mockRejectedValueOnce(new RateLimitError(90000))
      .mockResolvedValueOnce({ status: "ok", windows: [{ name: "weekly", usedPercent: 12 }] });
    const settings = { ...defaultSettings, additionalAccounts: true };
    const key = loginBinding("codex", people[1].credentials)!;
    const reader = new LinkedAccounts();
    const read = () => reader.read(settings, [], undefined, key);
    const rows = await read();
    expect(rows).toHaveLength(1);
    expect(bindingFor(rows[0])).toBe(key);
    expect(rows[0]).toMatchObject({ status: "limited", retryAt: Date.now() + 90000, metrics: [] });
    expect(rows[0].measuredAt).toBeUndefined();
    mocks.candidates.mockResolvedValueOnce([people[0]]);
    expect(await read()).toEqual([]);
    vi.advanceTimersByTime(89999);
    const [restored] = await read();
    expect(restored.status).toBe("limited");
    expect(restored.id).not.toBe(rows[0].id);
    expect(mocks.codex).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    expect((await read())[0].metrics).toEqual(["Week 12.0% used"]);
  });

  it("retires a removed pin during background reads while preserving other providers' cached readings", async () => {
    const reader = new LinkedAccounts();
    const settings = { ...defaultSettings, deepSeekEnabled: true, additionalAccounts: true };
    vi.stubEnv("DEEPSEEK_API_KEY", "synthetic-first");
    mocks.candidates.mockResolvedValue([]);
    mocks.claude.mockResolvedValue({ status: "ok", windows: [{ name: "weekly", usedPercent: 13 }] });
    mocks.fetch.mockResolvedValueOnce(Response.json({ balance_infos: [{ currency: "USD", total_balance: "8.00" }] }))
      .mockResolvedValueOnce(Response.json({ balance_infos: [{ currency: "USD", total_balance: "4.00" }] }));
    const [claude, first] = await reader.read(settings, []);
    const read = () => reader.read(settings, [], undefined, bindingFor(first)!);
    vi.stubEnv("DEEPSEEK_API_KEY", "synthetic-second");
    expect(await read()).toEqual([]);
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
    vi.stubEnv("DEEPSEEK_API_KEY", "synthetic-first");
    const [next] = await read();
    expect(next.id).not.toBe(first.id);
    expect(next.metrics.join(" ")).toContain("4.00");
    expect((await reader.read(settings, []))[0].id).toBe(claude.id);
    expect(mocks.claude).toHaveBeenCalledTimes(1);
  });

  it("does not list a single expired primary login as an additional account", async () => {
    mocks.candidates.mockResolvedValue([{ path: "primary", credentials: { expiresAt: 1, accessToken: "fixture" } }]);
    mocks.claude.mockResolvedValue({ status: "not_authenticated", windows: [] });
    const rows = await new LinkedAccounts().read({ ...defaultSettings, additionalAccounts: true }, []);
    expect(rows.filter(row => row.provider === "codex")).toEqual([]);
    expect(mocks.codex).not.toHaveBeenCalled();
  });

  it("preserves successful readings when a later login is rate limited", async () => {
    mocks.candidates.mockResolvedValue(["primary", "second", "third", "fourth"].map(accountId => ({
      credentials: { accountId, accessToken: "fixture-" + accountId },
    })));
    mocks.claude.mockResolvedValue({ status: "not_authenticated", windows: [] });
    mocks.codex.mockResolvedValueOnce({ status: "ok", windows: [{ name: "fiveHour", usedPercent: 0 }] })
      .mockRejectedValueOnce(new RateLimitError(60000))
      .mockResolvedValueOnce({ status: "ok", windows: [{ name: "weekly", usedPercent: 33 }] });
    const rows = await new LinkedAccounts().read({ ...defaultSettings, additionalAccounts: true }, []);
    expect(rows.map(r => r.status)).toEqual(["expired", "ok", "limited", "ok"]);
    expect(rows[1].metrics).toEqual(["5h 0.0% used"]);
    expect(mocks.codex.mock.calls.length).toBe(3);
  });

  it("refreshes only the requested account, preserves stale readings and respects per-login retry times", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const settings = { ...defaultSettings, additionalAccounts: true, anonymizeAccounts: true };
    const reader = new LinkedAccounts();
    mocks.candidates.mockResolvedValue(["main", "one", "two"].map(accountId => ({
      credentials: { accountId, accessToken: "fixture-" + accountId },
    })));
    mocks.claude.mockResolvedValue({ status: "not_authenticated", windows: [] });
    const reading = { status: "ok", windows: [{ name: "weekly", usedPercent: 50 }] };
    mocks.codex.mockResolvedValue(reading);
    const rows = await reader.read(settings, []);
    const [, first, second] = rows;
    expect(first.measuredAt).toBe(start);
    expect(first.id).not.toBe(second.id);
    expect(validIpcArguments("accounts:get", [first.id])).toBe(true);
    expect(validIpcArguments("accounts:get", ["path"])).toBe(false);
    expect(mocks.codex.mock.calls[0][1] === mocks.codex.mock.calls[1][1]).toBe(false);
    vi.setSystemTime(start + 1000);
    mocks.codex.mockRejectedValueOnce(new RateLimitError(120000));
    const failed = await reader.read(settings, [], first.id);
    expect(failed[1]).toMatchObject({ status: "limited", retryAt: start + 121000,
      measuredAt: start, metrics: ["Week 50.0% used"] });
    expect(failed[2]).toEqual(second);
    await reader.read(settings, [], first.id);
    expect(mocks.codex.mock.calls.length).toBe(3);
    const manual = await reader.read(settings, [], second.id);
    expect(manual[2].measuredAt).toBe(start + 1000);
    expect(mocks.codex.mock.calls.length).toBe(4);
    expect(mocks.claude.mock.calls.length).toBe(1);
    vi.setSystemTime(start + 70000);
    const auto = await reader.read(settings, []);
    expect(auto[1]).toEqual(failed[1]);
    expect(auto[2].measuredAt).toBe(start + 70000);
    vi.setSystemTime(start + 121001);
    const recovered = await reader.read(settings, [], first.id);
    expect(recovered[1]).toMatchObject({ status: "ok", measuredAt: start + 121001 });
    expect(recovered[1].retryAt).toBeUndefined();

    mocks.codex.mockRejectedValueOnce(new RateLimitError(10000));
    await reader.read(settings, [], first.id);
    vi.setSystemTime(start + 131000);
    expect((await reader.read(settings, []))[1].status).toBe("limited");
    vi.setSystemTime(start + 131002);
    expect((await reader.read(settings, []))[1].status).toBe("ok");
  });

  it("clears metrics, identity and measurement time after a login expires", async () => {
    const settings = { ...defaultSettings, additionalAccounts: true, anonymizeAccounts: false };
    const reader = new LinkedAccounts();
    mocks.candidates.mockResolvedValue([]);
    mocks.claude.mockResolvedValueOnce({ status: "ok", identity: { email: "test@example.invalid" },
      windows: [{ name: "weekly", usedPercent: 33 }] }).mockResolvedValueOnce({ status: "not_authenticated", windows: [] });
    const [active] = await reader.read(settings, []);
    expect(active.label).toContain("test@example.invalid");
    const [expired] = await reader.read(settings, [], active.id);
    expect(expired).toMatchObject({ status: "expired", label: "Claude · Account 2", metrics: [] });
    expect(expired.measuredAt).toBeUndefined();
  });

  it("cancels pending account requests during shutdown and ignores late replies", async () => {
    const settings = { ...defaultSettings, additionalAccounts: true };
    const reader = new LinkedAccounts();
    mocks.candidates.mockResolvedValue([]);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    mocks.claude.mockImplementationOnce(async () => {
      await pending;
      return { status: "ok", windows: [{ name: "weekly", usedPercent: 33 }] };
    });
    const reading = reader.read(settings, []);
    await vi.waitFor(() => expect(mocks.claude).toHaveBeenCalledOnce());
    const signal = mocks.claude.mock.calls[0][1] as AbortSignal;
    reader.shutdown();
    expect(signal.aborted).toBe(true);
    finish();
    expect(await reading).toEqual([]);
    expect(await reader.read(settings, [])).toEqual([]);
    expect(mocks.claude).toHaveBeenCalledOnce();
  });

  it("does not transfer cached amounts across key changes or serve a retired handle", async () => {
    const reader = new LinkedAccounts();
    const settings = { ...defaultSettings, deepSeekEnabled: true };
    vi.stubEnv("DEEPSEEK_API_KEY", "synthetic-first");
    mocks.fetch.mockResolvedValueOnce(Response.json({ balance_infos: [{ currency: "USD", total_balance: "8.00" }] }));
    const [first] = await reader.read(settings, []);
    vi.stubEnv("DEEPSEEK_API_KEY", "synthetic-next");
    expect(await reader.read(settings, [], first.id)).toEqual([]);
    expect(mocks.fetch.mock.calls.length).toBe(1);
    mocks.fetch.mockRejectedValueOnce(new Error("unavailable"));
    const [changed] = await reader.read(settings, []);
    expect(changed.id).not.toBe(first.id);
    expect(changed.metrics).toEqual([]);
    expect(changed.measuredAt).toBeUndefined();
  });

  it("does not issue balance requests without a configured key", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "");
    vi.stubEnv("DEEPSEEK_API_KEY", "");
    const rows = await new LinkedAccounts().read({ ...defaultSettings, openRouterEnabled: true, deepSeekEnabled: true }, []);
    expect(rows.map(r => r.status)).toEqual(["missing","missing"]);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it("uses fixed read-only endpoints and backs off independently", async () => {
    vi.stubEnv("OPENROUTER_API_KEY", "synthetic");
    vi.stubEnv("DEEPSEEK_API_KEY", "synthetic");
    mocks.fetch.mockImplementation(async (url: string) => url.includes("openrouter")
      ? new Response("", { status: 429 })
      : Response.json({ balance_infos: [{ currency: "USD", total_balance: "42.05" }], private: "ignored" }));
    const settings = { ...defaultSettings, openRouterEnabled: true, deepSeekEnabled: true };
    const reader = new LinkedAccounts();
    const rows = await reader.read(settings, []);
    expect(rows[0].status).toBe("limited");
    expect(rows[1].metrics).toEqual(["Balance USD 42.05"]);
    await reader.read({ ...settings, deepSeekEnabled: false }, []);
    expect(mocks.fetch.mock.calls.map(([url, init]) => [url, init.method, init.redirect])).toEqual([
      ["https://openrouter.ai/api/v1/key", "GET", "error"],
      ["https://api.deepseek.com/user/balance", "GET", "error"],
    ]);
  });

  it("distinguishes unlimited key caps, zero balances and malformed values", () => {
    expect(balanceMetrics("openrouter", { data: { limit_remaining: null, usage: 1.25, usage_daily: 0 } }))
      .toEqual(["Today $0.00", "Key usage $1.25"]);
    expect(balanceMetrics("openrouter", { data: { limit_remaining: 0 } })).toEqual(["Key limit left $0.00"]);
    expect(balanceMetrics("deepseek", { balance_infos: [{ currency: "CNY", total_balance: "6" }] })).toEqual(["Balance CNY 6.00"]);
    expect(balanceMetrics("deepseek", { balance_infos: [{ currency: "unknown", total_balance: null }] })).toEqual([]);
  });
});
