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
  await saveSettings({ ...defaultSettings, pinned: true, anonymizeAccounts: true, pricingOfflineMode: true, proxy: { mode: 'off', url: '' } });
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
  global.smokeController.notifyUpdate(['claude', 'codex'].map(provider => ({
    provider, status: provider === 'codex' ? 'stale' : 'ok', updatedAt: new Date().toISOString(),
    measuredAt: new Date(now - 3600_000).toISOString(),
    identity: { email: provider + '@example.invalid' },
    costFactor: {
      apiCostUSD: provider === 'claude' ? 1 : 0, subscriptionCostUSD: 20,
      windowLabel: '30d', windowDays: 30, calculationMode: 'fixed',
      factor: null, label: 'Pricing unavailable', isEstimate: true, missingPricingModels: ['fixture-unpriced'],
    },
    windows: [{ name: 'fiveHour', usedPercent: 25, windowSeconds: 18000 }, { name: 'weekly', usedPercent: 40, windowSeconds: 604800 }],
  })));
  global.smokeController.open(() => { });
}).catch(() => { process.stderr.write('Smoke fixture initialization failed\n'); app.exit(1); });
