const assert = require('node:assert/strict');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const { isDeepStrictEqual } = require('node:util');

const capture = (page, output, file) => page.screenshot({ animations: 'disabled', path: path.join(output, file + '.png') });

async function select(page, tab, section) {
  const view = page.locator(`#${tab}-content`);
  await view.locator(`[data-section="${section}"]`).click();
  await view.locator(`[data-pane~="${section}"]`).waitFor({ state: 'visible' });
  assert.equal(await view.evaluate(el => el.scrollWidth > el.clientWidth + 1), false, `${tab}/${section} overflows`);
}

async function motion(page) {
  // Query animations in their first frame, independent of the test machine's frame rate.
  for (const reducedMotion of ['no-preference', 'reduce']) {
    await page.emulateMedia({ reducedMotion });
    await page.click('#tab-notifications');
    await page.waitForSelector('.notif-seg-btn[data-seg="rules"].active');
    const indicators = await page.evaluate(async () => {
      const move = async selector => {
        const button = document.querySelector(selector);
        button.click();
        await new Promise(resolve => requestAnimationFrame(resolve));
        return button.getAnimations({ subtree: true }).map(a => a.effect.pseudoElement).filter(Boolean);
      };
      const segment = await move('.notif-seg-btn[data-seg="history"]');
      await move('.notif-seg-btn[data-seg="rules"]');
      const tab = await move('#tab-live');
      return { tab, segment };
    });
    const reduce = reducedMotion === 'reduce';
    assert.deepEqual(indicators.tab, reduce ? [] : ['::after']);
    assert.deepEqual(indicators.segment, reduce ? [] : ['::before']);
    const changed = await page.evaluate(() => {
      const update = usedPercent => QB.renderLive([{ provider: 'claude', status: 'ok',
        windows: [{ name: 'fiveHour', usedPercent }, { name: 'weekly', usedPercent: 40 }] }]);
      update(25);
      update(32);
      const animated = selector => document.querySelector(selector).getAnimations().length;
      return [animated('[data-limit="fiveHour"] .bar-fill'), animated('[data-limit="fiveHour"] strong'),
        animated('[data-limit="weekly"] .bar-fill'), animated('[data-limit="weekly"] strong')];
    });
    assert.deepEqual(changed, reduce ? [0, 0, 0, 0] : [1, 1, 0, 0]);
  }
  await page.emulateMedia({ reducedMotion: null });
}

async function live(page, output) {
  await page.click('#tab-live');
  await page.click('[data-fold="agents"]');
  await page.waitForSelector('#agent-list .agent-grid strong');
  assert.match(await page.textContent('#agent-list'), /Project \d+/);
  assert.doesNotMatch(await page.innerHTML('#agent-monitor'), /private-alpha|private-beta|synthetic-/);
  await page.locator('#agent-monitor').evaluate(el => el.scrollIntoView({ block: 'center' }));
  await capture(page, output, 'live-agents');
  // Simulate malformed project labels and a session with both anomalies.
  const alertRow = await page.evaluate(async () => {
    const ipc = QB.ipc;
    const [agent] = await ipc.invoke('agents:get');
    try {
      QB.ipc = { ...ipc, invoke: async () => [{
        ...agent, project: 'fixture-private', burnFactor: 3.2, cacheDrop: { before: 99, after: 68 },
      }] };
      await QB.refreshAgents();
      return document.getElementById('agent-monitor').innerHTML;
    } finally {
      QB.ipc = ipc;
      await QB.refreshAgents();
    }
  });
  assert.doesNotMatch(alertRow, /fixture-private/);
  assert.match(alertRow, /3.2× token rate/);
  assert.match(alertRow, /Cache 99% → 68%/);
  await page.click('#agent-alerts');
  await page.waitForSelector('#notif-count');
  await page.waitForSelector('[data-rule-id="burnRateSpike"]');
  await page.click('#tab-live');
  const card = page.locator('#content [data-provider-card][data-provider="claude"]');
  await card.press('Alt+ArrowRight');
  await page.waitForFunction(() => QB.settings.providerOrder[0] === 'codex');
  await card.press('Alt+ArrowLeft');
  await page.waitForFunction(() => QB.settings.providerOrder[0] === 'claude');
  await card.locator('.b-token-info').focus();
  await page.waitForFunction(() => document.getElementById('qb-portal-tip')?.textContent.includes('Cache write · 50'));
  assert.match(await page.textContent('#qb-portal-tip'), /Total · 1,200/);
  await card.locator('.card-detail').click();
  await page.waitForSelector('#wbc-claude');
  await page.click('#live-head [data-wb-toggle="wbc-codex"]');
  assert.equal(await page.isVisible('#wbc-claude'), false);
  assert.equal(await page.isVisible('#wbc-codex'), true);
  await page.click('#live-head [data-live-action="back"]');
  assert.equal(await page.locator('[data-provider-card]:visible').count(), 2);
}

