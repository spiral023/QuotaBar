import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readClaudeUsageEntriesFromFiles } from "../src/pricing/jsonl-reader";
import { readCodexTokensFromFiles } from "../src/pricing/codex-log-reader";
import { fromClaudeEntries, fromCodexEvents, toClaudeEntries, toCodexEvents } from "../src/portable/eventAdapters";
import { validatePortableEventForArchive } from "../src/portable/usageEventCodec";
import { PortableUsageStore } from "../src/portable/usageStore";
import { groupProjectRows, serializeReport } from "../src/reports/exportReport";
import { ProjectCatalog } from "../src/reports/projectCatalog";
import { rendererReportMapper } from "../src/reports/rendererReport";
import { runPortableReports } from "../src/reports/portableReports";
import { projectIdFromCwd } from "../src/shared/projectIdentity";

let root: string;
beforeEach(async () => { root = await fs.mkdtemp(path.join(os.tmpdir(), "quotabar-project-id-")); });
afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });
const timestamp = "2026-03-06T09:00:00.000Z";
const request = { provider: "all", type: "session", timezone: "UTC", since: "2026-03-06", until: "2026-03-06" } as const;

async function fixture() {
  const file = path.join(root, "example.jsonl");
  await fs.writeFile(file, ["A", "B"].map((dir, i) => JSON.stringify({
    timestamp, cwd: "C:/" + dir + "/api", sessionId: "same-session",
    message: { id: "m-" + i, model: "sonnet", usage: { input_tokens: (i + 1) * 10000, output_tokens: 0 } },
  })).join("\n") + "\n");
  return fromClaudeEntries(await readClaudeUsageEntriesFromFiles([{ file, baseDir: root }]));
}

