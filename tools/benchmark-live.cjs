// Isolated Electron measurements. All credentials, events and provider responses are synthetic.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const { _electron } = require('playwright-core');
const { fixture } = require('./performance-fixture.cjs');
delete process.env.ELECTRON_RUN_AS_NODE;

(async () => {
  const name = process.argv[2] || 'local';
  assert.match(name, /^[a-z0-9-]+$/);
  const output = path.resolve('package-output/performance-ingestion');
  await fs.mkdir(output, { recursive: true });
  const owned = await fixture('smoke');
  let electron;
  try {
    await fs.writeFile(path.join(owned.root, 'package.json'), JSON.stringify({ name: 'quotabar-live-benchmark',
      version: require('../package.json').version, main: path.resolve('tools/electron-smoke-main.cjs') }));
    electron = await _electron.launch({ args: [owned.root], timeout: 120000, env: { ...process.env,
      QB_FIXTURE_ROOT: owned.root, USERPROFILE: owned.root, HOME: owned.root, QB_SMOKE_EVENTS: '100000', QB_LIVE_BENCH: '1' } });
    const page = await electron.firstWindow({ timeout: 120000 });
    page.setDefaultTimeout(60000);
    await page.waitForFunction(() => document.querySelector('#linked-readings .linked-row, #linked-readings .linked-ok'));
    assert.equal(await page.locator('#linked-readings .linked-ok').count(), 10);
    process.stdout.write('Ten synthetic accounts ready\n');
    await page.waitForFunction(() => document.querySelector('#agent-summary').textContent.includes('200 in 30m'));
    process.stdout.write('200 active agent sessions ready\n');
    const sample = () => electron.evaluate(({ app }) => {
      const metrics = app.getAppMetrics();
      return { cpu: metrics.reduce((n, m) => n + m.cpu.cumulativeCPUUsage, 0), at: performance.now(),
        workingMiB: Math.round(metrics.reduce((n, m) => n + m.memory.workingSetSize, 0) / 1024), ...global.bench };
    });
    // Wait for the controller's initial ready-to-show callback before hiding the window.
    for (let i = 0; i < 80; i++) {
      if (await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible())) break;
      await pause(250);
    }
    await pause(2500);
    const result = { initial: await sample() };
    assert.equal(result.initial.requests, 10);
    for (const hidden of [true, false]) {
      await electron.evaluate(({ BrowserWindow }, hide) => {
        const win = BrowserWindow.getAllWindows()[0];
        if (hide) win.hide(); else win.show();
      }, hidden);
      await pause(2500);
      const visibility = await page.evaluate(() => document.visibilityState);
      process.stdout.write('Measured window state: ' + visibility + '\n');
      assert.equal(await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isVisible()), !hidden);
      if (!hidden) assert.equal(visibility, 'visible');
      const first = await sample();
      await pause(16000);
      const last = await sample();
      result[hidden ? 'tray' : 'live'] = { ...last, visibility, agentCalls: last.agentCalls - first.agentCalls,
        accountCalls: last.accountCalls - first.accountCalls, oneCorePercent: +(100000 * (last.cpu - first.cpu) / (last.at - first.at)).toFixed(2) };
    }
    const beforeRefresh = await sample();
    result.agents = await page.evaluate(async () => {
      const timings = [];
      for (let i = 0; i < 21; i++) {
        const start = performance.now();
        await QB.refreshAgents();
        timings.push(performance.now() - start);
      }
      const nodes = document.querySelectorAll('#agent-list *').length;
      return { medianMs: timings.sort((a,b) => a-b)[10], collapsedNodes: nodes };
    });
    const afterRefresh = await sample();
    result.agents.partitionReads = afterRefresh.partitionReads - beforeRefresh.partitionReads;
    assert.equal(result.agents.partitionReads, 0);
    assert.equal(afterRefresh.agentReads, beforeRefresh.agentReads);
    assert.ok(afterRefresh.agentCalls - beforeRefresh.agentCalls >= 21);
    await page.click('[data-fold="agents"]');
    await page.waitForSelector('#agent-list .agent-grid strong');
    result.agents.expandedRows = await page.locator('#agent-list .agent-grid strong').count();
    process.stdout.write(JSON.stringify(result) + '\n');
    assert.equal(result.agents.expandedRows, 200);
    assert.equal(result.agents.collapsedNodes, 0);
    assert.equal(result.tray.agentCalls, 0);
    result.burst = await page.evaluate(async () => {
      const start = performance.now();
      const responses = await Promise.all(Array.from({ length: 10 }, () => QB.ipc.invoke('accounts:get')));
      if (!responses.every(rows => rows.length === 10 && rows.every(row => row.status === 'ok'))) {
        throw new Error('A concurrent caller lost account readings');
      }
      return performance.now() - start;
    });
    result.afterBurst = await sample();
    assert.equal(result.afterBurst.requests, result.live.requests);
    result.historyMs = await page.evaluate(async () => {
      const start = performance.now();
      const report = await QB.ipc.invoke('reports:get', {
        type: 'daily', timezone: 'UTC', provider: 'all',
      });
      if (report.totals.totalTokens !== 120000000) throw new Error('Unexpected history total');
      return Math.round(performance.now() - start);
    });
    await electron.evaluate(() => {
      global.smokeExport('json');
      let last = performance.now();
      global.longestGap = 0;
      global.exportTimer = setInterval(() => {
        const now = performance.now();
        global.longestGap = Math.max(global.longestGap, now - last);
        last = now;
      }, 10);
    });
    const start = performance.now();
    const status = await page.evaluate(() => QB.ipc.invoke('reports:export', {
      view: 'projects', type: 'daily', format: 'json', timezone: 'UTC', provider: 'all',
    }));
    result.exportMs = Math.round(performance.now() - start);
    assert.equal(status.status, 'saved');
    await pause(40);
    result.mainGapMs = await electron.evaluate(() => {
      clearInterval(global.exportTimer);
      return Math.round(global.longestGap);
    });
    const data = JSON.parse(await electron.evaluate(() => global.smokeExportContent()));
    assert.equal(data.totals.totalTokens, 120000000);
    assert.equal(data.rows.length, 4);
    assert.equal(data.totals.partialPricing, true);
    assert.equal(data.rows.every(row => /^Project \d+$/.test(row.project)), true);
    await fs.writeFile(path.join(output, 'live-' + name + '.json'), JSON.stringify(result, null, 2));
    process.stdout.write(JSON.stringify(result) + '\n');
  } finally {
    if (electron) await electron.close();
    await owned.cleanup();
  }
})().catch(error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
