// Run with Node after building. Exercise the real Electron tray listener in a disposable home.
const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const fs = require('node:fs/promises');

async function seed(root, count) {
  const { event } = require('./performance-fixture.cjs');
  const dir = path.join(root, '.quotabar-win', 'usage', 'events');
  await fs.mkdir(dir, { recursive: true });
  let bytes = 0;
  for (let month = 1; month <= 12; month++) {
    const lines = [];
    for (let index = month - 1; index < count; index += 12) {
      const occurredAt = new Date(Date.UTC(2026, month - 1, 1) + index * 1000).toISOString();
      lines.push(JSON.stringify({ ...event(index), occurredAt, pricingVersion: 'fixture' }) + '\n');
    }
    const text = lines.join('');
    bytes += Buffer.byteLength(text);
    await fs.writeFile(path.join(dir, '2026-' + String(month).padStart(2, '0') + '.jsonl'), text);
  }
  console.log('Tray benchmark ' + JSON.stringify({ count, bytes }));
}

async function launch() {
  const { fixture } = require('./performance-fixture.cjs');
  const home = await fixture('tray');
  try {
    const count = Number(process.argv[2] ?? 0);
    assert.ok(Number.isInteger(count) && count >= 0 && count <= 600000);
    if (count) await seed(home.root, count);
    const env = { ...process.env, QB_FIXTURE_ROOT: home.root, QB_TRAY_EVENTS: String(count),
      QB_TRAY_PACKAGED: process.argv.includes('--profile-packaged') ? 'profile-performance'
        : process.argv.includes('--packaged') ? 'tray-performance' : '' };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = require('node:child_process').spawnSync(require('electron'), [__filename], {
      env, timeout: 180000, encoding: 'utf8',
    });
    for (const line of result.stdout?.split(/\r?\n/) || []) {
      if (line.startsWith('Tray benchmark ')) console.log(line);
    }
    if (result.error) throw result.error;
    assert.equal(result.status, 0, 'Tray benchmark failed');
  } finally { await home.cleanup(); }
}

