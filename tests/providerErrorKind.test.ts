import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), warn: vi.fn() }));

vi.mock("../src/main/httpClient", async (importOriginal) => ({
  requestSignal: (await importOriginal<typeof import("../src/main/httpClient")>()).requestSignal,
  httpFetch: mocks.fetch,
}));
vi.mock("../src/main/logging", () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: mocks.warn, error: vi.fn() } }));
vi.mock("../src/auth/codexAuth", () => ({
  resolveCodexCredentials: vi.fn(async () => ({
    state: "ok",
    credentials: { accessToken: "token-redacted-by-test", accountId: "acct_test" },
  })),
}));
vi.mock("../src/auth/claudeAuth", () => ({
  loadClaudeCredentials: vi.fn(async () => ({ accessToken: "token-redacted-by-test", scopes: [] })),
  isClaudeTokenExpired: () => false,
}));

vi.mock("../src/auth/claudeProfile", () => ({ fetchClaudeProfile: vi.fn(async () => null) }));
import { defaultSettings } from "../src/config/settings";
import { ClaudeProvider } from "../src/providers/claude";
import { CodexProvider } from "../src/providers/codex";

function fetchFailed(code: string): Error {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
}

describe("provider error snapshots carry the transport failure class", () => {
  beforeEach(() => {
    mocks.fetch.mockReset();
    mocks.warn.mockReset();
  });

  it.each([
    ["Claude", () => new ClaudeProvider()],
    ["Codex", () => new CodexProvider()],
  ])("%s marks DNS failures", async (_name, create) => {
    mocks.fetch.mockRejectedValue(fetchFailed("ENOTFOUND"));

    const snapshot = await create().fetchUsage();

    expect(snapshot).toMatchObject({ status: "error", errorKind: "dns", errorCode: "ENOTFOUND" });
  });

  it.each([
    ["Claude", () => new ClaudeProvider()],
    ["Codex", () => new CodexProvider()],
  ])("%s marks connection failures", async (_name, create) => {
    mocks.fetch.mockRejectedValue(fetchFailed("ECONNRESET"));

    expect(await create().fetchUsage()).toMatchObject({ errorKind: "network", errorCode: "ECONNRESET" });
  });

  it("keeps Codex limits after an optional inventory failure and backs off independently", async () => {
    const usage = () => Response.json({
      rate_limit: { primary_window: { used_percent: 45, limit_window_seconds: 18000 } },
      rate_limit_reset_credits: { available_count: 2 },
    });
    mocks.fetch.mockResolvedValueOnce(usage()).mockResolvedValueOnce(new Response("", { status: 429 }))
      .mockResolvedValueOnce(usage());
    const provider = new CodexProvider(10000, async () => defaultSettings);
    for (let i = 0; i < 2; i++) {
      const reading = await provider.fetchUsage();
      expect(reading.status).toBe("ok");
      expect(reading.resetInventory).toEqual({ count: 2, expiries: [] });
    }
    expect(mocks.fetch.mock.calls.length).toBe(3);
    expect(mocks.fetch.mock.calls[1][1].method).toBe("GET");
    expect(mocks.fetch.mock.calls[1][0]).toMatch(/rate-limit-reset-credits$/);
  });

  it("keeps saved reset expiry times only when enabled", async () => {
    const usage = () => Response.json({ rate_limit: { primary_window: { used_percent: 45, limit_window_seconds: 18000 } } });
    const expires = new Date(Date.now() + 86400_000).toISOString();
    mocks.fetch.mockResolvedValueOnce(usage()).mockResolvedValueOnce(Response.json({
      available_count: 1, credits: [{ id: "fixture-grant", status: "available", expires_at: expires }],
    })).mockResolvedValueOnce(usage());
    const provider = new CodexProvider(10000, async () => defaultSettings);
    expect((await provider.fetchUsage()).resetInventory).toEqual({ count: 1, expiries: [expires] });
    const disabled = new CodexProvider(10000, async () => ({ ...defaultSettings, trackResetCredits: false }));
    expect((await disabled.fetchUsage()).resetInventory).toBeUndefined();
    expect(mocks.fetch.mock.calls.length).toBe(3);
  });

  it("extracts Claude grants without retaining IDs or making a second request", async () => {
    const expires = new Date(Date.now() + 2 * 86400_000).toISOString();
    mocks.fetch.mockResolvedValueOnce(Response.json({
      five_hour: { utilization: 10 },
      cedar_ember: { eligible: true, grants: [{
        id: "fixture-grant", resets_left: 2, resets_total: 3, paused: false,
        starts_at: new Date(Date.now() - 86400_000).toISOString(), ends_at: expires,
      }] },
    }));
    const provider = new ClaudeProvider(10000, async () => defaultSettings);
    expect((await provider.fetchUsage()).resetInventory).toEqual({ count: 2, expiries: [expires, expires] });
    expect(mocks.fetch.mock.calls.length).toBe(1);
  });

  it("uses the original Claude quota request when the optional grant query is unsupported", async () => {
    mocks.fetch.mockResolvedValueOnce(new Response("", { status: 403 }))
      .mockResolvedValueOnce(Response.json({ five_hour: { utilization: 10 } }));
    const provider = new ClaudeProvider(10000, async () => defaultSettings);
    const snapshot = await provider.fetchUsage();
    expect(snapshot.status).toBe("ok");
    expect(snapshot.resetInventory).toBeUndefined();
    expect(mocks.fetch.mock.calls[0][0]).toMatch(/cedar_ember=1/);
    expect(mocks.fetch.mock.calls[1][0]).toMatch(/usage$/);
  });

  it("leaves HTTP errors unclassified because the server was reached", async () => {
    mocks.fetch.mockResolvedValue(new Response("", { status: 500 }));

    const snapshot = await new CodexProvider().fetchUsage();

    expect(snapshot.status).toBe("error");
    expect(snapshot.errorKind).toBeUndefined();
  });

  it("stays quiet when the refresh cycle already gave up on the request", async () => {
    const controller = new AbortController();
    mocks.fetch.mockImplementation(async () => {
      controller.abort(new Error("cycle timed out"));
      throw new DOMException("This operation was aborted", "AbortError");
    });

    await new CodexProvider().fetchUsage(controller.signal);

    expect(mocks.warn).not.toHaveBeenCalled();
  });
});