async function planner(page, output, electron) {
  await page.click('#tab-live');
  await electron.evaluate(() => global.smokePlanner(true));
  await page.waitForFunction(() => document.getElementById('planner-advice').textContent.includes('Consider Codex'));
  const panel = page.locator('#workload-planner');
  assert.match(await panel.textContent(), /Saved resets · 2/);
  assert.match(await panel.textContent(), /within 72 hours/);
  assert.match(await panel.textContent(), /14\.0% used today/);
  await panel.evaluate(el => el.scrollIntoView({ block: 'center' }));
  assert.match(await panel.textContent(), /% of daily target/);
  await capture(page, output, 'workload-advisor');
  await page.click('#planner-settings');
  await page.waitForFunction(() => document.getElementById('inp-weekend').value === '100');
  await page.fill('#inp-reserve', '12');
  await page.fill('#inp-weekend', '50');
  await page.uncheck('#tog-resets');
  await page.check('#tog-accounts');
  await page.check('#tog-openrouter');
  await page.check('#tog-deepseek');
  await page.click('#btn-save');
  await page.waitForFunction(() => document.getElementById('btn-save').textContent.includes('Saved'));
  const saved = await page.evaluate(() => QB.ipc.invoke('settings:get'));
  assert.equal(saved.budgetReservePercent, 12);
  assert.equal(saved.weekendWeightPercent, 50);
  assert.equal(saved.trackResetCredits, false);
  await page.click('#btn-back');
  assert.doesNotMatch(await panel.textContent(), /Saved resets|within 72 hours/);
  await page.waitForSelector('#linked-readings .linked-ok');
  const accounts = await page.textContent('#linked-readings');
  assert.match(accounts, /Codex · Account 2/);
  assert.match(accounts, /OpenRouter/);
  assert.match(accounts, /DeepSeek/);
  await page.locator('#linked-accounts').evaluate(el => el.scrollIntoView({ block: 'center' }));
  assert.match(accounts, /Last success/);
  const buttons = page.locator('#linked-readings [data-refresh-account]');
  assert.equal(await buttons.count(), 3);
  await buttons.first().click();
  await page.waitForFunction(() => document.getElementById('linked-readings').textContent.includes('Stale'));
  assert.equal(await page.locator('#linked-readings .linked-ok').count(), 2);
  assert.match(await page.textContent('#linked-readings'), /5h 10.0% used/);
  assert.equal(await page.textContent('#footer-ts'), '1 additional account stale');
  await capture(page, output, 'additional-accounts');
  await electron.evaluate(() => global.smokePlanner(false));
  await page.waitForFunction(() => !document.querySelector('[data-plan-provider="codex"]'));
}

// waitForFunction treats an async predicate's Promise as truthy even when
// the eventual value is false. Await each IPC result before deciding to reload.
async function waitForSavedPanels(page, key, expected) {
  const deadline = Date.now() + 10000;
  let actual;
  do {
    actual = await page.evaluate(async field => (await QB.ipc.invoke('settings:get')).liveLayout[field], key);
    if (isDeepStrictEqual(actual, expected)) return;
    await pause(50);
  } while (Date.now() < deadline);
  assert.deepEqual(actual, expected, 'Saved Live layout: ' + key);
}