describe("project identity without a path", () => {
  it("normalizes absolute Windows, UNC and POSIX paths without guessing a root", () => {
    const id = projectIdFromCwd("C:/A/api");
    expect(id).toMatch(/^[a-f0-9]{64}$/);
    expect(projectIdFromCwd("c:\\a\\.\\x\\..\\API\\")).toBe(id);
    expect(projectIdFromCwd("C:/B/api")).not.toBe(id);
    expect(projectIdFromCwd("//server/share/api")).toBe(projectIdFromCwd("\\\\SERVER\\share\\API"));
    expect(projectIdFromCwd("/home/A/api")).not.toBe(projectIdFromCwd("/home/a/api"));
    for (const bad of [null, 1, "api", ".", "C:api", "C:\\", "/a/\nb", "\\\\server\\share"]) {
      expect(projectIdFromCwd(bad)).toBeUndefined();
    }
  });

  it("splits equal basenames on day 06 and keeps old ambiguous rows in a separate group after restart", async () => {
    const events = await fixture();
    expect(events.map(e => e.inputTokens)).toEqual([10000, 20000]);
    expect(events.map(e => e.projectName)).toEqual(["api", "api"]);
    expect(new Set(events.map(e => e.projectId)).size).toBe(2);
    expect(JSON.stringify(events)).not.toContain("C:/");
    expect(fromClaudeEntries(toClaudeEntries(events))).toEqual(events);
    expect(validatePortableEventForArchive(events[0])).toEqual(events[0]);
    expect(() => validatePortableEventForArchive({ ...events[0], projectId: "C:/A/api" })).toThrow();
    const db = path.join(root, "db");
    const legacy = { ...events[0], id: "9".repeat(64), inputTokens: 7 };
    delete legacy.projectId;
    await new PortableUsageStore(db).upsert([...events, legacy]);
    const store = new PortableUsageStore(db);
    const [report] = await runPortableReports({ request }, store);
    expect(groupProjectRows(report.rows).map(row => row.inputTokens).sort((a,b) => a-b)).toEqual([7,10000,20000]);
    const aliases = new ProjectCatalog();
    aliases.label("unrelated", true);
    const anonymous = rendererReportMapper(true, (name, id) => aliases.label(name, true, id))(report);
    expect(new Set(anonymous.rows.map(r => r.project)).size).toBe(3);
    const key = aliases.resolve(anonymous.rows.find(r => r.inputTokens === 20000)!.project!, true);
    const [selected] = await runPortableReports({ request, projectName: key }, store);
    expect(selected.totals.inputTokens).toBe(20000);
    expect(JSON.stringify(anonymous)).not.toMatch(/api|projectId|[a-f0-9]{64}/);
    const separate = rendererReportMapper(true)(report);
    const file = serializeReport(separate, { ...request, type: "daily", view: "projects", format: "json" });
    expect(file).toContain("Project 1");
    expect(file).not.toMatch(/api|projectId|[a-f0-9]{64}/);
    expect(JSON.parse(file).rows).toHaveLength(3);
  });

  it("distinguishes a reported gpt-5 from a default and keeps model spelling in event identity", async () => {
    const file = path.join(root, "origin.jsonl");
    const rows = [undefined, "gpt-5", " gpt-5.4 "].map((model, i) => ({
      type: "event_msg", timestamp, id: "evt" + i, payload: { type: "token_count",
        info: { model, last_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } },
    }));
    await fs.writeFile(file, rows.map(e => JSON.stringify(e)).join("\n") + "\n");
    const parsed = await readCodexTokensFromFiles([{ file, baseDir: root }]);
    expect(parsed.map(e => [e.model, e.modelOrigin, e.isFallback])).toEqual([
      ["gpt-5", "assumed", true], ["gpt-5", "reported", false], [" gpt-5.4 ", "reported", false],
    ]);
    expect(toCodexEvents(fromCodexEvents(parsed)).map(e => e.isFallback)).toEqual([true, false, false]);
  });

  it("updates the directory within a Codex session and clears invalid context", async () => {
    const file = path.join(root, "rollout.jsonl");
    const lines = ["C:/A/api", "C:/B/api", null].flatMap((cwd, i) => [
      { type: i === 0 ? "session_meta" : "turn_context", payload: { cwd, model: "gpt-5.4" } },
      { type: "event_msg", timestamp, id: "evt" + i, payload: { type: "token_count",
        info: { last_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } } },
    ]);
    await fs.writeFile(file, lines.map(e => JSON.stringify(e)).join("\n") + "\n");
    const events = fromCodexEvents(await readCodexTokensFromFiles([{ file, baseDir: root }]));
    expect(events.map(e => e.projectId)).toEqual([projectIdFromCwd("C:/A/api"), projectIdFromCwd("C:/B/api"), undefined]);
    expect(events[0].projectId).toBeDefined();
    expect(fromCodexEvents(toCodexEvents(events))).toEqual(events);
    expect(JSON.stringify(events)).not.toContain("C:/");
  });

  it("keeps local names across restarts, rejects path-like names and never writes when masked", async () => {
    const file = path.join(root, "names.json");
    const catalog = new ProjectCatalog(file);
    const [a,b] = await fixture();
    const one = catalog.label("api", false, a.projectId);
    const two = catalog.label("api", false, b.projectId);
    expect(one).not.toBe(two);
    expect(await catalog.rename(one, "First", true)).toBe(false);
    expect(await catalog.rename(one, "../secret", false)).toBe(false);
    expect(await fs.readdir(root)).not.toContain("names.json");
    expect(await catalog.rename(one, "First", false)).toBe(true);
    const again = new ProjectCatalog(file);
    await again.load();
    expect(again.label("api", false, a.projectId)).toContain("First");
    expect(again.label("api", true, a.projectId)).toBe("Project 1");
    expect(again.label("api", false, b.projectId)).not.toContain("First");
    expect(again.resolve(one, false)).toBeNull();
    expect(await again.rename("unknown", "bad", false)).toBe(false);
    expect(await again.rename(again.label("api", false, a.projectId), "", false)).toBe(true);
    expect(again.label("api", false, a.projectId)).toBe(one);
    await fs.writeFile(file, "{broken");
    expect(await again.rename(one, "New", false)).toBe(false);
    expect(await fs.readFile(file, "utf8")).toBe("{broken");
  });
});
