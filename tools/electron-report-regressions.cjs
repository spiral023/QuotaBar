"use strict";
const assert = require('node:assert/strict');
const path = require('node:path');

module.exports = async function checkReports(electron, page, output, home) {
  function compareCommand(text, group, noCost) {
    // Exercise the standalone entry point against this exact disposable Electron store.
    assert.ok(path.basename(home).startsWith('quotabar-smoke-'));
    const gui = JSON.parse(text);
    const args = ['dist/reports/command.js', '--report', '--group', group, '--format', 'json',
      '--timezone', gui.timezone, '--provider', gui.provider, '--since', gui.since, '--until', gui.until];
    if (noCost) args.push('--no-cost');
    const cli = JSON.parse(require('node:child_process').execFileSync(process.execPath, args, {
      env: { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: '', CLAUDE_CONFIG_DIR: '' },
      windowsHide: true, timeout: 30000, encoding: 'utf8',
    }));
    delete cli.generatedAt;
    delete gui.generatedAt;
    const normalized = data => JSON.parse(JSON.stringify(data, (key, value) =>
      key === 'costUSD' ? Number(value.toFixed(12)) : value));
    assert.deepEqual(normalized(cli), normalized(gui));
  }
  const size = async (width, height) => {
    await electron.evaluate((_electron, bounds) => global.smokeController.win.setSize(...bounds), [width, height]);
    await page.waitForFunction(w => Math.abs(window.outerWidth - w) < 20, width);
  };
  const capture = async name => {
    assert.equal(await page.locator('#history-content').evaluate(el => el.scrollWidth > el.clientWidth + 1), false, name);
    await page.screenshot({ animations: 'disabled', path: path.join(output, 'history-' + name + '.png') });
  };
  const masked = async value => {
    await page.click('#btn-settings');
    await page.waitForSelector('#view-settings');
    await page.locator('#tog-anonymize').setChecked(value);
    await page.click('#btn-save');
    await page.waitForFunction(() => document.getElementById('btn-save').textContent.includes('Saved'));
    await page.click('#btn-back');
    await page.waitForSelector('#hr-zone');
  };
  const exportFile = async (format, choice = 0, noCost = true) => {
    await electron.evaluate((_electron, args) => global.smokeExport(...args), [format, choice]);
    await page.selectOption('#hr-export', noCost ? format + '-tokens' : format);
    await page.waitForFunction(() => document.getElementById('hr-export-status').textContent.includes('report saved'));
    return electron.evaluate(() => global.smokeExportContent());
  };
  const section = async id => {
    await page.click('#history-content [data-section="' + id + '"]');
    await page.waitForSelector('#history-content [data-pane~="' + id + '"]');
  };
  await electron.evaluate(() => global.smokeTurnRoots(true));
  await page.click('#tab-history');
  await size(900, 660);
  await page.click('#hr-range');
  await page.click('#hr-dialog [data-preset="30d"]');
  await page.click('#hr-dialog [data-resolution="daily"]');
  await page.click('#hr-dialog [data-provider="all"]');
  await page.click('#hr-apply');
  await section('chart');
  await page.selectOption('#hr-zone', 'America/New_York');
  await page.waitForFunction(() => !document.getElementById('hr-load-btn').disabled);
  const daily = await exportFile('json', 0, false);
  assert.equal(JSON.parse(daily).timezone, 'America/New_York');
  assert.ok(JSON.parse(daily).totals.costUSD > 0);
  compareCommand(daily, 'daily', false);
  await page.selectOption('#hr-zone', 'UTC');
  await page.waitForFunction(() => !document.getElementById('hr-load-btn').disabled);
  await section('insights');
  await page.waitForSelector('#hr-prices .hr-price-detail');
  assert.match(await page.textContent('#hr-prices'), /missing/);
  assert.equal(await page.locator('#hr-turns .hr-measure').count(), 0);
  await page.selectOption('#hr-scenario', 'bundled');
  await page.waitForFunction(() => document.getElementById('hr-prices').textContent.includes('Bundled rates'));
  await page.locator('.hr-price-detail summary').first().press('Enter');
  await page.waitForSelector('.hr-price-detail[open] .hr-rate-values');
  await capture('price-details');
  await page.selectOption('#hr-scenario', 'standard');
  await page.waitForSelector('.hr-price-detail');
  await page.evaluate(() => {
    window.smokeProgress = [];
    window.smokeUnsubscribe = QB.ipc.on('reports:insight-progress', data => window.smokeProgress.push(data));
  });
  await page.click('#hr-run-turns');
  await page.waitForSelector('#hr-turns .hr-measures');
  const steps = await page.evaluate(() => {
    window.smokeUnsubscribe();
    return window.smokeProgress;
  });
  assert.deepEqual(steps.at(-1), { processed: 1, total: 1, samples: 1 });
  const times = await page.textContent('#hr-turns');
  assert.match(times, /200 ms/);
  assert.match(times, /10 s/);
  assert.match(times, /1 nonzero exits?/);
  assert.doesNotMatch(await page.innerHTML('#hr-insights'), /private-|fixture-owner|fixture-response|fixture-turn|hidden\/fixture|[a-f0-9]{64}/);
  const timing = page.locator('#hr-turns .hr-measure[data-tip]').first();
  await timing.focus();
  await page.waitForFunction(() => document.getElementById('qb-portal-tip')?.textContent.includes('reasoning'));
  await timing.blur();
  await page.locator('#hr-timing').evaluate(el => el.scrollIntoView({ block: 'center' }));
  await capture('completed-turns');
  await size(750, 520);
  await page.locator('#hr-timing').evaluate(el => el.scrollIntoView({ block: 'start' }));
  await capture('compact-turns');
  await page.locator('.hr-price-detail summary').first().click();
  await capture('compact-prices');
  await page.evaluate(() => {
    document.getElementById('hr-run-turns').click();
    document.getElementById('hr-cancel-turns').click();
  });
  assert.match(await page.textContent('#hr-turns'), /cancelled/);
  await page.evaluate(() => {
    document.getElementById('hr-run-turns').click();
    document.getElementById('tab-live').click();
  });
  await page.click('#tab-history');
  await page.waitForSelector('#hr-prices .hr-price-detail');
  assert.equal(await page.locator('#hr-turns .hr-measure').count(), 0);
  assert.equal(await page.isEnabled('#hr-run-turns'), true);
  await section('projects');
  await page.waitForSelector('.hr-comparison-item');
  assert.equal(await page.locator('.hr-alias').count(), 0);
  const outputJson = await exportFile('json');
  assert.doesNotMatch(outputJson, /cost|pricing|USD|private-|synthetic-|[a-f0-9]{64}/i);
  assert.equal(JSON.parse(outputJson).timezone, 'UTC');
  compareCommand(outputJson, 'projects', true);
  assert.doesNotMatch(await exportFile('csv'), /cost|pricing|USD|private-|synthetic-|[a-f0-9]{64}/i);
  await size(900, 660);
  await masked(false);
  await page.waitForSelector('.hr-alias', { state: 'attached' });
  const first = page.locator('.hr-comparison-item').first();
  await first.locator('summary').click();
  await first.locator('.hr-alias input').fill('bad/name');
  await first.locator('.hr-alias input').press('Enter');
  assert.match(await first.textContent(), /without paths/);
  await first.locator('.hr-alias input').fill('Client A');
  await first.locator('.hr-alias input').press('Enter');
  await page.waitForFunction(() => document.getElementById('hr-comparison')?.textContent.includes('Client A'));
  await first.locator('summary').click();
  assert.equal(await first.locator('.hr-alias input').inputValue(), 'Client A');
  const centers = await first.locator('.hr-alias input, .hr-alias button').evaluateAll(nodes =>
    nodes.map(n => n.getBoundingClientRect().top + n.getBoundingClientRect().height / 2));
  assert.ok(Math.max(...centers) - Math.min(...centers) <= 2, 'Local name and actions align');
  await capture('local-name');
  assert.doesNotMatch(await exportFile('json'), /Client A|private-|[a-f0-9]{64}/);
  assert.match(await exportFile('json', 1), /Client A/);
  await first.locator('[data-filter-project]').click();
  await page.waitForSelector('#hr-kpi-tokens');
  assert.match(await page.textContent('#hr-clear-project'), /Client A/);
  await section('projects');
  await page.click('[data-reset-alias]');
  await page.waitForFunction(() => document.getElementById('hr-export-status').textContent.includes('restored'));
  assert.doesNotMatch(await page.textContent('#hr-clear-project'), /Client A/);
  await page.click('#hr-clear-project');
  await masked(true);
  await page.waitForSelector('.hr-comparison-item');
  assert.doesNotMatch(await page.innerHTML('#hr-comparison'), /private-|Client A/);
  assert.equal(await page.locator('.hr-alias').count(), 0);
  await section('chart');
  await electron.evaluate(() => global.smokeTurnRoots(false));
  console.log('History prices, turns, privacy, time zones, names, cancellation and GUI/CLI export parity verified');
};