async function layout(page, output, electron) {
  await page.click('#tab-live');
  await page.click('#live-customize');
  await page.waitForSelector('#live-layout-dialog[open]');
  await capture(page, output, 'live-customize');
  await page.uncheck('#layout-costs');
  await page.keyboard.press('Escape');
  assert.equal(await page.isVisible('#content .b-cost >> nth=0'), true);
  await page.click('#live-customize');
  await page.uncheck('#layout-costs');
  for (const key of ['accounts', 'advisor', 'agents', 'stats']) await page.uncheck('[data-panel="' + key + '"]');
  await page.click('#layout-save');
  await waitForSavedPanels(page, 'hidden', ['accounts', 'advisor', 'agents', 'stats']);
  for (const selector of ['#linked-accounts', '#workload-planner', '#agent-monitor', '#right-panel', '#content .b-cost']) {
    assert.equal(await page.locator(selector).first().isVisible(), false, selector);
  }
  assert.equal(await page.locator('[data-provider-card]:visible').count(), 2);
  await page.waitForSelector('[data-provider="codex"] .card-head .b-stale');
  await page.waitForSelector('[data-provider="codex"] .reading-note [data-live-action="refresh"]');
  const inactive = await page.evaluate(async () => {
    const calls = [];
    const old = QB.ipc;
    try {
      QB.ipc = { ...old, invoke: async channel => { calls.push(channel); return []; } };
      await QB.refreshAgents();
      await QB.refreshAccounts();
      QB.refreshLiveStats();
      return calls;
    } finally { QB.ipc = old; }
  });
  assert.deepEqual(inactive, []);
  await capture(page, output, 'live-limits-only');
  await page.click('#live-customize');
  await page.click('#layout-all');
  await page.click('#layout-save');
  await page.waitForSelector('#linked-readings .linked-ok');
  for (const key of ['accounts', 'advisor', 'stats']) {
    await page.click('[data-fold="' + key + '"]');
  }
  const agents = page.locator('[data-fold="agents"]');
  if (await agents.getAttribute('aria-expanded') === 'true') await agents.press('Enter');
  await waitForSavedPanels(page, 'collapsed', ['accounts', 'advisor', 'agents', 'stats']);
  await page.reload();
  await page.waitForSelector('#live-customize:enabled');
  await page.waitForFunction(() => document.getElementById('agent-summary').textContent.includes('30m'));
  assert.equal(await agents.getAttribute('aria-expanded'), 'false');
  for (const selector of ['#accounts-body', '#advisor-body', '#agents-body', '#agent-list', '#stats-body .qs-grid']) {
    assert.equal(await page.isVisible(selector), false, selector);
  }
  assert.equal(await page.locator('#agent-list *').count(), 0);
  assert.equal(await page.locator('#linked-readings *').count(), 0);
  await capture(page, output, 'live-folded');
  await agents.click();
  await page.waitForSelector('#agent-list .agent-grid strong');
  await waitForSavedPanels(page, 'collapsed', ['accounts', 'advisor', 'stats']);
  await page.reload();
  await page.waitForSelector('#agent-list .agent-grid strong');
  assert.equal(await agents.getAttribute('aria-expanded'), 'true');
  await agents.press('Space');
  await page.waitForFunction(() => !document.querySelector('#agent-list *'));
  for (const key of ['accounts', 'advisor', 'stats']) await page.click('[data-fold="' + key + '"]');
  await page.waitForSelector('#linked-readings .linked-ok');
  await page.waitForSelector('#stats-body .qs-grid');
  await waitForSavedPanels(page, 'collapsed', ['agents']);
  await electron.evaluate(() => global.smokeController.hide());
  await page.waitForFunction(() => QB.windowVisible === false, null, { polling: 100 });
  await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].show());
  await page.waitForSelector('#linked-readings .linked-ok');
}

