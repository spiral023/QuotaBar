// Opt-in local profiling. No raw session logs, logins, paths or report contents in output.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { setTimeout: pause } = require('node:timers/promises');
const { createHash, randomBytes } = require('node:crypto');
const report = data => console.log('Profile ' + JSON.stringify(data));

async function seed(source, root) {
  const { sanitizePortableEvent } = require('../dist/portable/usageEventCodec');
  const { sanitizeQuotaSnapshot } = require('../dist/portable/quotaStore');
  const salt = randomBytes(32);
  const mask = value => createHash('sha256').update(salt).update(value).digest('hex');
  const names = new Map();
  const label = value => {
    if (!names.has(value)) names.set(value, 'folder-' + names.size);
    return names.get(value);
  };
  for (const [area, kind] of [['usage', 'events'], ['quota', 'snapshots']]) {
    const dir = path.join(source, area, kind);
    const dest = path.join(root, '.quotabar-win', area, kind);
    await fs.mkdir(dest, { recursive: true });
    for (const folder of [source, path.join(source, area), dir]) {
      const info = await fs.lstat(folder);
      assert.ok(info.isDirectory() && !info.isSymbolicLink());
    }
    let rows = 0;
    for (const file of await fs.readdir(dir, { withFileTypes: true })) {
      if (!file.isFile() || !/^\d{4}-\d{2}\.jsonl$/.test(file.name)) continue;
      const out = [];
      for (const line of (await fs.readFile(path.join(dir, file.name), 'utf8')).split(/\r?\n/)) {
        if (!line.trim()) continue;
        const row = kind === 'events' ? sanitizePortableEvent(JSON.parse(line)).event : sanitizeQuotaSnapshot(JSON.parse(line));
        assert.ok(row);
        if (kind === 'events') {
          row.id = mask(row.id);
          row.sessionKey = mask(row.sessionKey);
          if (row.projectName) row.projectName = label(row.projectName);
        } else {
          delete row.planType;
          delete row.cost;
          for (const window of row.windows) delete window.label;
        }
        out.push(JSON.stringify(row));
      }
      rows += out.length;
      await fs.writeFile(path.join(dest, file.name), out.join('\n') + '\n', { flag: 'wx' });
    }
    report({ kind, rows });
  }
}

