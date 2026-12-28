const path = require('node:path');
const { app, dialog } = require('electron');

const fixtureRoot = process.env.QB_FIXTURE_ROOT;
if (!fixtureRoot || !path.basename(fixtureRoot).startsWith('quotabar-smoke-')) throw new Error('An isolated smoke fixture is required');
process.env.USERPROFILE = fixtureRoot;
process.env.HOME = fixtureRoot;
app.setPath('userData', path.join(fixtureRoot, 'electron-user-data'));
app.on('window-all-closed', () => { });

const { DetailsWindowController } = require('../dist/main/detailsWindow');
const { saveSettings, defaultSettings } = require('../dist/config/settings');
const { getSharedUsageStore } = require('../dist/portable/usageStore');
const { markMigrationRunning, markMigrationComplete, markMigrationFailed } = require('../dist/portable/migration');
const { getPortableMigrationPath, getPortableQuotaDir } = require('../dist/config/paths');
const { UsageWorkerClient } = require('../dist/main/usageWorkerClient');
const { getRuntimeAgentRoots, setRuntimeAgentRoots } = require('../dist/main/agentRootDiscovery');
const defaultRoots = getRuntimeAgentRoots();
global.smokeReviewRoots = enabled => setRuntimeAgentRoots(enabled
  ? { claudeRoots: [], codexHomes: [path.join(fixtureRoot, 'review-home')] }
  : defaultRoots);
global.smokeTurnRoots = enabled => setRuntimeAgentRoots(enabled
  ? { claudeRoots: [], codexHomes: [path.join(fixtureRoot, 'timing-home')] }
  : defaultRoots);
const { initializeUpdater } = require('../dist/main/updater');
const { openOnboardingWindow } = require('../dist/main/onboardingWindow');
global.smokeOpenOnboarding = () => openOnboardingWindow([]);