async function analysis(page, output, electron) {
  await page.click('#tab-analytics');
  await select(page, 'analytics', 'overview');
  const plot = () => page.evaluate(() => Chart.getChart(document.getElementById('an-line-canvas')).config.type);
  const oldType = await plot();
  await page.click('#an-plot');
  assert.notEqual(await plot(), oldType);
  await page.click('#an-plot');
  const label = await page.textContent('#an-range-label');
  await page.click('#an-range');
  assert.equal(await page.locator('#an-dialog [data-preset]').count(), 6);
  await page.click('#an-dialog [data-preset="7d"]');
  await page.click('#an-dialog .dialog-cancel');
  assert.equal(await page.textContent('#an-range-label'), label);
  // Change scope in the same event loop turn as a range request, while the
  // report's DOM is still replaced by the loading indicator.
  await page.evaluate(() => {
    document.getElementById('an-range').click();
    document.querySelector('#an-dialog [data-preset="7d"]').click();
    document.getElementById('an-apply').click();
    document.querySelector('#an-provider-pills [data-prov="codex"]').click();
  });
  await page.waitForSelector('#an-line-canvas');
  assert.equal(await page.textContent('#an-provider-label'), 'Codex');
  await page.click('#an-range');
  await page.click('#an-dialog [data-preset="30d"]');
  await page.click('#an-dialog [data-provider="all"]');
  await page.click('#an-apply');
  await page.waitForSelector('#an-line-canvas');
  await select(page, 'analytics', 'patterns');
  await page.click('#an-clock');
  assert.equal(await page.isVisible('#an-hour-heatmap'), true);
  await page.click('#an-grid');
  await page.click('#an-pattern-mode [data-pattern="calls"]');
  assert.equal(await page.isVisible('#an-matrix'), true);
  assert.match(await page.textContent('#an-days-label'), /calls/i);
  await select(page, 'analytics', 'efficiency');
  await page.click('#an-plans');
  await page.waitForSelector('[data-act="add"]');

  await page.click('#tab-models');
  await select(page, 'models', 'benchmarks');
  await page.click('#mod-methodology');
  assert.equal(await page.isVisible('#mod-method-info'), true);
  await select(page, 'models', 'distribution');
  const metrics = page.locator('#mod-metric-pills [data-metric]');
  assert.equal(await metrics.count(), 7);
  for (const metric of await metrics.all()) {
    await metric.click();
    assert.equal(await metric.evaluate(el => el.classList.contains('active')), true);
  }
  await page.click('#mod-settings');
  await page.waitForSelector('#view-settings');
  await page.fill('#inp-min-share', '1');
  await page.click('#btn-save');
  await page.waitForFunction(() => document.getElementById('btn-save').textContent.includes('Saved'));
  await page.click('#btn-back');
  await page.waitForFunction(() => document.getElementById('mod-stack-source')?.textContent.includes('1%'));
  await page.click('#tab-history');
  await select(page, 'history', 'projects');
  await page.waitForSelector('.hr-comparison-item');
  assert.equal(await page.locator('.hr-comparison-item').count(), 2);
  assert.doesNotMatch(await page.innerHTML('#hr-comparison'), /private-alpha|private-beta|synthetic-/);
  const project = page.locator('.hr-comparison-item').first();
  const amount = await project.locator('summary > span:last-child').textContent();
  await project.locator('summary').click();
  assert.match(await project.textContent(), /Claude/);
  assert.match(await project.textContent(), /Codex/);
  await capture(page, output, 'project-costs');
  await page.selectOption('#hr-export', 'json');
  await page.waitForFunction(() => !document.getElementById('hr-export').disabled);
  assert.equal(await page.textContent('#hr-export-status'), '');
  await electron.evaluate(() => global.smokeExport('json'));
  await page.selectOption('#hr-export', 'json');
  await page.waitForFunction(() => document.getElementById('hr-export-status').textContent.includes('JSON report saved'));
  const text = await electron.evaluate(() => global.smokeExportContent());
  assert.doesNotMatch(text, /private-alpha|private-beta|synthetic-/);
  const report = JSON.parse(text);
  assert.equal(report.rows.length, 4);
  assert.equal(report.totals.partialPricing, true);
  assert.equal(report.view, 'projects');
  await project.locator('button').click();
  await page.waitForSelector('#hr-kpi-tokens');
  assert.equal(await page.locator('.hr-kpi-val').first().textContent(), amount.replace(/\*$/, ''));
  if (amount.endsWith('*')) {
    assert.equal(await page.locator('.hr-kpi-lbl').first().textContent(), 'Known API cost');
    assert.equal(await page.isVisible('.hr-pricing'), true);
  }
  await select(page, 'history', 'sessions');
  await page.waitForSelector('#hr-day .hr-project');
  assert.match(await page.locator('#hr-day .hr-last').first().textContent(), /^Last \d\d:\d\d$/);
  assert.equal(await page.locator('#hr-day .hr-project').count(), 1);
  await electron.evaluate(() => global.smokeExport('csv'));
  await page.selectOption('#hr-export', 'csv');
  await page.waitForFunction(() => document.getElementById('hr-export-status').textContent.includes('CSV report saved'));
  const csv = await electron.evaluate(() => global.smokeExportContent());
  assert.match(csv, /"Session 1"/);
  assert.doesNotMatch(csv, /private-alpha|private-beta|synthetic-/);
  assert.equal(new Set(csv.match(/Project \d+/g)).size, 1);
  await electron.evaluate(() => global.smokeExport('json', 1));
  await page.selectOption('#hr-export', 'json');
  await page.waitForFunction(() => document.getElementById('hr-export-status').textContent.includes('JSON report saved'));
  const named = await electron.evaluate(() => global.smokeExportContent());
  assert.match(named, /private-alpha|private-beta/);
  assert.doesNotMatch(named, /synthetic-/);
  assert.equal(await page.evaluate(async () => (await QB.ipc.invoke('settings:get')).anonymizeAccounts), true);
  await page.click('#hr-clear-project');
  await page.waitForSelector('#hr-day .hr-project');
  await select(page, 'history', 'table');
  await page.locator('[data-token-row]').first().focus();
  await page.waitForFunction(() => document.getElementById('qb-portal-tip')?.textContent.includes('Cache Create'));
  await page.click('#hr-range');
  await page.click('#hr-dialog [data-preset="7d"]');
  await page.click('#hr-dialog [data-resolution="weekly"]');
  await page.click('#hr-dialog [data-provider="claude"]');
  await page.click('#hr-apply');
  await page.waitForSelector('#hr-agg-pills [data-agg=weekly][aria-pressed=true]');
  await select(page, 'history', 'projects');
  await page.waitForSelector('.hr-comparison-item');
  assert.doesNotMatch(await page.textContent('#hr-comparison'), /Codex|private-alpha|private-beta/);
  await select(page, 'history', 'table');
  assert.equal(await page.textContent('#hr-provider-label'), 'Claude');
  await page.click('#hr-range');
  await page.keyboard.press('Escape');
  assert.equal(await page.isVisible('#hr-dialog'), false);
}

