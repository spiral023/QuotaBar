import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it } from "vitest";

function loadFormatHelpers(): { shortModelName: (model: string, format?: "display") => string } {
  const qb = {};
  const context = vm.createContext({
    window: { QB: qb },
    QB: qb,
  });
  const script = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "shared", "format.js"), "utf8");
  vm.runInContext(script, context);
  return context.QB as { shortModelName: (model: string, format?: "display") => string };
}

describe("renderer format helpers", () => {
  it("keeps the gpt prefix when shortening model names", () => {
    const { shortModelName } = loadFormatHelpers();

    expect(shortModelName("gpt-5.5")).toBe("gpt-5.5");
    expect(shortModelName("gpt-5.3-codex")).toBe("gpt-5.3-codex");
    expect(shortModelName("claude-sonnet-4-6")).toBe("sonnet-4-6");
  });
  it("uses readable labels for known versions and preserves unknown variants", () => {
    const { shortModelName } = loadFormatHelpers();
    expect(shortModelName("claude-sonnet-5-5", "display")).toBe("Sonnet 5.5");
    expect(shortModelName("claude-opus-5", "display")).toBe("Opus 5");
    expect(shortModelName("gpt-6.3-astra", "display")).toBe("GPT-6.3 Astra");
    expect(shortModelName("gpt-5.3-codex", "display")).toBe("GPT-5.3 Codex");
    expect(shortModelName("gpt-5.5-local-alias", "display")).toBe("gpt-5.5-local-alias");
    expect(shortModelName("claude-haiku-4-5-20251201", "display")).toBe("haiku-4-5-20251201");
  });
});