app.whenReady().then(async () => {
  const benchmark = process.env.QB_LIVE_BENCH === '1';
  const { notifications } = defaultSettings;
  await saveSettings({
    ...defaultSettings, additionalAccounts: benchmark, openRouterEnabled: benchmark, deepSeekEnabled: benchmark, pinned: true, anonymizeAccounts: true, pricingOfflineMode: true, proxy: { mode: 'off', url: '' },
    notifications: {
      ...notifications,
      rules: {
        ...notifications.rules,
        unexpectedReset: { ...notifications.rules.unexpectedReset, minPreviousPercent: 47 },
      },
    },
  });
  const store = getSharedUsageStore();
  const now = Date.now();
  const count = Number(process.env.QB_SMOKE_EVENTS || 120);
  if (!Number.isSafeInteger(count) || count < 1 || count > 1000000) throw new Error('Invalid synthetic event count');
  const spacing = Math.min(3600_000, 360 * 86400000 / count);
  global.smokeUsageStore = store;
  const timingSession = benchmark ? undefined : await require('./electron-report-fixture.cjs')(fixtureRoot, now - spacing);

  await store.upsert(Array.from({ length: count }, (_, index) => ({
    schemaVersion: 1, id: String(index).padStart(64, '0'), provider: index % 2 ? 'codex' : 'claude',
    occurredAt: new Date(now - (benchmark && index < 600 ? index * 2000 : index * spacing)).toISOString(),
    projectName: index % 4 < 2 ? 'private-alpha' : 'private-beta',
    ...(!benchmark ? { projectId: (index % 4 < 2 ? 'a' : 'b').repeat(64), modelOrigin: 'reported' } : {}),
    model: index === 1 ? 'fixture-unpriced' : index % 2 ? 'gpt-6.3-astra' : 'claude-sonnet-5-5', sessionKey: index === 1 && timingSession ? timingSession : `synthetic-${Math.floor(index / 6)}`,
    source: index % 2 ? 'codex-log' : 'claude-log', synthetic: false,
    inputTokens: 950, outputTokens: 100, cacheReadTokens: 100, cacheCreationTokens: 50, reasoningOutputTokens: 0,
    ...(index === 1 ? {} : {
      costUSD: 0.01, inputCostUSD: 0.007, outputCostUSD: 0.002, cacheReadCostUSD: 0.001, cacheCreationCostUSD: 0,
      ...(!benchmark ? { priceOrigin: index % 2 ? 'historical' : 'recorded' } : {}),
    }),
  })));
  global.smokeSetState = async state => {
    if (state === 'ready') {
      await markMigrationRunning(getPortableMigrationPath());
      await markMigrationComplete(getPortableMigrationPath(), await store.getRevision(), store);
    } else {
      await markMigrationRunning(getPortableMigrationPath());
      if (state === 'failed') await markMigrationFailed(getPortableMigrationPath(), 'ingestion_failed');
    }
  };
  await global.smokeSetState('ready');
  // Only test reports are saved, inside the disposable fixture.
  let privacy;
  dialog.showMessageBox = async options => {
    if (options.title !== 'Export usage report' || options.defaultId !== 0 || options.cancelId !== 2
      || options.buttons[0] !== 'Anonymized export' || options.buttons[1] !== 'Include project names') {
      throw new Error('Unexpected privacy options');
    }
    const response = privacy ?? options.cancelId;
    privacy = undefined;
    return { response };
  };
  let reportFile;
  global.smokeExport = (format, choice = 0) => { privacy = choice; reportFile = path.join(fixtureRoot, format === 'csv' ? 'test.csv' : 'test.json'); };
  global.smokeExportContent = async () => {
    const data = await require('node:fs/promises').readFile(reportFile, 'utf8');
    reportFile = undefined;
    return data;
  };
  dialog.showSaveDialog = async options => options.title === 'Export usage report' && reportFile
    ? { canceled: false, filePath: reportFile } : { canceled: true, filePath: undefined };
  dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  await initializeUpdater();
  if (benchmark) {
    // In-memory logins and counting transport. Block all other egress in this fixture.
    global.bench = { requests: 0, agentReads: 0, agentCalls: 0, accountCalls: 0, partitionReads: 0 };
    // Count actual file reads on this disposable main-process store, excluding metadata and stat calls.
    const files = store.fileSystem;
    store.fileSystem = Object.create(files, {
      readFile: { value(file, ...args) {
        if (path.dirname(file) === store.eventsDir() && /^\d{4}-\d{2}\.jsonl$/.test(path.basename(file))) {
          global.bench.partitionReads++;
        }
        return files.readFile(file, ...args);
      } },
    });
    const types = ['claude', 'codex'];
    const quota = async () => {
      global.bench.requests++;
      return { status: 'ok', windows: [{ name: 'weekly', usedPercent: 51 }] };
    };
    for (const id of types) {
      const provider = require('../dist/providers/' + id);
      provider[id === 'codex' ? 'readCodexAccount' : 'readClaudeAccount'] = quota;
    }
    const ids = ['one', 'two', 'three', 'four', 'five'];
    require('../dist/config/paths').getClaudeCredentialPaths = () => ids;
    const claude = require('../dist/auth/claudeAuth');
    claude.loadClaudeCredentials = async () => ({ sourcePath: ids[0], accessToken: ids[0] });
    claude.readClaudeCredentialsFile = async id => ({ accessToken: id });
    require('../dist/auth/codexAuth').readCodexCandidates = async () => ids.map(id => ({
      credentials: { accountId: id, accessToken: id },
    }));
    process.env.DEEPSEEK_API_KEY = process.env.OPENROUTER_API_KEY = 'synthetic';
    require('../dist/main/httpClient').httpFetch = async url => {
      if (!['https://openrouter.ai/api/v1/key', 'https://api.deepseek.com/user/balance'].includes(url)) throw new Error('Offline fixture');
      global.bench.requests++;
      return Response.json({ data: { usage: 1 }, balance_infos: [{ currency: 'USD', total_balance: '2' }] });
    };
    const { TrayController } = require('../dist/main/tray');
    global.benchTray = new TrayController([], { onRefresh() {}, catchUpAfterIdle() {} }, async () => {});
    global.benchTray.getTray().removeAllListeners();
  }
  const usage = new UsageWorkerClient(getPortableMigrationPath(), {
    getModelPricingBatch: async () => { throw new Error('Offline fixture'); },
  }, getPortableQuotaDir());
  global.smokeReadUsageWindow = () => usage.usageWindow({
    provider: 'codex', since: new Date(0).toISOString(), until: new Date().toISOString(),
  });
  global.smokeController = new DetailsWindowController(() => null, undefined, undefined, {
    readPublicStatus: async () => {
      global.smokeStatusCalls++;
      return [
        { provider: 'claude', state: 'operational', checkedAt: Date.now() },
        { provider: 'codex', state: 'incident', component: 'CLI', title: 'Elevated error rate',
          reportedAt: Date.now() - 1500000, checkedAt: Date.now() },
      ];
    },
    runReports: query => usage.runReports(query),
    allTimeSummary: input => usage.summary(input),
    readAccounts: benchmark ? undefined : async (settings, _, refresh) => [
      ...(settings.additionalAccounts ? [{ provider: 'codex', label: 'Codex · Account 2', metrics: ['5h 10.0% used', 'Week 28.0% used'], status: 'ok' }] : []),
      ...(settings.openRouterEnabled ? [{ provider: 'openrouter', label: 'OpenRouter', metrics: ['Key limit left $25.00', 'Today $1.00'], status: 'ok' }] : []),
      ...(settings.deepSeekEnabled ? [{ provider: 'deepseek', label: 'DeepSeek', metrics: ['Balance USD 12.30'], status: 'ok' }] : []),
    ].map((row, i) => {
      const id = '10000000-0000-4000-8000-00000000000' + i;
      const { bindAccount, loginBinding } = require('../dist/providers/linkedAccounts');
      const reading = { ...row, id, measuredAt: Date.now() - 60000, ...(refresh === id ? { status: 'unavailable' } : {}) };
      return bindAccount(reading, loginBinding(row.provider, { accountId: 'fixture-linked' }));
    }),
  });
  global.smokeController.setNotificationService({
    history: { getRecent: () => [{
      ruleId: 'highUsage', provider: 'claude', firedAt: new Date().toISOString(),
      body: '<span id="unsafe-alert">synthetic</span>', reason: 'Threshold reached',
    }] },
    updateSettings: () => {},
    sendTest: () => {},
  });
  const snapshots = ['claude', 'codex'].map(provider => ({
    provider, status: provider === 'codex' ? 'stale' : 'ok', updatedAt: new Date().toISOString(),
    measuredAt: new Date(now - 3600_000).toISOString(),
    identity: { email: provider + '@example.invalid' },
    costFactor: {
      apiCostUSD: provider === 'claude' ? 1 : 0, subscriptionCostUSD: 20,
      windowLabel: '30d', windowDays: 30, calculationMode: 'fixed',
      tokenUsage: { inputTokens: 950, outputTokens: 100, cacheReadTokens: 100, cacheCreationTokens: 50, totalTokens: 1200, models: [] },
      factor: null, label: 'Pricing unavailable', isEstimate: true, missingPricingModels: ['fixture-unpriced'],
    },
    windows: [{ name: 'fiveHour', usedPercent: 25, windowSeconds: 18000 }, { name: 'weekly', usedPercent: 40, windowSeconds: 604800 }],
  }));
  if (benchmark) {
    global.benchTray.setSnapshots(snapshots);
    const monitor = global.smokeController.agentMonitor;
    const snapshot = monitor.snapshot.bind(monitor);
    monitor.snapshot = (...args) => { global.bench.agentCalls++; return snapshot(...args); };
    const accounts = global.smokeController.linkedAccounts;
    const fetch = accounts.read.bind(accounts);
    accounts.read = (...args) => { global.bench.accountCalls++; return fetch(...args); };
    const read = monitor.read.bind(monitor);
    monitor.read = range => { global.bench.agentReads++; return read(range); };
  }
  await require('./electron-live-fixture.cjs')(global.smokeController, snapshots);
  global.smokeController.notifyUpdate(snapshots);
  global.smokePlanner = enabled => {
    if (!enabled) return global.smokeController.notifyUpdate(snapshots);
    const at = Date.now();
    const later = hours => new Date(at + hours * 3600000).toISOString();
    global.smokeController.notifyUpdate(snapshots.map((snap, index) => ({
      ...snap, status: 'ok', updatedAt: later(0), measuredAt: undefined,
      dailyBaseline: { usedPercent: index ? 20 : 74, at: later(0) },
      resetInventory: index ? { count: 2, expiries: [later(48), later(144)] } : { count: 0, expiries: [] },
      windows: [
        { name: 'fiveHour', usedPercent: 25, windowSeconds: 18000, resetsAt: later(2) },
        { name: 'weekly', usedPercent: index ? 23 : 88, windowSeconds: 604800, resetsAt: later(72),
          pace: index ? null : { stage: 'ahead', etaSeconds: 7200, willLastToReset: false } },
      ],
    })));
  };
  const { TrayMenuWindow } = require('../dist/main/trayMenuWindow');
  const { buildTrayMenu } = require('../dist/main/menu');
  const popup = new TrayMenuWindow(() => { global.smokeFallback = true; });
  global.smokeOpenTray = async (loggedOut) => {
    const providers = ['claude', 'codex'].map(id => ({
      id, displayName: id === 'claude' ? 'Claude' : 'Codex', getAuthHint: async () => 'Click to authenticate',
    }));
    const readings = structuredClone(snapshots);
    readings[0].windows = [{
      name: 'weekly', usedPercent: 32, resetsAt: new Date(Date.now() + 153.5 * 3600000).toISOString(),
      pace: { stage: 'farAhead', deltaPercent: 23, etaSeconds: 30.5 * 3600, willLastToReset: false },
    }];
    const special = loggedOut === 'pinned';
    const model = await buildTrayMenu(special ? global.smokeSpecial : loggedOut ? [] : readings,
      providers, { updateReady: !special, updateVersion: special ? null : '3.0.0' }, { pin: special ? global.smokeSavedPin : null });
    // Record action IDs without opening a terminal, changing login settings or installing an update.
    global.smokeTrayCommand = null;
    for (const id of model.actions.keys()) model.actions.set(id, () => { global.smokeTrayCommand = id; });
    await popup.show(model, { x: 540, y: 800, width: 24, height: 24 });
  };
  global.smokePlanRecomputes = 0;
  global.smokeController.open(() => {}, () => { global.smokePlanRecomputes++; });
}).catch(() => { process.stderr.write('Smoke fixture initialization failed\n'); app.exit(1); });