async function alerts(page) {
  await page.click('#tab-notifications');
  await page.click('[data-category="0"]');
  const threshold = page.locator('.notif-extra-field[data-rule="highUsage"]');
  assert.equal(await page.locator('.notif-rule-toggle').count(), 13);
  assert.equal(await page.isVisible('#notif-savebar'), false);
  await page.click('[data-category="2"]');
  await page.check('.notif-rule-toggle[data-rule="burnRateSpike"]');
  assert.equal(await page.isVisible('#notif-savebar'), true);
  await page.fill('input[data-key="factor"]', '2.5');
  await page.click('[data-category="3"]');
  await page.check('.notif-rule-toggle[data-rule="cacheHitDrop"]');
  await page.fill('input[data-key="codexThresholdPercent"]', '84');
  await page.click('[data-category="0"]');
  const cooldown = page.locator('.notif-cooldown-field[data-rule="resetCreditExpiry"]');
  const display = page.locator('[data-rule-id="resetCreditExpiry"] .cooldown-display');
  assert.equal(await display.textContent(), '24 h');
  await cooldown.focus();
  assert.equal(await display.isVisible(), false);
  assert.equal(await cooldown.inputValue(), '1440');
  await cooldown.fill('90');
  await cooldown.blur();
  assert.equal(await display.textContent(), '90 min');
  await cooldown.fill('120');
  await cooldown.blur();
  assert.equal(await display.textContent(), '2 h');
  await page.check('.notif-rule-toggle[data-rule="resetCreditExpiry"]');
  await threshold.fill('87');
  // Simulate a Windows toast muting another rule while a draft is open.
  await page.evaluate(() => QB.ipc.invoke('notification:settings:save', {
    rules: { unexpectedReset: { enabled: false } },
  }));
  await page.click('#tab-history');
  await page.click('#tab-notifications');
  assert.equal(await threshold.inputValue(), '87');
  await page.click('[data-category="-1"]');
  await page.check('#notif-quiet-enabled');
  await page.fill('#notif-quiet-start', '23:15');
  await page.fill('#notif-quiet-end', '05:30');
  await page.click('#notif-gap-pills [data-gap="15"]');
  await page.click('#notif-save-btn');
  await page.waitForFunction(() => document.getElementById('notif-save-btn').textContent === 'Saved');
  const saved = await page.evaluate(async () => (await QB.ipc.invoke('settings:get')).notifications);
  assert.equal(saved.rules.highUsage.thresholdPercent, 87);
  assert.equal(saved.rules.resetCreditExpiry.enabled, true);
  assert.equal(saved.rules.resetCreditExpiry.cooldownMinutes, 120);
  assert.equal(saved.rules.burnRateSpike.factor, 2.5);
  assert.equal(saved.rules.burnRateSpike.enabled, true);
  assert.equal(saved.rules.cacheHitDrop.codexThresholdPercent, 84);
  assert.equal(saved.rules.cacheHitDrop.claudeThresholdPercent, 98);
  assert.equal(saved.rules.cacheHitDrop.enabled, true);
  assert.equal(saved.rules.unexpectedReset.minPreviousPercent, 47);
  assert.equal(saved.rules.unexpectedReset.enabled, false);
  assert.equal(await page.isChecked('.notif-rule-toggle[data-rule="unexpectedReset"]'), false);
  assert.equal(saved.minimumGapMinutes, 15);
  assert.deepEqual(saved.quietHours, { enabled: true, start: '23:15', end: '05:30' });
  await page.click('[data-category="0"]');
  await threshold.fill('92');
  await page.click('[data-seg="history"]');
  await page.waitForSelector('.notif-hist-mute');
  assert.match(await page.textContent('#notif-history-list'), /synthetic/);
  assert.equal(await page.locator('#unsafe-alert').count(), 0);
  await page.click('.notif-hist-mute');
  await page.waitForFunction(() => !document.querySelector('.notif-rule-toggle[data-rule="highUsage"]').checked);
  await page.click('[data-seg="rules"]');
  assert.equal(await threshold.inputValue(), '92');
  await page.click('#notif-discard-btn');
  await page.waitForFunction(() => document.querySelector('.notif-extra-field[data-rule="highUsage"]').value === '87');
  assert.equal(await page.isChecked('.notif-rule-toggle[data-rule="highUsage"]'), false);
}