async function measure() {
  const { app, BrowserWindow, ipcMain } = require('electron');
  const root = process.env.QB_FIXTURE_ROOT;
  assert.ok(root && path.basename(root).startsWith('quotabar-tray-'));
  app.setPath('userData', path.join(root, 'electron-user-data'));
  app.on('window-all-closed', () => {});
  await app.whenReady();
  // A stray physical click during the measurement must not launch commands.
  const packaged = !!process.env.QB_TRAY_PACKAGED;
  const dist = packaged ? path.resolve('package-output', process.env.QB_TRAY_PACKAGED, 'win-unpacked/resources/app.asar/dist') : path.resolve('dist');
  const load = moduleName => require(path.join(dist, moduleName));
  const menu = load('main/menu');
  const build = menu.buildTrayMenu;
  menu.buildTrayMenu = async (...args) => {
    const model = await build(...args);
    for (const id of model.actions.keys()) model.actions.set(id, () => {});
    return model;
  };
  const { TrayController } = load('main/tray');
  const providers = ['claude', 'codex'].map(id => ({ id, displayName: id, getAuthHint: async () => 'Sign in' }));
  const controller = new TrayController(providers, { onRefresh() {} }, async () => {});
  const tray = controller.getTray();
  controller.showNativeMenu = () => { throw new Error('Unexpected fallback'); };
  let created = 0;
  let start, current;
  const samples = [];
  const elapsed = () => Math.round(performance.now() - start);
  app.on('browser-window-created', (_, win) => {
    created++;
    if (current) current.created = elapsed();
    win.webContents.on('did-finish-load', () => { if (current) current.loaded = elapsed(); });
    win.on('show', () => { if (current) current.shown = elapsed(); });
    win.on('closed', () => { if (current) current.closed = elapsed(); });
    win.on('blur', () => { if (current) current.blurred = elapsed(); });
  });
  ipcMain.on('tray:ready', () => { if (current) current.ready = elapsed(); });
  controller.setSnapshots(providers.map(({ id }) => ({
    provider: id, status: 'ok', updatedAt: new Date().toISOString(),
    windows: ['fiveHour', 'weekly'].map(name => ({ name, usedPercent: 42, resetsAt: new Date(Date.now() + 7200000).toISOString() })),
  })));
  await controller.rebuildMenu();
  await pause(1200);
  assert.ok(BrowserWindow.getAllWindows().every(win => !win.isVisible()));
  async function click(kind, queuedAt = performance.now()) {
    current = { kind };
    start = queuedAt;
    current.queued = elapsed();
    tray.emit(kind);
    current.dispatch = elapsed();
    while (current.shown == null && elapsed() < current.queued + 10000) await pause(5);
    assert.ok(current.shown != null, 'Popup did not appear');
    const win = BrowserWindow.getAllWindows().find(w => w.isVisible());
    if (!win) console.log('Tray benchmark disappeared ' + JSON.stringify(current));
    assert.ok(win, 'Window closed before checking content');
    assert.equal(await win.webContents.executeJavaScript("document.querySelectorAll('.tray-limit').length"), 4);
    current.contentChecked = elapsed();
    if (samples.length < 5) console.log('Tray benchmark ' + JSON.stringify(current));
    samples.push(current);
    const shown = current.shown;
    current = null;
    win.emit('blur');
    await pause(100);
    assert.ok(win.isDestroyed() || !win.isVisible(), 'Blur did not hide the menu');
    return shown;
  }
  for (const kind of ['click', 'right-click', 'click', 'double-click', 'click']) await click(kind);
  if (Number(process.env.QB_TRAY_EVENTS)) {
    const { getPortableUsageDir, getPortableMigrationPath } = load('config/paths');
    assert.equal(getPortableUsageDir(), path.join(root, '.quotabar-win', 'usage'));
    const { UsageWorkerClient } = load('main/usageWorkerClient');
    const { beginMigrationRefresh } = load('portable/migration');
    const { HistoricalPricingResolver } = load('pricing/historical-pricing-resolver');
    const { LiteLLMFetcher } = load('pricing/litellm-fetcher');
    const pricing = new HistoricalPricingResolver(new LiteLLMFetcher(true));
    const statePath = getPortableMigrationPath();
    const usage = new UsageWorkerClient(statePath, pricing, path.join(root, '.quotabar-win', 'quota'));
    const projects = path.join(root, 'projects');
    await fs.mkdir(projects);
    const append = index => fs.appendFile(path.join(projects, 'sample.jsonl'), JSON.stringify({
      timestamp: new Date(Date.UTC(2026, 11, 12) + index * 1000).toISOString(), sessionId: 'fixture',
      message: { id: 'm' + index, model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 100 } },
    }) + '\n');
    const ingest = () => usage.ingest({ claudeProjectsDirs: [projects], codexSessionsDirs: [], codexSpeed: 'standard' });
    let worst = 0;
    async function sample(phase, run) {
      let done = false, maxGap = 0, last = performance.now(), maxClick = 0;
      const started = last;
      function beat() {
        const now = performance.now();
        maxGap = Math.max(maxGap, Math.round(now - last));
        last = now;
      }
      const interval = setInterval(beat, 10);
      const clicks = (async () => {
        do {
          const due = performance.now() + 120;
          await pause(120);
          maxClick = Math.max(maxClick, await click('click', due));
        } while (!done);
      })();
      try { return await run(); } finally {
        done = true;
        beat();
        clearInterval(interval);
        const ms = Math.round(last - started);
        await clicks;
        console.log('Tray benchmark ' + JSON.stringify({ phase, ms, maxGap, maxClick }));
        worst = Math.max(worst, maxGap, maxClick);
      }
    }
    let revision;
    for (let pass = 1; pass <= 2; pass++) {
      await append(pass);
      const result = await sample('import-' + pass, ingest);
      assert.equal(result.inserted, 1);
      const owner = revision ? (await beginMigrationRefresh(statePath, revision)).owner : undefined;
      if (revision) assert.ok(owner);
      const { storeRevision } = await sample('reconcile-' + pass, () => usage.reconcileLegacy([], owner));
      assert.notEqual(storeRevision, revision);
      assert.equal((await usage.completeMigration(storeRevision, owner)).status, 'applied');
      assert.equal(await usage.getRevision(), storeRevision);
      revision = storeRevision;
    }
    const rows = await usage.readRecent({ since: '2026-12-12T00:00:00.000Z' });
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => row.costUSD > 0 && row.pricingVersion));
    await usage.close();
    assert.ok(worst < 1000, 'Main process or menu stalled for at least one second');
  }
  const timings = samples.map(s => s.shown).sort((a, b) => a - b);
  const renderer = app.getAppMetrics().find(m => m.type === 'Tab');
  console.log('Tray benchmark ' + JSON.stringify({ packaged, created, clicks: samples.length,
    median: timings[Math.floor(timings.length / 2)], p95: timings[Math.ceil(timings.length * 0.95) - 1],
    max: timings.at(-1), maxQueued: Math.max(...samples.map(s => s.queued)),
    hiddenRendererMiB: renderer && Math.round(renderer.memory.workingSetSize / 1024),
    privateMiB: renderer && Math.round(renderer.memory.privateBytes / 1024) }));
  assert.equal(created, 1, 'Reopening started another renderer');
}

if (process.versions.electron) {
  measure().then(() => require('electron').app.exit(0), error => {
    console.log('Tray benchmark failed: ' + error.message);
    require('electron').app.exit(1);
  });
} else {
  launch().catch(error => { console.error(error.message); process.exitCode = 1; });
}
