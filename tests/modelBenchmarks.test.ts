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

  it("rounds the published v5.0.2 scores from high upward, including persistent", () => {
    const index = raw().indexes.intelligence;
    expect(index.source).toContain("v5.0.2");
    expect(index.scores).toMatchObject({
      "claude-fable-5-2": Math.round((62 + 62 + 65) / 3),
      "gpt-6.3-astra": Math.round((61 + 62 + 64 + 63) / 4),
      "claude-opus-5-5": Math.round((52 + 58 + 59) / 3),
      "kimi-k3.1-pro": 47,
      "gemini-4-neon": (62 + 60) / 2,
      "gemini-4-hydrogen": Math.round((51 + 54) / 2),
      "qwen4-35b-a3b": (23 + 25) / 2,
      "deepseek-v4.1-flash-1017": 31,
      "gemma-4-31b": 4,
    });
  });

  it("includes Coding Agent Index scores averaged from high reasoning upward", () => {
    const json = raw();

    expect(json.indexes.codingAgent.scores).toMatchObject({
      "gemini-4-neon": 59,
      "claude-fable-5-2": Math.round((58 + 58 + 56) / 3),
      "gpt-6.3-astra": Math.round((55 + 54 + 54) / 3),
      "gpt-6.2-sol": Math.round((50 + 49 + 47) / 3),
      "qwen3.8-max": 33,
      "mistral-large-4": 41,
    });
    expect(json.indexes.codingAgent.source).toContain("Coding Agent Index v2.1");
  });

  it("explains that averaging applies only when multiple reasoning variants exist", () => {
    const json = JSON.parse(fs.readFileSync(FILE, "utf8")) as {
      note: string;
      indexes: Record<string, { reasoningNote: string }>;
    };

    expect(json.note).toContain("When multiple reasoning variants are available");
    for (const index of Object.values(json.indexes)) {
      expect(index.reasoningNote).toContain("When multiple reasoning variants are available");
    }
  });
});