async function plans(page, output) {
  const saved = () => page.evaluate(() => QB.ipc.invoke('plans:get'));
  await page.click('#tab-plans');
  await page.click('[data-act="add"][data-prov="claude"]');
  await page.fill('#pl-name', '');
  await page.click('#pl-ok');
  assert.equal(await page.isVisible('#pl-err'), true);
  await page.click('[data-name="Pro"]');
  await page.fill('#pl-amount', '20.49');
  await page.click('#pl-start-begin');
  await page.waitForFunction(() => !document.getElementById('pl-start-begin').disabled);
  assert.match(await page.inputValue('#pl-start'), /T00:00$/);
  await page.fill('#pl-start', '2020-03-02T12:23');
  await page.click('#pl-ok');
  await page.click('[data-act="change"]');
  await page.fill('#pl-start', '2019-01-01T10:00');
  await page.click('#pl-ok');
  assert.equal(await page.locator('#pl-start-begin').count(), 0);
  assert.equal(await page.getAttribute('#pl-start', 'aria-invalid'), 'true');
  assert.match(await page.textContent('#pl-start-error'), /Earliest start: 02 Mar 2020.*12:24/);
  await page.fill('#pl-amount', '22.80');
  await page.click('[data-cur="EUR"]');
  assert.ok(await page.textContent('#pl-fx-preview'));
  await capture(page, output, 'plan-change');
  await page.fill('#pl-start', '2022-05-01T04:05');
  assert.equal(await page.isVisible('#pl-start-error'), false);
  await page.click('[data-cur="USD"]');
  await page.click('#pl-ok');
  await page.waitForSelector('#pl-ok', { state: 'detached' });
  const periods = (await saved()).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  assert.equal(periods.length, 2);
  assert.equal(periods[0].amount, 20.49);
  assert.equal(periods[0].endsAt, periods[1].startsAt);
  assert.equal(periods[1].amount, 22.8);
  assert.equal(periods[1].endsAt, null);
  await page.click(`[data-act="edit"][data-id="${periods[1].id}"]`);
  assert.equal(await page.inputValue('#pl-start'), '2022-05-01T04:05');
  await page.fill('#pl-name', 'Annual');
  await page.keyboard.press('Escape');
  assert.deepEqual((await saved()).find(p => p.id === periods[1].id), periods[1]);
  // Changing the price on a fixed term must not turn it into an ongoing subscription.
  await page.click(`[data-act="edit"][data-id="${periods[1].id}"]`);
  await page.fill('#pl-end', '2099-01-01T10:00');
  await page.click('#pl-ok');
  await page.waitForSelector('#pl-ok', { state: 'detached' });
  await page.click('[data-act="change"]');
  assert.equal(await page.inputValue('#pl-end'), '2099-01-01T10:00');
  await page.fill('#pl-start', '2023-01-01T10:00');
  await page.fill('#pl-amount', '25.00');
  await page.click('#pl-ok');
  await page.waitForSelector('#pl-ok', { state: 'detached' });
  const changed = (await saved()).find(p => p.amount === 25);
  assert.equal(changed.endsAt, new Date('2099-01-01T10:00').toISOString());
  // One partially priced provider prevents the combined ROI. The Claude-only
  // report must use the changed plan as soon as the user returns to Analytics.
  await page.click('#tab-analytics');
  await select(page, 'analytics', 'efficiency');
  await page.click('#an-provider summary');
  await page.click('#an-provider-pills [data-prov="claude"]');
  await page.waitForFunction(() => document.querySelector('#an-return')?.textContent.includes('×'));
  assert.doesNotMatch(await page.textContent('#an-return'), /Set up a plan/);
  await select(page, 'analytics', 'overview');
  await page.click('#an-ctype-pills [data-ctype=roi]');
  await page.click('#an-agg-pills [data-agg=hourly]');
  await page.waitForFunction(() => document.getElementById('an-line-title').textContent.includes('Daily'));
  assert.equal(await page.isVisible('#an-noplan-chip'), false);
  assert.ok(await page.evaluate(() => Chart.getChart(document.getElementById('an-line-canvas'))
    .data.datasets.some(series => series.data.some(n => n > 0))));
  await page.click('#an-ctype-pills [data-ctype=tokens]');
  assert.match(await page.textContent('#an-line-title'), /Hourly tokens/);
}

