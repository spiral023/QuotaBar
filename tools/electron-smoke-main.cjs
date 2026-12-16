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
const { getPortableMigrationPath } = require('../dist/config/paths');
const { initializeUpdater } = require('../dist/main/updater');
const { openOnboardingWindow } = require('../dist/main/onboardingWindow');
global.smokeOpenOnboarding = () => openOnboardingWindow([]);

app.whenReady().then(async () => {
  const { notifications } = defaultSettings;
  await saveSettings({
    ...defaultSettings, pinned: true, anonymizeAccounts: true, pricingOfflineMode: true, proxy: { mode: 'off', url: '' },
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
  await store.upsert(Array.from({ length: count }, (_, index) => ({
    schemaVersion: 1, id: String(index).padStart(64, '0'), provider: index % 2 ? 'codex' : 'claude',
    occurredAt: new Date(now - index * spacing).toISOString(),
    projectName: index % 4 < 2 ? 'private-alpha' : 'private-beta',
    model: index === 1 ? 'fixture-unpriced' : index % 2 ? 'gpt-6.3-astra' : 'claude-sonnet-5-5', sessionKey: `synthetic-${Math.floor(index / 6)}`,
    source: index % 2 ? 'codex-log' : 'claude-log', synthetic: false,
    inputTokens: 950, outputTokens: 100, cacheReadTokens: 100, cacheCreationTokens: 50, reasoningOutputTokens: 0,
    ...(index === 1 ? {} : {
      costUSD: 0.01, inputCostUSD: 0.007, outputCostUSD: 0.002, cacheReadCostUSD: 0.001, cacheCreationCostUSD: 0,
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
  // Native dialogs are deliberately cancelled; archive bytes and rollback are tested separately.
  dialog.showSaveDialog = async () => ({ canceled: true, filePath: undefined });
  dialog.showOpenDialog = async () => ({ canceled: true, filePaths: [] });
  await initializeUpdater();
  global.smokeController = new DetailsWindowController(() => null);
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
  global.smokeController.notifyUpdate(snapshots);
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
    const model = await buildTrayMenu(loggedOut ? [] : readings, providers, { updateReady: true, updateVersion: '3.0.0' });
    // Record action IDs without opening a terminal, changing login settings or installing an update.
    global.smokeTrayCommand = null;
    for (const id of model.actions.keys()) model.actions.set(id, () => { global.smokeTrayCommand = id; });
    await popup.show(model, { x: 540, y: 800, width: 24, height: 24 });
  };
  global.smokePlanRecomputes = 0;
  global.smokeController.open(() => {}, () => { global.smokePlanRecomputes++; });
}).catch(() => { process.stderr.write('Smoke fixture initialization failed\n'); app.exit(1); });
