import { describe, expect, it, vi } from "vitest";
import { parseStatus, PublicStatus, SERVICE_PAGES } from "../src/providers/serviceStatus";
import { defaultSettings, normalizeSettings } from "../src/config/settings";
import { validIpcArguments } from "../src/shared/ipcContract";
import { sanitizeImportedSettings } from "../src/portable/archiveManifest";

const at = Date.parse("2026-07-01T10:00:00Z");
const healthy = { status: { indicator: "none" }, components: [
  { id: "c", name: "Claude Code", status: "operational" },
  { id: "cli", name: "CLI", status: "operational" },
] };
const incident = {
  status: "investigating", name: "Elevated errors", updated_at: "2026-07-01T09:30:00Z",
  shortlink: "https://example.invalid", components: [{ name: "Claude Code" }],
};
const degraded = { status: { indicator: "major" }, components: [
  { id: "x", name: "Ads API", status: "major_outage" },
  { id: "cli", name: "CLI", status: "operational" },
] };

describe("public service status", () => {
  it("is a strict opt-in, accepts no renderer-provided URLs and handles both official summaries", () => {
    expect(defaultSettings.serviceStatusEnabled).toBe(false);
    expect(defaultSettings.adaptivePolling).toBe(false);
    expect(sanitizeImportedSettings({ adaptivePolling: true }, "fixture").adaptivePolling).toBe(false);
    expect(normalizeSettings({ ...defaultSettings, adaptivePolling: "false" as never }).adaptivePolling).toBe(false);
    expect(sanitizeImportedSettings({ serviceStatusEnabled: true }, "fixture").serviceStatusEnabled).toBe(false);
    expect(normalizeSettings({ ...defaultSettings, serviceStatusEnabled: "yes" as never }).serviceStatusEnabled).toBe(false);
    expect(validIpcArguments("service:get", ["https://example.invalid"])).toBe(false);
    expect(validIpcArguments("service:get", [])).toBe(true);
    for (const provider of ["codex", "claude"] as const) {
      expect(parseStatus(provider, healthy, at)).toEqual({ provider, state: "operational", checkedAt: at });
    }
  });

  it("matches the impacted service, only passing through a bounded title, named component and update time", () => {
    const status = parseStatus("claude", { ...healthy, incidents: [incident] }, at);
    expect(status).toEqual({ provider: "claude", state: "incident", checkedAt: at,
      component: "Claude Code", title: "Elevated errors", reportedAt: at - 1800000 });
    expect(parseStatus("codex", degraded, at).state).toBe("other");
    expect(parseStatus("claude", { ...healthy, incidents: [{ ...incident, status: "resolved" }] }, at).state).toBe("operational");
  });

  it.each(["Codex API", "Codex on Web", "CLI", "VS Code extension"])("recognizes %s even without an incident", name => {
    const status = parseStatus("codex", { ...degraded, components: [{ name, status: "partial_outage" }] }, at);
    expect(status).toMatchObject({ component: name, state: "incident" });
  });

  it("matches the title when the service publishes an incident without component details", () => {
    const raw = { ...healthy, incidents: [{ name: "Elevated errors in Claude Code", status: "investigating" }] };
    expect(parseStatus("claude", raw, at)).toMatchObject({ state: "incident", title: raw.incidents[0].name });
    expect(parseStatus("codex", raw, at)).toMatchObject({ state: "other" });
    const unrelated = { components: [{ name: "CLI", status: "major_outage" }],
      incidents: [{ name: "Delays in image generation", status: "investigating" }] };
    expect(parseStatus("codex", unrelated, at)).toEqual({ provider: "codex", state: "incident", checkedAt: at, component: "CLI" });
  });

  it("requires a recognized operational component for an all-clear", () => {
    const status = { indicator: "none" };
    for (const components of [null, [], [null], [{ name: "CLI" }], [{ name: "CLI", status: "unknown" }],
      [{ name: "Other", status: "operational" }]]) {
      expect(parseStatus("codex", { status, components }, at).state).toBe("unknown");
    }
    const mixed = { ...healthy, components: [...healthy.components, { name: "Codex", status: "invalid" }] };
    expect(parseStatus("codex", mixed, at).state).toBe("unknown");
    expect(parseStatus("claude", mixed, at).state).toBe("operational");
  });

  it("keeps maintenance separate and does not infer a healthy service from invalid data", () => {
    expect(parseStatus("claude", { components: [{ name: "Claude API (api.anthropic.com)", status: "under_maintenance" }] }, at).state).toBe("maintenance");
    for (const raw of [null, [], { status: "ok" }, { status: { indicator: "new" } }, { components: [1, null, {}] }]) {
      expect(parseStatus("codex", raw, at).state).toBe("unknown");
    }
  });

  it("coalesces reads, asks for separate incident details only when needed and sends no account context", async () => {
    let now = at;
    const fetcher = vi.fn(async (url: string, _init?: RequestInit) => Response.json(url.endsWith("unresolved.json")
      ? { incidents: [{ ...incident, components: [{ id: "cli" }] }] }
      : url.startsWith(SERVICE_PAGES.codex) ? degraded : healthy));
    const service = new PublicStatus(fetcher, () => now);
    expect(await service.read(false)).toEqual([]);
    expect(fetcher).not.toHaveBeenCalled();
    const [a, b] = await Promise.all([service.read(true), service.read(true)]);
    expect(a).toEqual(b);
    expect(a.find(s => s.provider === "codex")).toMatchObject({ state: "incident", component: "CLI", title: incident.name });
    expect(fetcher).toHaveBeenCalledTimes(3);
    for (const [url, options] of fetcher.mock.calls) {
      expect(url).toMatch(/^https:\/\/status\.(openai|claude)\.com\/api\/v2\/(summary|incidents\/unresolved)\.json$/);
      expect(options).toMatchObject({ credentials: "omit", redirect: "error" });
      expect(options?.headers).toBeUndefined();
    }
    now += 299999;
    await service.read(true);
    expect(fetcher).toHaveBeenCalledTimes(3);
    now++;
    await service.read(true);
    expect(fetcher).toHaveBeenCalledTimes(6);
  });

  it("keeps one service usable on failure, retries and recovers without retaining old results", async () => {
    let now = at;
    const service = new PublicStatus(async url => {
      if (url.startsWith(SERVICE_PAGES.codex) && now === at) throw new Error("offline");
      return Response.json(healthy);
    }, () => now);
    const first = await service.read(true);
    expect(first.find(s => s.provider === "claude")?.state).toBe("operational");
    expect(first.find(s => s.provider === "codex")).toEqual({ provider: "codex", state: "unknown", checkedAt: at });
    now += 300000;
    expect((await service.read(true)).every(s => s.state === "operational")).toBe(true);
  });

  it("retains a confirmed outage if the optional incident request fails", async () => {
    const fetcher = vi.fn(async (url: string) => {
      if (url.endsWith("unresolved.json")) throw new Error("offline");
      return Response.json(url.includes("openai") ? { components: [{ name: "Codex API", status: "partial_outage" }] } : healthy);
    });
    const service = new PublicStatus(fetcher, () => at);
    expect((await service.read(true)).find(s => s.provider === "codex"))
      .toEqual({ provider: "codex", state: "incident", checkedAt: at, component: "Codex API" });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("drops late requests when disabled and never treats HTTP errors or oversized data as healthy", async () => {
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    const service = new PublicStatus(async () => { await wait; return Response.json(healthy); });
    const pending = service.read(true);
    expect(await service.read(false)).toEqual([]);
    finish();
    expect(await pending).toEqual([]);
    const oversized = new PublicStatus(async url => url.startsWith(SERVICE_PAGES.claude)
      ? Response.json(healthy, { status: 429 }) : Response.json({ ...healthy, pad: "x".repeat(1_100_000) }));
    expect((await oversized.read(true)).map(r => r.state)).toEqual(["unknown", "unknown"]);
  });
});