async function portable(electron, page, output) {
  await page.click('#tab-system');
  await select(page, 'system', 'portable');
  await electron.evaluate(({ dialog }) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [process.env.QB_FIXTURE_ROOT + '/Test archive.zip'] });
  });
  await page.click('#sys-import-portable-data');
  await page.waitForSelector('#sys-import-portable-panel');
  const prompt = await page.textContent('#sys-import-portable-panel');
  assert.match(prompt, /Test archive\.zip/);
  assert.doesNotMatch(prompt, /quotabar-smoke-/);
  await page.click('#sys-import-portable-cancel');
  assert.equal(await page.isVisible('#sys-import-portable-panel'), false);
  await page.click('#sys-delete-toggle');
  assert.equal(await page.isDisabled('#sys-delete-confirm'), true);
  await page.click('[data-delete-group="logs"]');
  await page.click('[data-delete-group="cache"]');
  await page.click('#sys-delete-confirm');
  await page.click('[data-omit="logs"]');
  assert.equal(await page.locator('#sys-del-step-confirm [data-omit]').count(), 1);
  assert.equal((await page.textContent('#sys-del-execute')).trim(), 'Delete cache');
  assert.equal(await page.textContent('.sys-del-con-size'), '1 item · 0 B');
  assert.equal(await page.isEnabled('#sys-del-execute'), true);
  await capture(page, output, 'review-cleanup');
  await page.click('#sys-del-back');
  assert.equal(await page.getAttribute('[data-delete-group="logs"]', 'aria-pressed'), 'false');
  assert.equal(await page.getAttribute('[data-delete-group="cache"]', 'aria-pressed'), 'true');
  await page.click('#sys-delete-cancel');
  assert.equal(await page.isVisible('#sys-delete-panel'), false);
}

exports.dashboard = async (electron, page, output) => {
  await motion(page);
  await electron.evaluate(() => global.smokePlanner(false));
  await page.waitForSelector('#content .b-stale');
  for (const test of [live, analysis, alerts, plans, planner, layout]) {
    await test(page, output, electron);
    process.stdout.write(`Design flow verified: ${test.name}\n`);
  }
  assert.ok(await electron.evaluate(() => global.smokePlanRecomputes) >= 2);
  await portable(electron, page, output);
  process.stdout.write('Design flow verified: portable\n');
};

exports.compact = async page => {
  assert.equal(await page.evaluate(() => {
    const view = document.getElementById('view-dashboard').getBoundingClientRect();
    const elements = document.querySelectorAll('#content [data-limit], #content [data-live-action="refresh"]');
    return elements.length === 5 && [...elements].every(element => {
      const box = element.getBoundingClientRect();
      return box.height > 0 && box.top >= view.top && box.bottom <= view.bottom;
    });
  }), true, 'Both provider limits and the stale refresh action fit without scrolling');
  await page.click('#live-customize');
  await page.waitForSelector('#live-layout-dialog[open]');
  assert.equal(await page.locator('#live-layout-dialog').evaluate(el => el.scrollWidth > el.clientWidth), false);
  await page.click('#layout-cancel');
  if (await page.getAttribute('#insights-toggle', 'aria-expanded') === 'false') await page.click('#insights-toggle');
  await page.click('#ins-sparkline');
  await page.waitForSelector('#window-pill-grid');
  await page.click('#window-pill-grid [data-win="7d"]');
  await page.waitForFunction(() => document.getElementById('qs-api-cost-lbl')?.dataset.window === '7d');
  await page.click('#insights-toggle');
  assert.equal(await page.isVisible('#right-panel'), false);
  for (const [tab, sections] of Object.entries({
    analytics: ['overview', 'activity', 'patterns', 'efficiency', 'windows'],
    models: ['distribution', 'benchmarks', 'tokens', 'details'],
    history: ['chart', 'table', 'projects', 'sessions'],
    system: ['overview', 'paths', 'roots', 'portable', 'updates'],
  })) {
    await page.click('#tab-' + tab);
    for (const section of sections) await select(page, tab, section);
  }
  await page.click('#tab-notifications');
  await page.selectOption('#notif-category', '0');
  await page.click('[data-rule-id="highUsage"] .notif-expand');
  await page.waitForSelector('.notif-extra-field[data-rule="highUsage"]');
  await page.click('#tab-plans');
  await page.click('[data-act="add"][data-prov="codex"]');
  await page.click('#pl-cancel');
  await page.click('#tab-live');
  process.stdout.write('Compact views and settings verified\n');
};

