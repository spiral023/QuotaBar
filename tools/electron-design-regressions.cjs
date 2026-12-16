const assert = require('node:assert/strict');
const path = require('node:path');

const capture = (page, output, file) => page.screenshot({ animations: 'disabled', path: path.join(output, file + '.png') });

async function select(page, tab, section) {
  const view = page.locator(`#${tab}-content`);
  await view.locator(`[data-section="${section}"]`).click();
  await view.locator(`[data-pane~="${section}"]`).waitFor({ state: 'visible' });
  assert.equal(await view.evaluate(el => el.scrollWidth > el.clientWidth + 1), false, `${tab}/${section} overflows`);
}

async function live(page) {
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

async function analysis(page) {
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
  await select(page, 'history', 'table');
  await page.locator('[data-token-row]').first().focus();
  await page.waitForFunction(() => document.getElementById('qb-portal-tip')?.textContent.includes('Cache Create'));
  await page.click('#hr-range');
  await page.click('#hr-dialog [data-preset="7d"]');
  await page.click('#hr-dialog [data-resolution="weekly"]');
  await page.click('#hr-dialog [data-provider="claude"]');
  await page.click('#hr-apply');
  await page.waitForSelector('#hr-agg-pills [data-agg=weekly][aria-pressed=true]');
  assert.equal(await page.textContent('#hr-provider-label'), 'Claude');
  await page.click('#hr-range');
  await page.keyboard.press('Escape');
  assert.equal(await page.isVisible('#hr-dialog'), false);
}

async function alerts(page) {
  await page.click('#tab-notifications');
  await page.click('[data-category="0"]');
  const threshold = page.locator('.notif-extra-field[data-rule="highUsage"]');
  assert.equal(await page.locator('.notif-rule-toggle').count(), 10);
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
  assert.match(await page.textContent('#pl-err'), /after the current plan/);
  await page.fill('#pl-amount', '22.80');
  await page.fill('#pl-start', '2022-05-01T04:05');
  await page.click('[data-cur="EUR"]');
  assert.ok(await page.textContent('#pl-fx-preview'));
  await capture(page, output, 'plan-change');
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
  await capture(page, output, 'review-cleanup');
  await page.click('#sys-del-back');
  assert.equal(await page.getAttribute('[data-delete-group="logs"]', 'aria-pressed'), 'false');
  assert.equal(await page.getAttribute('[data-delete-group="cache"]', 'aria-pressed'), 'true');
  await page.click('#sys-delete-cancel');
  assert.equal(await page.isVisible('#sys-delete-panel'), false);
}

exports.dashboard = async (electron, page, output) => {
  for (const test of [live, analysis, alerts, plans]) {
    await test(page, output);
    process.stdout.write(`Design flow verified: ${test.name}\n`);
  }
  assert.ok(await electron.evaluate(() => global.smokePlanRecomputes) >= 2);
  await portable(electron, page, output);
  process.stdout.write('Design flow verified: portable\n');
};

exports.compact = async page => {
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
    history: ['chart', 'table', 'projects'],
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
  for (const loggedOut of [false, true]) {
    const [page] = await Promise.all([
      electron.waitForEvent('window'),
      electron.evaluate((_, value) => global.smokeOpenTray(value), loggedOut),
    ]);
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
    const closed = page.waitForEvent('close');
    // The menu can close on keydown before Playwright sends keyup. Verify
    // both the window close and the action received in the main process.
    try {
      if (loggedOut) await page.click('[data-command="login"]');
      else await page.keyboard.press('Enter');
    } catch (error) {
      if (!/closed/i.test(error.message)) throw error;
    }
    await closed;
    assert.equal(await electron.evaluate(() => global.smokeTrayCommand), loggedOut ? 'login' : 'refresh');
    assert.equal(await electron.evaluate(() => !!global.smokeFallback), false);
  }
  process.stdout.write('Tray login, refresh, keyboard and permissions verified\n');
};
