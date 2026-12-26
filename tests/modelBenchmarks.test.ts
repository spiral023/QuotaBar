import { spawnSync } from "node:child_process";
import os from "node:os";
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";

const FILE = path.join(__dirname, "..", "src", "config", "model-benchmarks.json");

describe("model-benchmarks.json", () => {
  const raw = () => JSON.parse(fs.readFileSync(FILE, "utf8")) as {
    indexes: Record<string, { source: string; asOf: string; scores: Record<string, unknown> }>;
  };

  it("exists and parses", () => {
    expect(() => raw()).not.toThrow();
  });

  it("has source and asOf in YYYY-MM or YYYY-MM-DD form", () => {
    for (const index of Object.values(raw().indexes)) {
      expect(index.source.length).toBeGreaterThan(0);
      expect(index.asOf).toMatch(/^\d{4}-\d{2}(-\d{2})?$/);
    }
  });

  it("all scores are finite numbers in plausible range", () => {
    for (const index of Object.values(raw().indexes)) {
      for (const [model, score] of Object.entries(index.scores)) {
        expect(typeof score, model).toBe("number");
        expect(score as number, model).toBeGreaterThan(0);
        expect(score as number, model).toBeLessThan(100);
      }
    }
  });

  it("all keys are normalized (no date suffix)", () => {
    for (const index of Object.values(raw().indexes)) {
      for (const model of Object.keys(index.scores)) {
        expect(model).not.toMatch(/-20\d{6}$/);
      }
    }
  });

  it("keeps the bundled tables dated, versioned and nonempty", () => {
    const { intelligence, codingAgent } = raw().indexes;
    expect(intelligence.source).toMatch(/^Artificial Analysis Intelligence Index v\d+(\.\d+)*$/);
    expect(codingAgent.source).toMatch(/^Artificial Analysis Coding Agent Index v\d+(\.\d+)*$/);
    expect(codingAgent.asOf).toBe(intelligence.asOf);
    expect(Object.keys(intelligence.scores).length).toBeGreaterThan(0);
    expect(Object.keys(codingAgent.scores).length).toBeGreaterThan(0);
  });
});

