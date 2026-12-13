// Run after npm run build with node --expose-gc tools/benchmark-usage-readers.cjs.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, dist } = require('./performance-fixture.cjs');

const median = values => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)];

async function scan(root) {
  const original = fs.createReadStream;
  let opens = 0;
  fs.createReadStream = function (...args) {
    opens++;
    return original(...args);
  };
  try {
    const { readCodexTokensFromFiles } = require(path.join(dist(), 'pricing/codex-log-reader'));
    const log = Array.from({ length: 700 }, (_, i) => JSON.stringify({
      timestamp: new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString(), type: 'event_msg',
      payload: { type: 'token_count', info: {
        last_token_usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
      } },
    })).join('\n') + '\n';
    const refs = Array.from({ length: 192 }, (_, i) => ({
      file: path.join(root, 'sample-' + i + '.jsonl'), baseDir: root,
    }));
    for (const ref of refs) fs.writeFileSync(ref.file, log);
    for (const count of [128, 129, 192]) {
      const group = refs.slice(0, count);
      const times = [], streams = [];
      for (let trial = 0; trial < 7; trial++) {
        global.gc();
        opens = 0;
        const start = performance.now();
        const events = await readCodexTokensFromFiles(group);
        const elapsed = Math.round(performance.now() - start);
        assert.equal(events.length, count * 700);
        assert.equal(events.reduce((s, e) => s + e.totalTokens, 0), count * 700 * 12);
        if (trial > 1) { times.push(elapsed); streams.push(opens); }
      }
      console.log(JSON.stringify({ files: count, streams, medianMs: median(times) }));
      assert.ok(streams.every(n => n === Math.max(0, count - 128)));
    }
  } finally {
    fs.createReadStream = original;
  }
}

async function price(root) {
  const { HistoricalPricingResolver } = require(path.join(dist(), 'pricing/historical-pricing-resolver'));
  const { calculateCodexUsageCost } = require(path.join(dist(), 'pricing/codex-cost-calculator'));
  let calls = 0;
  const rates = { input_cost_per_token: 1e-6, output_cost_per_token: 4e-6, cache_read_input_token_cost: 1e-7 };
  const resolver = new HistoricalPricingResolver({
    getModelPricing: async model => { calls++; return model === 'four' ? null : rates; },
  }, {
    historyPath: path.join(root, 'synthetic-only.json'),
    storage: { read: async () => '{}', write: async () => {} },
    now: () => new Date('2025-01-01T00:00:00.000Z'),
  });
  const events = Array.from({ length: 10000 }, (_, i) => ({
    timestamp: new Date(Date.UTC(2026, 1, 1, 0, i)).toISOString(),
    model: ['one', 'two', 'three', 'four', 'five'][i % 5],
    inputTokens: 1100, outputTokens: 320, cachedInputTokens: 500, cacheCreationTokens: 150,
    speed: i % 2 ? 'standard' : 'fast',
  }));
  const times = [];
  for (let i = 0; i < 6; i++) {
    global.gc();
    calls = 0;
    const start = performance.now();
    const result = await calculateCodexUsageCost(events, resolver, 'standard');
    if (i) times.push(Math.round(performance.now() - start));
    assert.equal(result.apiCostUSD.toFixed(7), '23.1600000');
    assert.deepEqual(result.missingPricingModels, ['four']);
    assert.equal(calls, 5);
  }
  console.log(JSON.stringify({ events: events.length, calls, medianMs: median(times) }));
}

(async () => {
  assert.ok(global.gc, 'Run with --expose-gc');
  const owned = await fixture('usage-readers');
  try {
    await scan(owned.root);
    await price(owned.root);
  } finally {
    await owned.cleanup();
  }
})().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