async function launch() {
  assert.ok(process.argv.includes('--local'));
  const source = path.join(os.homedir(), '.quotabar-win');
  const home = await require('./performance-fixture.cjs').fixture('profile');
  try {
    await seed(source, home.root);
    const env = { ...process.env, QB_FIXTURE_ROOT: home.root, QB_SCAN_HOME: path.dirname(source),
      QB_PROFILE_BUILD: process.argv.includes('--baseline') ? 'tray-performance'
        : process.argv.includes('--packaged') ? 'profile-performance' : '' };
    for (const key of ['ELECTRON_RUN_AS_NODE', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR']) delete env[key];
    const child = require('node:child_process').spawn(require('electron'), [__filename], {
      env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 240000,
    });
    const exit = require('node:events').once(child, 'exit');
    for await (const line of require('node:readline').createInterface({ input: child.stdout })) {
      if (line.startsWith('Profile ')) console.log(line);
    }
    assert.equal((await exit)[0], 0);
  } finally { await home.cleanup(); }
}

let stage = 'initialization';
async function run() {
  const { app, BrowserWindow } = require('electron');
  const root = process.env.QB_FIXTURE_ROOT;
  assert.ok(root && path.basename(root).startsWith('quotabar-profile-') && os.homedir() === root);
  app.setPath('userData', path.join(root, 'electron-user-data'));
  await app.whenReady();
  const build = process.env.QB_PROFILE_BUILD;
  const dist = build ? path.resolve('package-output', build, 'win-unpacked/resources/app.asar/dist') : path.resolve('dist');
  const load = name => require(path.join(dist, name));
  const { defaultSettings, saveSettings } = load('config/settings');
  const { getPortableMigrationPath, getPortableQuotaDir } = load('config/paths');
  const { DetailsWindowController, portableDataIsReady } = load('main/detailsWindow');
  const { UsageWorkerClient } = load('main/usageWorkerClient');
  const { markMigrationRunning } = load('portable/migration');
  const { discoverWslAgentRoots, collectSystemData } = load('main/systemData');
  const wsl = await discoverWslAgentRoots();
  const scan = async () => {
    const data = await collectSystemData({ homeDir: process.env.QB_SCAN_HOME, env: {},
      appConfigDir: path.join(process.env.QB_SCAN_HOME, '.quotabar-win'),
      wslClaudeRoots: wsl.claudeRoots.map(item => item.path), wslCodexHomes: wsl.codexHomes.map(item => item.path) });
    return { rows: data.totals.fileCount };
  };
  const state = getPortableMigrationPath();
  assert.ok(state.startsWith(root + path.sep));
  assert.ok(getPortableQuotaDir().startsWith(root + path.sep));
  const usage = new UsageWorkerClient(state, { getModelPricingBatch: async () => { throw new Error('Offline'); } }, getPortableQuotaDir());
  await saveSettings({ ...defaultSettings, pricingOfflineMode: true, plans: [], pinned: true, anonymizeAccounts: true });
  await markMigrationRunning(state);
  assert.equal((await usage.completeMigration(await usage.getRevision())).status, 'applied');
  const controller = new DetailsWindowController(() => null, undefined, undefined, {
    portableDataIsReady: () => portableDataIsReady(state, usage),
    readRecent: range => usage.readRecent(range), readAccounts: async () => [],
    runReports: usage.runReports?.bind(usage),
    allTimeSummary: usage.summary?.bind(usage),
  });
  let worst = 0;
  async function measure(name, operation) {
    stage = name;
    const start = performance.now(), cpu = process.cpuUsage();
    let last = start, gap = 0;
    const beat = () => {
      const now = performance.now();
      gap = Math.max(gap, Math.round(now - last));
      last = now;
    };
    const interval = setInterval(beat, 10);
    const value = await operation();
    clearInterval(interval);
    beat();
    const used = process.cpuUsage(cpu);
    worst = Math.max(worst, gap);
    report({ name, ms: Math.round(last - start), gap, cpu: Math.round((used.user + used.system) / 1000),
      mainHeapMiB: Math.round(process.memoryUsage().heapUsed / 1048576),
      rssMiB: Math.round(process.memoryUsage().rss / 1048576),
      rows: value?.rows ?? value?.buckets ?? value?.hourly });
    return value;
  }
  await measure('system', scan);
  await measure('prewarm', () => controller.prewarmAnalytics());
  const created = require('node:events').once(app, 'browser-window-created');
  controller.open(() => {}, () => {});
  const [, win] = await created;
  await require('node:events').once(win.webContents, 'did-finish-load');
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  await pause(1200);
  const invoke = (name, channel, input) => measure(name, () => win.webContents.executeJavaScript(`
    QB.ipc.invoke(${JSON.stringify(channel)}${input ? ',' + JSON.stringify(input) : ''}).then(data => {
      if (!data || data.portableDataPreparing) throw new Error('No data');
      const cost = data.totals?.costUSD ?? data.apiCostUSD?.total;
      return { rows: data.rows?.length ?? data.entries?.length ?? data.days?.length ?? data.length,
        total: data.totals?.totalTokens, cents: cost === undefined ? undefined : Math.round(cost * 100),
        buckets: data.dailyBuckets?.length, hourly: data.claude?.rows?.length };
    })`));
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const days = count => {
    const date = new Date();
    date.setDate(date.getDate() - count);
    return load('main/analyticsSummary').localDayKey(date.toISOString());
  };
  const period = { since: days(29), until: days(0) };
  const daily = { type: 'daily', order: 'asc', breakdown: false, timezone };
  await invoke('live', 'agents:get');
  await invoke('quickStats', 'analytics:summary', { costWindow: '30d' });
  const [initial] = await Promise.all([invoke('historyInitial', 'reports:get', daily), measure('systemBusy', scan)]);
  const repeated = await invoke('historyRepeat', 'reports:get', daily);
  assert.deepEqual(initial, repeated);
  const recent = await invoke('history30d', 'reports:get', { ...daily, ...period });
  const sessions = await invoke('sessions30d', 'reports:get', { ...daily, ...period, type: 'session', breakdown: true });
  assert.equal(recent.total, sessions.total);
  assert.equal(recent.cents, sessions.cents);
  await invoke('hourly7d', 'reports:get-batch', { ...daily, type: 'hourly', limit: 168, since: days(6) });
  await invoke('models', 'models:get');
  await invoke('analytics30d', 'analytics:get', { ...period, timeZone: timezone });
  await invoke('analyticsRepeat', 'analytics:get', { ...period, timeZone: timezone });
  const windows = await invoke('windows', 'windowHistory:get');
  controller.notifyUpdate([]);
  assert.deepEqual(await invoke('windowsAfterPoll', 'windowHistory:get'), windows);
  const all = await invoke('sessionsAll', 'reports:get', { ...daily, type: 'session', breakdown: true });
  assert.equal(repeated.total, all.total);
  assert.equal(repeated.cents, all.cents);
  const summary = await invoke('quickStatsAll', 'analytics:summary', { costWindow: 'all' });
  assert.equal(summary.cents, all.cents);
  const sample = [{ kind: 'snapshot', provider: 'codex', status: 'ok', windows: [], fetchedAt: new Date().toISOString() }];
  const { appendQuotaSnapshots, readQuotaSnapshots } = load('portable/quotaStore');
  await measure('quotaWrite', () => usage.appendQuota ? usage.appendQuota(sample) : appendQuotaSnapshots(getPortableQuotaDir(), sample));
  controller.notifyUpdate([]);
  await invoke('windowsAfterWrite', 'windowHistory:get');
  await usage.close();
  assert.equal((await readQuotaSnapshots(getPortableQuotaDir(), { since: sample[0].fetchedAt }))[0].fetchedAt, sample[0].fetchedAt);
  report({ worst });
  stage = 'main-thread latency';
  if (build !== 'tray-performance') assert.ok(worst < 500);
}

if (process.versions.electron) {
  run().then(() => require('electron').app.exit(0), () => {
    report({ failed: stage });
    require('electron').app.exit(1);
  });
} else launch().catch(() => { console.error('Profile failed. Use --local to opt in after building.'); process.exitCode = 1; });