describe("Atlas benchmark import", () => {
  function fixture() {
    const root = fs.mkdtempSync(path.join(os.homedir(), "atlas-import-"));
    const monitor = path.join(root, "ai-company-os", "monitor");
    const script = path.join(root, "QuotaBar", "tools", "import-benchmarks.mjs");
    const output = path.join(root, "QuotaBar", "src", "config", "model-benchmarks.json");
    const atlas = path.join(monitor, "atlas-current.json");
    const date = "2026-12-22";
    const catalog = path.join(monitor, ".local", "artificial-analysis", "api-v5.1", date + ".json");
    for (const file of [script, output, catalog]) fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(path.join(__dirname, "../tools/import-benchmarks.mjs"), script);
    const previous = JSON.stringify({ indexes: {
      intelligence: { label: "Intelligence", source: "Artificial Analysis Intelligence Index v5.0.2",
        asOf: "2026-12-12", scores: { legacy: 91 } },
      codingAgent: { label: "Coding Agent", source: "Artificial Analysis Coding Agent Index v2.1",
        asOf: "2026-12-12", scores: { legacy: 85 } },
    } });
    fs.writeFileSync(output, previous);
    const variants = ["Low", "High, Default Fallback", "Xhigh", "Max", "Persistent"].map((name, i) =>
      ({ name, score: [10, 58, 59, 62, 64][i], aaId: "id-" + i }));
    const benchmark = {
      date, intelligence: "Artificial Analysis Intelligence Index v5.1",
      coding: "Artificial Analysis Coding Agent Index v2.1",
      models: [
        { name: "Claude Fable 5.2", score: 62, measured: date, apiDate: date, apiFields: ["score"],
          aaId: "id-3", average: 99, variants, coding: 58, codingAgent: "Agent", codingDate: date },
        { name: "Legacy", average: 91, historic: { score: 91 }, score: 91, measured: "2026-12-12",
          coding: 85, codingAgent: "Old agent", codingDate: "2026-12-12" },
        { name: "GPT-6.3 Astra", coding: 55, codingAgent: "Codex", codingDate: date },
        { name: "Command A+", score: 6, measured: date, apiDate: date, apiFields: ["score"],
          aaId: "single", variants: [{ name: "Standard", score: 6, aaId: "single" }] },
      ],
    };
    fs.writeFileSync(catalog, JSON.stringify(benchmark.models.flatMap(m => m.variants ?? []).map(v =>
      ({ id: v.aaId, evaluations: { artificial_analysis_intelligence_index: v.score } }))));
    const run = (args: string[] = []) => spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
    const save = () => fs.writeFileSync(atlas, JSON.stringify({ benchmark }));
    const read = () => fs.readFileSync(output, "utf8");
    return { previous, benchmark, variants, run, save, read };
  }

  it("replaces both maps, verifies the new version and never backfills from other indexes", () => {
    const f = fixture();
    f.save();
    const result = f.run();
    expect(result.status, result.stderr).toBe(0);
    const first = f.read();
    const { intelligence, codingAgent } = JSON.parse(first).indexes;
    expect(intelligence.source).toBe(f.benchmark.intelligence);
    expect(intelligence.scores).toEqual({ "claude-fable-5-2": 61, "command-a-plus": 6 });
    expect(codingAgent.scores).toEqual({ "claude-fable-5-2": 58, "gpt-6.3-astra": 55 });
    expect(f.run().status).toBe(0);
    expect(f.read()).toBe(first);
  });

  it("reports both labels when a renamed variant still appears under its previous name", () => {
    const f = fixture();
    f.benchmark.models[0].name = "Kimi K3.1 Pro";
    f.variants.unshift({ ...f.variants[3], name: "Standard" });
    f.save();
    const result = f.run(["--if-present"]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "Duplicate Intelligence variant id-3 on 2026-12-22: Kimi K3.1 Pro (Standard) and Kimi K3.1 Pro (Max)");
    expect(f.read()).toBe(f.previous);
  });

  it.each([
    ["unknown ID", { aaId: "unknown" }, "Unknown Intelligence variant unknown"],
    ["stale score", { score: 99 }, "Score mismatch for Intelligence variant id-1"],
  ] as const)("reports the variant's %s without replacing either table", (_, change, message) => {
    const f = fixture();
    Object.assign(f.variants[1], change);
    f.save();
    const result = f.run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stderr).toContain("Claude Fable 5.2 (High, Default Fallback)");
    expect(f.read()).toBe(f.previous);
  });

  it.each([
    ["older version", (f: Fixture) => { f.benchmark.intelligence = "Artificial Analysis Intelligence Index v5.0.1"; }],
    ["ambiguous version", (f: Fixture) => { f.benchmark.intelligence += " / v5.0.2"; }],
    ["missing versioned catalog", (f: Fixture) => { f.benchmark.intelligence = "Artificial Analysis Intelligence Index v5.2"; }],
    ["older date", (f: Fixture) => { f.benchmark.date = "2026-12-11"; }],
    ["incomplete catalog mapping", (f: Fixture) => { f.variants.pop(); }],
    ["ambiguous key", (f: Fixture) => { f.benchmark.models[2].name = "Claude Fable 5.2"; }],
    ["invalid coding score", (f: Fixture) => { f.benchmark.models[0].coding = 101; }],
  ] as const)("keeps both previous tables on %s", (_, change) => {
    const f = fixture();
    change(f);
    f.save();
    expect(f.run(["--if-present"]).status).toBe(1);
    expect(f.read()).toBe(f.previous);
  });

  type Fixture = ReturnType<typeof fixture>;

  it("allows an absent Atlas only in optional release mode", () => {
    const f = fixture();
    expect(f.run().status).toBe(1);
    expect(f.run(["--if-present"]).status).toBe(0);
    expect(f.read()).toBe(f.previous);
  });
});
