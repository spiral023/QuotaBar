const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');
const design = require('./electron-design-regressions.cjs');

delete process.env.ELECTRON_RUN_AS_NODE;

(async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'quotabar-smoke-'));
  const output = path.resolve('package-output/smoke');
  await fs.mkdir(output, { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ name: 'quotabar-smoke', version: require('../package.json').version, main: path.resolve('tools/electron-smoke-main.cjs') }));
  let electron;
  try {
    // An empty cache file is still a valid selection for cleanup.
    const cache = path.join(root, '.quotabar-win', 'cache');
    await fs.mkdir(cache, { recursive: true });
    await fs.writeFile(path.join(cache, 'usage-snapshots.json'), '');
    electron = await _electron.launch({
      args: [root],
      env: { ...process.env, QB_FIXTURE_ROOT: root, USERPROFILE: root, HOME: root }
    });
    const page = await electron.firstWindow();
    const errors = [];
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await page.screenshot({ animations: 'disabled', path: path.join(output, 'boot.png') });
    process.stdout.write('Electron window opened\n');
    await page.waitForFunction(() => window.QB?.ipc && document.querySelector('#titlebar-version')?.textContent);
    await page.evaluate(() => document.fonts.ready);
    const runtime = await electron.evaluate(() => process.versions.electron);
    assert.match(runtime, /^45\./);
    const preferences = await electron.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getLastWebPreferences());
    assert.equal(preferences.nodeIntegration, false);
    assert.equal(preferences.contextIsolation, true);
    assert.equal(preferences.sandbox, true);

    for (const [width, height] of [[900, 660], [750, 520]]) {
      await electron.evaluate(({ BrowserWindow }, size) => BrowserWindow.getAllWindows()[0].setSize(...size), [width, height]);
      for (const tab of ['live', 'analytics', 'models', 'history', 'notifications', 'plans', 'system']) {
        await page.click(`#tab-${tab}`);
        await page.waitForFunction(() => !document.body.innerText.includes('Preparing data'));
        process.stdout.write(`Checked tab ${tab} at ${width}\n`);
        if (tab === 'live') {
          await page.waitForSelector('#content .prov-account');
          assert.equal(await page.locator('#content .prov-account').count(), 2);
          assert.equal(await page.locator('#content').evaluate(el => el.outerHTML.includes('@example.invalid')), false);
          const costs = page.locator('#content .b-cost');
          assert.deepEqual((await costs.allTextContents()).sort(), ['$1.00 · Partial pricing', 'Pricing unavailable']);
          await costs.first().focus();
          await page.waitForFunction(() => document.getElementById('qb-portal-tip')?.textContent.includes('fixture-unpriced'));
          await costs.first().blur();
          const cached = page.locator('#content .b-stale[data-tip^="Last successful reading"]');
          await cached.focus();
          await page.waitForFunction(() => document.getElementById('qb-portal-tip')?.textContent.includes('Last successful reading'));
          await cached.blur();
          await page.waitForFunction(() => document.getElementById('qs-api-cost-lbl')?.textContent === 'Partial pricing');
          assert.equal(await page.textContent('#qs-roi'), '—');
          assert.match(await page.getAttribute('#qs-api-cost-tip', 'data-tip'), /30 local calendar days/);
          await page.locator('#content .b-window').first().focus();
          await page.waitForFunction(() => document.getElementById('qb-portal-tip')?.textContent.includes('720 hours'));
          await page.locator('#content .b-window').first().blur();
          assert.doesNotMatch(await page.textContent('#top-models-body'), /fixture-unpriced/);
        }
        if (tab === 'analytics') {
          await page.waitForSelector('#an-line-canvas');
          await page.waitForSelector('#an-partial');
          assert.match(await page.textContent('#an-partial'), /Partial pricing/);
          assert.doesNotMatch(await page.textContent('#an-top-models-body'), /fixture-unpriced/);
          const roi = page.locator('#an-ctype-pills [data-ctype="roi"]');
          assert.equal(await roi.isDisabled(), true);
          await page.click('#an-provider summary');
          await page.click('#an-provider-pills [data-prov="claude"]');
          assert.equal(await roi.isEnabled(), true);
          await roi.click();
          await page.click('#an-provider summary');
          await page.click('#an-provider-pills [data-prov="all"]');
          assert.equal(await roi.isDisabled(), true);
          assert.equal(await page.isVisible('#an-partial'), true);
          assert.match(await page.textContent('#an-partial'), /ROI is unavailable/);
        }
        if (tab === 'history') {
          await page.waitForFunction(() => document.getElementById('hr-results')?.textContent.includes('Partial pricing'));
          assert.match(await page.textContent('.hr-foot-total .cost-cell'), /\*$/);
          await page.click('#hr-token-type-row [data-ttype="cache"]');
          const sumCache = await page.evaluate(() => {
            const chart = Chart.getChart(document.getElementById('hr-bar-canvas'));
            return chart.data.datasets.flatMap(d => d.data).reduce((sum, n) => sum + n, 0);
          });
          const totals = await page.locator('#hr-results [data-ccreate]').evaluate(el => ({
            reads: Number(el.dataset.cread), writes: Number(el.dataset.ccreate),
          }));
          assert.ok(totals.reads > 0 && totals.writes > 0);
          assert.equal(sumCache, totals.reads + totals.writes);
          await page.locator('#hr-kpi-tokens').focus();
          await page.waitForFunction(() => document.getElementById('qb-portal-tip')?.textContent.includes('Cache Create'));
          await page.locator('#hr-kpi-tokens').blur();
          await page.click('#hr-token-type-row [data-ttype="output"]');
          await page.waitForFunction(() => {
            const chart = Chart.getChart(document.getElementById('hr-bar-canvas'));
            return chart && chart.getDatasetMeta(0).data.some(bar => bar.height > 4);
          });
          const point = await page.evaluate(() => {
            const chart = Chart.getChart(document.getElementById('hr-bar-canvas'));
            const bars = chart.getDatasetMeta(0).data;
            const tallest = bars.reduce((a, b) => a.height > b.height ? a : b);
            return { ...tallest.getCenterPoint(), day: chart.data.labels[bars.indexOf(tallest)] };
          });
          await page.locator('#hr-bar-canvas').click({ position: { x: point.x, y: point.y } });
          await page.waitForSelector('#hr-day .hr-project');
          assert.ok((await page.textContent('#hr-day .hr-section-title')).includes(point.day));
          assert.doesNotMatch(await page.innerHTML('#hr-day'), /private-alpha|private-beta|synthetic-/);
          assert.match(await page.textContent('#hr-day'), /Project 1/);
          const project = page.locator('.hr-project').first();
          if (!await project.evaluate(el => el.open)) await project.locator(':scope > summary').click();
          const session = page.locator('.hr-session > summary').first();
          await session.focus();
          await session.press('Enter');
          await page.waitForSelector('.hr-day-model');
          await page.locator('#hr-day').evaluate(el => el.scrollIntoView({ block: 'center' }));
          await page.screenshot({ animations: 'disabled', path: path.join(output, `${width}-projects.png`) });
          await page.click('.hr-day-close');
          await page.click('#history-content [data-section=table]');
          const date = page.locator('.hr-day-link').first();
          await date.press('Enter');
          await page.waitForSelector('#hr-day .hr-project');
          await page.click('.hr-day-close');
          assert.equal(await date.evaluate(el => el === document.activeElement), true);
          await page.click('#history-content [data-section=chart]');
          await page.locator('#hr-kpi-tokens').evaluate(el => el.scrollIntoView({ block: 'start' }));
        }
        if (tab === 'models') {
          await page.click('#models-content [data-section=details]');
          if (await page.getAttribute('#mod-all-columns', 'aria-pressed') !== 'true') await page.click('#mod-all-columns');
          await page.waitForSelector('#mod-table caption');
          assert.equal(await page.locator('#mod-table thead th').count(), 14);
          assert.match(await page.textContent('#mod-table caption'), /Partial pricing/);
          assert.match(await page.textContent('#mod-table .mod-total'), /\*\s*—/);
          assert.match(await page.textContent('#mod-cost-section'), /Partial pricing/);
          const models = page.locator('#mod-table');
          const lastModel = models.locator('tbody .mod-model').last();
          const name = await lastModel.getAttribute('data-tip');
          await lastModel.press('Enter');
          const selectedName = () => models.locator('tr.selected .mod-model').getAttribute('data-tip');
          assert.equal(await selectedName(), name);
          const score = models.locator('[data-key="score"]');
          await score.locator('button').press('Enter');
          assert.equal(await score.getAttribute('aria-sort'), 'descending');
          assert.equal(await score.locator('button').evaluate(el => el === document.activeElement), true);
          await score.locator('button').press('Enter');
          assert.equal(await score.getAttribute('aria-sort'), 'ascending');
          await page.click('#mod-all-columns');
          assert.equal(await models.locator('thead th').count(), 7);
          assert.equal(await models.locator('[data-key="costUSD"]').getAttribute('aria-sort'), 'descending');
          assert.equal(await selectedName(), name);
          await page.click('#mod-all-columns');
          await page.click('#models-content [data-section=benchmarks]');
          for (const [key, title] of [['codingAgent', 'CODING AGENT'], ['intelligence', 'INTELLIGENCE']]) {
            await page.click(`[data-benchmark-index="${key}"]`);
            assert.equal(await page.textContent('#mod-scatter-title'), 'Score vs. cost');
            const metric = await page.evaluate(() => Chart.getChart(document.getElementById('mod-scatter-canvas')).options.scales.y.title.text);
            assert.equal(metric.toUpperCase(), `${title} INDEX`);
            assert.equal(await page.isVisible('#mod-scatter-canvas'), true);
            assert.equal(await page.isVisible('#mod-scatter-empty'), false);
            assert.equal(await page.locator('.mod-scatter-head').evaluate(el => el.scrollWidth > el.clientWidth), false);
          }
          await page.locator('#mod-scatter-title').evaluate(el => el.closest('.qb-panel').scrollIntoView());
        }
        if (tab === 'system') {
          await page.click('#system-content [data-section=portable]');
          await page.waitForSelector('#sys-export-portable-data');
        }
        await page.screenshot({ animations: 'disabled', path: path.join(output, `${width}-${tab}.png`) });
      }
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }

    await require('./electron-renderer-regressions.cjs')(electron, page, output);
    await page.click('#system-content [data-section=roots]');
    await page.fill('#sys-codex-root-new', 'C:\\draft-root');
    await electron.evaluate(() => global.smokeController.notifyUpdateState({
      status: 'downloading', currentVersion: '2.3.1', newVersion: '2.3.2', downloadPercent: 42, error: null,
    }));
    await page.waitForFunction(() => document.querySelector('#sys-update-check')?.disabled);
    await electron.evaluate(() => global.smokeController.notifyUpdateState({
      status: 'ready', currentVersion: '2.3.1', newVersion: '2.3.2', downloadPercent: 100, error: null,
    }));
    await page.click('#system-content [data-section=updates]');
    await page.waitForSelector('#sys-update-install');
    assert.equal(await page.inputValue('#sys-codex-root-new'), 'C:\\draft-root');
    await page.locator('#sys-update-install').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(output, 'system-update-ready.png') });

    await page.click('#system-content [data-section=portable]');
    for (const [state, text] of [['preparing', 'Preparing'], ['failed', 'Needs attention'], ['ready', 'Ready']]) {
      await electron.evaluate(async (_, value) => global.smokeSetState(value), state);
      await page.click('#sys-refresh');
      await page.waitForFunction(value => document.querySelector('#system-content').innerText.includes(value), text);
      assert.equal(await page.locator('#sys-export-portable-data').isDisabled(), state === 'preparing');
      assert.equal(await page.locator('#sys-import-portable-data').isDisabled(), state === 'preparing');
      await page.getByText(`Portable data: ${text}`, { exact: true }).scrollIntoViewIfNeeded();
      await page.screenshot({ animations: 'disabled', path: path.join(output, `system-${state}.png`) });
    }

    const cancellations = await page.evaluate(async () => ({
      export: await QB.ipc.invoke('system:export-portable-data'),
      import: await QB.ipc.invoke('system:import-portable-data', 'choose'),
    }));
    assert.equal(cancellations.export.cancelled, true);
    assert.equal(cancellations.import.cancelled, true);
    assert.equal(await page.evaluate(() => { try { QB.ipc.invoke('arbitrary:channel'); return false; } catch { return true; } }), true);
    assert.equal(await page.evaluate(() => { try { QB.ipc.invoke('settings:save', null); return false; } catch { return true; } }), true);
    await design.dashboard(electron, page, output);
    assert.equal(await page.evaluate(() => window.open('https://example.com') === null), true);
    await page.evaluate(() => { location.href = 'https://example.com'; });
    assert.match(page.url(), /index\.html$/);

    const rogueRejected = await electron.evaluate(async ({ BrowserWindow }, files) => {
      const rogue = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, preload: files.preload } });
      try {
        await rogue.loadFile(files.html);
        return await rogue.webContents.executeJavaScript('window.__QB_IPC_BRIDGE__.invoke("settings:get").then(() => false, () => true)');
      } finally { rogue.destroy(); }
    }, { preload: path.resolve("dist/main/preload.js"), html: path.resolve("src/renderer/index.html") });
    assert.equal(rogueRejected, true);

    const [compact] = await Promise.all([electron.waitForEvent('window'), page.evaluate(() => QB.ipc.invoke('window:set-view', 'compact')).catch(error => { if (!/closed/i.test(error.message)) throw error; })]);
    compact.setDefaultTimeout(10000);
    compact.on('pageerror', error => errors.push(error.message));
    compact.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await compact.waitForFunction(() => document.body?.classList.contains('view-compact'));
    await compact.waitForFunction(() => document.querySelectorAll('[data-provider-card]').length === 2);
    await compact.screenshot({ animations: 'disabled', path: path.join(output, 'compact.png') });
    await design.compact(compact);
    const [onboarding] = await Promise.all([electron.waitForEvent('window'), electron.evaluate(() => global.smokeOpenOnboarding())]);
    onboarding.on('pageerror', error => errors.push(error.message));
    onboarding.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    await onboarding.waitForSelector('.agent-card');
    assert.equal(await onboarding.isVisible('#agent-hint'), true);
    assert.equal(await onboarding.locator('main').evaluate(el => el.scrollHeight <= el.clientHeight), true);
    assert.equal(await onboarding.isVisible('.footer-status'), false);
    assert.match(await onboarding.textContent('#btn-start'), /Finish setup/);
    assert.equal(await onboarding.evaluate(() => performance.getEntriesByType('resource').some(entry => /^https?:/.test(entry.name))), false);
    assert.equal(await onboarding.evaluate(() => QB.ipc.invoke('settings:get').then(() => false, () => true)), true);
    await onboarding.screenshot({ animations: 'disabled', path: path.join(output, 'onboarding.png') });
    // Do not change the machine's login settings during fixture verification.
    await onboarding.locator('label.tgl').click();
    assert.equal(await onboarding.locator('#tog-autostart').isChecked(), false);
    await onboarding.click('#btn-start');
    await design.tray(electron, output);
    assert.deepEqual(errors, []);
    process.stdout.write(JSON.stringify({ electron: runtime, dashboardSizes: ['900x660', '750x520'], tabs: 7, portableStates: 3, ipcRejections: 'passed', rendererRegressions: 'passed', designRegressions: 'passed', screenshots: output }) + '\n');
  } finally {
    if (electron) await electron.close();
    const resolved = path.resolve(root);
    assert.equal(path.dirname(resolved), path.resolve(os.tmpdir()));
    assert.ok(path.basename(resolved).startsWith('quotabar-smoke-'));
    await fs.rm(resolved, { recursive: true, force: true });
  }
})().catch(error => { process.stderr.write(`${error.stack}\n`); process.exitCode = 1; });