exports.tray = async (electron, output) => {
  let readingsHeight;
  let page;
  for (const loggedOut of [false, true]) {
    const opened = page ? Promise.resolve(page) : electron.waitForEvent('window');
    await electron.evaluate((_, value) => global.smokeOpenTray(value), loggedOut);
    page = await opened;
    const nativeVisible = () => electron.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().some(w => w.webContents.getURL().endsWith('/tray.html') && w.isVisible()));
    const waitVisible = async visible => {
      for (let i = 0; i < 100; i++) {
        if (await nativeVisible() === visible) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail('Unexpected native popup visibility');
    };
    await waitVisible(true);
    page.setDefaultTimeout(10000);
    await page.waitForSelector('[data-command="dashboard"]:focus');
    assert.equal(await page.locator('#tray-actions [data-command]').count(), 8);
    assert.equal(await page.evaluate(() => QB.ipc.invoke('settings:get').then(() => false, () => true)), true);
    assert.equal(await page.isVisible('[data-command="login"]'), loggedOut);
    await page.waitForFunction(() => Math.abs(document.querySelector('main').getBoundingClientRect().height - window.innerHeight) < 3);
    const height = await page.evaluate(() => window.innerHeight);
    assert.ok(height < 672, 'Tray did not shrink to content');
    assert.equal(await page.evaluate(() => document.body.scrollWidth <= window.innerWidth + 1), true);
    if (loggedOut) assert.ok(height < readingsHeight);
    else readingsHeight = height;
    await capture(page, output, loggedOut ? 'tray-login' : 'tray');
    if (!loggedOut) {
      assert.match(await page.textContent('#providers'), /Stale/);
      const card = page.locator('.tray-provider.claude');
      assert.equal(await card.locator('progress').count(), 1);
      assert.equal(await card.locator('progress').getAttribute('value'), '32');
      assert.equal((await card.textContent()).match(/32%/g).length, 1);
      assert.match(await card.locator('.tray-status.warn').textContent(), /Runs out in 1d 6h/);
      assert.match(await card.locator('.tray-reset').textContent(), /6d 9h/);
      await card.locator('.tray-reset').focus();
      await page.waitForSelector('#qb-portal-tip.is-visible');
      assert.match(await page.textContent('#qb-portal-tip'), /Weekly reset/);
      await page.focus('[data-command="dashboard"]');
      await page.keyboard.press('ArrowRight');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.command), 'refresh');
      await page.keyboard.press('ArrowLeft');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.command), 'dashboard');
      await page.keyboard.press('ArrowDown');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.command), 'refresh');
    }
    if (loggedOut) {
      await page.keyboard.press('Escape');
      await waitVisible(false);
      await page.evaluate(() => QB.ipc.send('tray:command', 'exit'));
      assert.equal(await electron.evaluate(() => global.smokeTrayCommand), null);
      await electron.evaluate(() => global.smokeOpenTray(true));
      await waitVisible(true);
      await page.click('[data-command="login"]');
    } else {
      await page.keyboard.press('Enter');
    }
    await waitVisible(false);
    assert.equal(page.isClosed(), false);
    assert.equal(await electron.evaluate(() => global.smokeTrayCommand), loggedOut ? 'login' : 'refresh');
    assert.equal(await electron.evaluate(() => !!global.smokeFallback), false);
  }
  process.stdout.write('Tray login, refresh, keyboard and permissions verified\n');
};
