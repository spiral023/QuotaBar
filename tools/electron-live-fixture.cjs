const path = require('node:path');
const assert = require('node:assert/strict');
const { getAppConfigDir, getPortableQuotaDir } = require('../dist/config/paths');
const { loadSettings } = require('../dist/config/settings');
const { normalizeCodexUsageResponse } = require('../dist/providers/codex');
const { normalizeClaudeUsageResponse } = require('../dist/providers/claude');
const { appendQuotaSnapshots } = require('../dist/portable/quotaStore');

module.exports = async function installLiveFixture(controller, originals) {
  const root = process.env.QB_FIXTURE_ROOT;
  assert.ok(root && path.basename(root).startsWith('quotabar-smoke-'));
  assert.equal(getAppConfigDir(), path.join(root, '.quotabar-win'));
  assert.equal(getPortableQuotaDir(), path.join(root, '.quotabar-win', 'quota'));
  await controller.setupAccounts(await loadSettings(), pin => { global.smokePin = pin; });
  global.smokeStatusCalls = 0;
  let loaded = false;
  const now = Math.floor(Date.now() / 1000) * 1000;
  const at = hours => new Date(now + hours * 3600000).toISOString();
  const codexWindow = (used_percent, hours, duration) => ({
    used_percent, reset_at: Date.parse(at(hours)) / 1000, limit_window_seconds: duration * 3600,
  });
  const claudeWindow = (utilization, hours) => ({ utilization, resets_at: at(hours) });
  const codex = normalizeCodexUsageResponse({
    plan_type: 'pro',
    rate_limit: { primary_window: codexWindow(30, 2, 5), secondary_window: codexWindow(33, 72, 168) },
    additional_rate_limits: [{ limit_name: 'Codex Spark', rate_limit: { primary_window: codexWindow(99, 1, 5) } }],
    credits: { balance: '42.50', expires_at: at(240) },
  }, { accountId: 'fixture-primary', email: 'personal@example.invalid' });
  codex.updatedAt = at(-0.05);
  codex.windows[1].pace = {
    stage: 'behind', expectedUsedPercent: 57, deltaPercent: -24, willLastToReset: true, etaSeconds: null,
  };
  codex.windowBudget = { learning: false, windowsPerWeek: 6, usedWindows: 1.98, remainingWindows: 4.02 };
  const claude = normalizeClaudeUsageResponse({
    five_hour: claudeWindow(25, 3), seven_day: claudeWindow(46, 60),
    seven_day_opus: claudeWindow(81, 60), seven_day_sonnet: claudeWindow(17, 60),
    extra_usage: { used_credits: 1250, monthly_limit: null, is_enabled: true },
  }, { rateLimitTier: 'max' });
  Object.assign(claude, {
    identity: { accountId: 'fixture-claude', email: 'team@example.invalid' },
    status: 'stale', errorKind: 'network', errorCode: 'TIMEOUT', measuredAt: at(-1.75), updatedAt: at(0),
    windowBudget: { learning: true, sampleFivePct: 20 },
  });
  global.smokeSpecial = [claude, codex];
  global.smokeLive = async mode => {
    if (!loaded) {
      const rows = [];
      for (let i = 0; i <= 192; i++) {
        const hour = -96 + i / 2;
        if (hour < -21 && hour > -30 || hour >= -0.05) continue;
        const pct = hour < -58 ? Math.round(i * 0.6) : Math.round((hour + 58) * 33 / 58);
        rows.push({ kind: 'snapshot', provider: 'codex', fetchedAt: at(hour), planType: 'pro',
          status: 'ok', windows: [{ name: 'weekly', usedPercent: pct, resetsAt: at(72) }] });
        if (hour < -1.75) rows.push({ kind: 'snapshot', provider: 'claude', fetchedAt: at(hour), planType: 'max',
          status: 'ok', windows: [{ name: 'weekly', usedPercent: Math.round(i * 0.24), resetsAt: at(60) }] });
      }
      await appendQuotaSnapshots(getPortableQuotaDir(), rows);
      loaded = true;
    }
    const next = structuredClone(global.smokeSpecial);
    if (mode === 'restore') return controller.notifyUpdate(originals);
    if (mode === 'switched') next[1].identity = { accountId: 'fixture-new', email: 'other@example.invalid' };
    if (mode === 'retry') Object.assign(next[1], { status: 'stale', retryAt: Date.now() + 180000, measuredAt: at(-0.05) });
    if (mode === 'scoped') {
      next[0] = normalizeClaudeUsageResponse({ seven_day_sonnet: claudeWindow(77, 60) });
      next[1] = normalizeCodexUsageResponse({ credits: { balance: 0 } });
    }
    if (mode === 'auth') {
      next[0] = { provider: 'claude', status: 'not_authenticated', windows: [], updatedAt: at(0) };
      next[1] = { provider: 'codex', status: 'error', windows: [], updatedAt: at(0), errorKind: 'dns', errorCode: 'ENOTFOUND' };
    }
    controller.notifyUpdate(next);
  };
};
