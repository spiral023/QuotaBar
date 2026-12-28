// Compare the local cost of scheduled checks with a simulated clock and no network.
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { setImmediate: settle } = require('node:timers/promises');
const { fixture } = require('./performance-fixture.cjs');

const mode = process.argv[2];
assert.ok(mode === 'fixed' || mode === 'idle', 'Expected fixed or idle');
const hours = 200;

async function simulateHour(RefreshLoop, UsageStore) {
  let calls = 0;
  let notifiedAt = 0;
  const start = Date.now();
  const iso = delta => new Date(start + delta).toISOString();
  const providers = ['codex', 'claude'].map(id => ({
    id, displayName: id,
    async fetchUsage() {
      calls++;
      return {
        provider: id, status: 'ok', updatedAt: new Date().toISOString(),
        windows: [
          { name: 'weekly', usedPercent: 33, resetsAt: iso(259200000) },
          { name: 'fiveHour', usedPercent: 30, resetsAt: iso(12000000) },
        ],
        scopedLimits: [{ id: 'm', label: 'Fixture', usedPercent: 35, windowSeconds: 18000, resetsAt: iso(12000000) }],
      };
    },
  }));
  const loop = new RefreshLoop(providers, new UsageStore(), 120, 10000);
  if (mode === 'idle') loop.configurePolling(120, () => true);
  loop.onRefresh(() => { notifiedAt = Date.now(); });
  loop.start();
  try {
    await settle();
    for (let i = 0; i < 30; i++) {
      mock.timers.tick(120000);
      await settle();
    }
    assert.equal(notifiedAt - start, 3600000);
    assert.equal(calls, mode === 'idle' ? 22 : 62);
    return calls;
  } finally { loop.shutdown(); }
}

(async () => {
  const owned = await fixture('polling');
  try {
    const { RefreshLoop } = require('../dist/usage/refreshLoop');
    const { UsageStore } = require('../dist/usage/usageStore');
    mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2026-01-15T00:00:00Z') });
    for (let i = 0; i < 10; i++) await simulateHour(RefreshLoop, UsageStore);
    global.gc?.();
    const before = process.cpuUsage();
    let calls = 0;
    for (let i = 0; i < hours; i++) calls += await simulateHour(RefreshLoop, UsageStore);
    const used = process.cpuUsage(before);
    console.log(JSON.stringify({ mode, hours, calls, perHour: calls / hours,
      cpuMs: (used.user + used.system) / 1000, peakMiB: process.resourceUsage().maxRSS / 1024 }));
  } finally {
    mock.timers.reset();
    await owned.cleanup();
  }
})().catch(error => { console.error(error.name, error.code); process.exitCode = 1; });
