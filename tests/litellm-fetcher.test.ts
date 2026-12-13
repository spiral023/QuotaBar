import { describe, expect, it } from "vitest";
import { LiteLLMFetcher } from "../src/pricing/litellm-fetcher";

describe("LiteLLMFetcher (offline mode)", () => {
  it.each([
    ["openai/gpt-6.3-astra", 8, 40, .4],
    ["gpt-6.1-sol-2026-09-29", 2, 10, .1],
    ["google/gemini-4-neon", 3, 15, .15],
    ["gemini-4-hydrogen", 1.5, 7.5, .075],
    ["qwencloud/qwen4-35b-a3b", .06, .36, .003],
    ["dashscope/qwen3.8-max-0902", 2, 6, .25],
    ["dashscope/deepseek-v4.1-flash-1017", .3, 1.2, .006],
    ["deepinfra/deepseek-ai/DeepSeek-V4.1-Flash-1017", .14, .42, .0042],
  ])("uses standard USD rates per million tokens for %s", async (model, input, output, read) => {
    expect(await new LiteLLMFetcher(true).getModelPricing(model)).toMatchObject({
      input_cost_per_token: input / 1e6,
      output_cost_per_token: output / 1e6,
      cache_read_input_token_cost: read / 1e6,
    });
  });

  it.each(["ollama/qwen4-35b-a3b", "local/gpt-5.5", "qwen4-35b-a3b-Q4_K_M.gguf",
    "qwen3.8-max-1201", "gpt-6.3-astra-custom", "other/glm-5.4", "deepseek-v4.1-flash-1017",
  ])("does not infer an API rate for %s", async model => {
    expect(await new LiteLLMFetcher(true).getModelPricing(model)).toBeNull();
  });

  it("returns fallback pricing for claude-sonnet-4-5", async () => {
    const fetcher = new LiteLLMFetcher(true);
    const pricing = await fetcher.getModelPricing("claude-sonnet-4-5");
    expect(pricing).not.toBeNull();
    expect(pricing!.input_cost_per_token).toBeGreaterThan(0);
    expect(pricing!.output_cost_per_token).toBeGreaterThan(0);
  });

  it("returns fallback pricing for gpt-4o", async () => {
    const fetcher = new LiteLLMFetcher(true);
    const pricing = await fetcher.getModelPricing("gpt-4o");
    expect(pricing).not.toBeNull();
    expect(pricing!.input_cost_per_token).toBeGreaterThan(0);
  });

  it("returns null for unknown model", async () => {
    const fetcher = new LiteLLMFetcher(true);
    const pricing = await fetcher.getModelPricing("unknown-model-xyz-9999");
    expect(pricing).toBeNull();
  });

  it("caches results across multiple calls", async () => {
    const fetcher = new LiteLLMFetcher(true);
    const first = await fetcher.getModelPricing("claude-sonnet-4-5");
    const second = await fetcher.getModelPricing("claude-sonnet-4-5");
    expect(first).toBe(second);
  });

  it("finds model by fuzzy match (partial name)", async () => {
    const fetcher = new LiteLLMFetcher(true);
    const pricing = await fetcher.getModelPricing("opus-4");
    expect(pricing).not.toBeNull();
  });

  it("does not attach unknown models to arbitrary substring pricing", async () => {
    const fetcher = new LiteLLMFetcher(true);
    const pricing = await fetcher.getModelPricing("gpt");
    expect(pricing).toBeNull();
  });

  it("still resolves gpt-4o after prefix-lookup change (regression)", async () => {
    const fetcher = new LiteLLMFetcher(true);
    const pricing = await fetcher.getModelPricing("gpt-4o");
    expect(pricing).not.toBeNull();
    expect(pricing!.input_cost_per_token).toBeGreaterThan(0);
  });

  it("returns pricing for gpt-5.5", async () => {
    const fetcher = new LiteLLMFetcher(true);
    const pricing = await fetcher.getModelPricing("gpt-5.5");
    expect(pricing).not.toBeNull();
    expect(pricing!.input_cost_per_token).toBeCloseTo(5e-6, 10);
    expect(pricing!.output_cost_per_token).toBeCloseTo(30e-6, 10);
    expect(pricing!.cache_read_input_token_cost).toBeCloseTo(0.5e-6, 10);
  });

  it("returns direct fallback pricing for gpt-5-codex", async () => {
    const fetcher = new LiteLLMFetcher(true);
    const pricing = await fetcher.getModelPricing("gpt-5-codex");
    expect(pricing).not.toBeNull();
    expect(pricing!.input_cost_per_token).toBeGreaterThan(0);
  });

  it("returns pricing for gpt-5.4", async () => {
    const fetcher = new LiteLLMFetcher(true);
    const pricing = await fetcher.getModelPricing("gpt-5.4");
    expect(pricing).not.toBeNull();
    expect(pricing!.input_cost_per_token).toBeCloseTo(2.5e-6, 10);
    expect(pricing!.output_cost_per_token).toBeCloseTo(15e-6, 10);
    expect(pricing!.cache_read_input_token_cost).toBeCloseTo(0.25e-6, 10);
  });

  it.each([
    ["claude-opus-4-5", 5e-6, 25e-6],
    ["claude-opus-4-5-20251101", 5e-6, 25e-6],
    ["claude-opus-4-6", 5e-6, 25e-6],
    ["claude-opus-4-8", 5e-6, 25e-6],
    ["claude-opus-5", 5e-6, 25e-6],
    ["claude-opus-5-5", 4e-6, 20e-6],
    ["claude-opus-4-20250514", 15e-6, 75e-6],
    ["claude-sonnet-4-6", 3e-6, 15e-6],
    ["claude-haiku-4-5-20251001", 1e-6, 5e-6],
  ])("prices %s with its own generation offline", async (model, input, output) => {
    const pricing = await new LiteLLMFetcher(true).getModelPricing(model);
    expect(pricing).not.toBeNull();
    expect(pricing!.input_cost_per_token).toBeCloseTo(input, 12);
    expect(pricing!.output_cost_per_token).toBeCloseTo(output, 12);
  });

  it("does not price a newer Opus version with an older generation's fallback", async () => {
    // Only "claude-opus-4" would match by substring; its 15/75 USD rate would overstate the cost.
    const pricing = await new LiteLLMFetcher(true).getModelPricing("claude-opus-4-9");
    expect(pricing).toBeNull();
  });

  it("returns pricing for gpt-5.4-mini", async () => {
    const fetcher = new LiteLLMFetcher(true);
    const pricing = await fetcher.getModelPricing("gpt-5.4-mini");
    expect(pricing).not.toBeNull();
    expect(pricing!.input_cost_per_token).toBeCloseTo(0.75e-6, 10);
    expect(pricing!.output_cost_per_token).toBeCloseTo(4.5e-6, 10);
  });
});
