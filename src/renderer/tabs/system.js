/* global QB */
'use strict';

window.QB = window.QB || {};

(function () {
  const { statusLabel, kpi, agentCard, fmtCount, fmtBytes, categoryCard, pathRow, openPath, folderIcon, fmtSeconds, fmtOptionalSeconds, uniqueStrings, newestDate, formatDateTime, relativeTime, refreshIcon, warnIcon, deleteGroupRow, groupStats, dataSourcesPanelHtml } = QB.systemView;
  const RELEASES_URL = 'https://github.com/spiral023/QuotaBar/releases/latest';

  let _data = null;
  let _dataSources = null;
  let _settings = null;
  let _claudeSuggestions = null;
  let _codexSuggestions = null;
  let _loading = null;
  let _rootSaveBusy = false;
  let _transferBusy = false;
  let _stagedPortableImport = null;
  let _portableRestartFailed = false;
  let _deleteRefreshBlocked = false;
  let _systemWrap = null;
  const sections = QB.sections('System views', [
    ['overview','Overview'], ['paths','Agent paths'], ['roots','Data roots'], ['portable','Portable data'], ['updates','Updates'],
  ]);
  const _drafts = {};
  let _selection = null;

  const { claudeRootsPanelHtml, codexRootsPanelHtml } = QB.createSystemRootsView(() => ({
    settings: _settings, claudeSuggestions: _claudeSuggestions, codexSuggestions: _codexSuggestions, drafts: _drafts,
  }));
  const updatePanelHtml = QB.systemUpdatePanelHtml;
  let _update = null;
  QB.ipc.on('update:state', (state) => {
    _update = state;
    renderUpdatePanel();
  });

  QB.importPortableData = async function importPortableData(processSuccess, selectionId = _selection?.id) {
    if (!selectionId) return { ok: false, error: 'invalid_selection', message: 'Select the archive again.' };
    const result = await QB.ipc.invoke('system:import-portable-data', selectionId);
    if (!result?.ok || !result.restartScheduled) return result;
    if (typeof processSuccess !== 'function') throw new Error('Portable import success handler is required');
    await processSuccess(result);
    const confirmation = await QB.ipc.invoke('system:confirm-portable-import-restart');
    if (!confirmation?.ok) throw new Error('Portable import restart confirmation failed');
    return result;
  };

  async function loadUpdateState(force) {
    try {
      _update = await QB.ipc.invoke(force ? 'update:check' : 'update:get-state');
    } catch (e) {
      console.error('update:get-state failed', e);
      _update = null;
    }
    return _update;
  }

  const DELETE_GROUPS = [
    {
      id: 'cache', label: 'Cache', note: 'Usage snapshots, FX rates',
      pathIds: ['app-cache', 'app-fx-cache'],
      consequence: 'Will be recalculated from JSONL logs on next app start.',
    },
    {
      id: 'logs', label: 'Logs', note: 'App log, notification log',
      pathIds: ['app-log', 'app-notification-log'],
      consequence: 'Log entries are permanently removed. The app continues to run.',
    },
    {
      id: 'state', label: 'State Data', note: 'Window, Bonus, Notifications',
      pathIds: ['app-window-history', 'app-window-ratio', 'app-bonus-state', 'app-notification-state'],
      consequence: 'Window tracking and bonus detection reset on next restart.',
    },
    {
      id: 'debug', label: 'Debug Logs', note: 'Diagnostic logs, legacy history files',
      pathIds: ['app-debug'],
      consequence: 'Diagnostic logs are permanently removed. Usage history and quota data stay intact.',
    },
  ];

  QB.renderSystem = async function renderSystem(section) {
    const wrap = document.getElementById('system-content');
    if (!wrap) return;
    if (section) sections.select(section);
    if (_data && _settings) { await loadUpdateState(false); renderUI(wrap, _data); return; }
    wrap.innerHTML = '<div class="empty"><div class="loading-dots"><span></span><span></span><span></span></div></div>';
    try {
      const [report] = await Promise.all([loadData(), loadUpdateState(false), loadDataSources(), loadSystemSettings()]);
      _data = report;
      renderUI(wrap, _data);
    } catch (e) {
      console.error('system:get failed', e);
      wrap.innerHTML = '<div class="empty"><span>System data not available.</span></div>';
    }
  };

  function loadData(force) {
    if (!force && _data) return Promise.resolve(_data);
    if (!force && _loading) return _loading;
    _loading = QB.ipc.invoke('system:get')
      .then((report) => { _data = report; return report; })
      .finally(() => { _loading = null; });
    return _loading;
  }

  function loadDataSources() {
    return QB.ipc.invoke('dataSources:get')
      .then((d) => { _dataSources = d; return d; })
      .catch((e) => { console.error('dataSources:get failed', e); _dataSources = null; return null; });
  }

  function loadSystemSettings() {
    return QB.ipc.invoke('settings:get')
      .then((settings) => { _settings = settings; return settings; })
      .catch((e) => { console.error('settings:get failed', e); _settings = null; return null; });
  }

  function renderUI(wrap, report) {
    _systemWrap = wrap;
    const connected = report.agents.filter((agent) => agent.status === 'connected').length;
    const detected = report.agents.filter((agent) => agent.status !== 'not_found').length;
    const lastModified = newestDate([
      report.totals.lastModifiedAt,
      ...report.agents.map((agent) => agent.totals.lastModifiedAt),
      report.app.totals.lastModifiedAt,
    ]);

    const portableStatus = portableDataStatusLabel(report.app);

    const appPaths = report.app.paths;
    const maxSize = Math.max(1, ...report.categories.map(c => c.totalBytes));
    const local = appPaths.filter(p => p.exists);
    const missing = appPaths.filter(p => !p.exists);
    const lastScan = formatDateTime(report.generatedAt);
    wrap.innerHTML = `
      <div class="view-head">
        <h1>System</h1>
        <button class="qb-btn" id="sys-open-app" data-tip="Open QuotaBar data folder">${folderIcon()} App folder</button>
        <button class="qb-btn" id="sys-refresh" data-tip="Last scan · ${lastScan}">${refreshIcon()} Scan</button>
      </div>
      ${sections.nav()}
      <div class="qb-stack" data-pane="overview">
        <div class="qb-panel sys-kpis">
          ${kpi('Agents', `${detected} / ${report.agents.length}`, `${connected} connected`)}
          ${kpi('Files', fmtCount(report.totals.fileCount), 'Detected local files')}
          ${kpi('Disk usage', fmtBytes(report.totals.totalBytes), 'Sum of known paths')}
          ${kpi('Quick stats', fmtOptionalSeconds(report.quickStatsLoadDurationMs), report.quickStatsLoadDurationMs == null ? 'Not measured yet' : 'First summary load')}
          ${kpi('Scan time', fmtSeconds(report.scanDurationMs), `Last scan · ${lastScan}`)}
          ${kpi('Last change', lastModified ? relativeTime(lastModified) : '—', lastModified ? formatDateTime(lastModified) : 'No files')}
        </div>

        <div class="qb-pair">
          <section class="qb-panel sys-agents">
            <div class="qb-row">
              <h2 tabindex="0" data-tip="Status is based on known sign-in and data paths. No broad disk scan is performed.">Agents</h2>
              <span class="qb-tag${connected ? ' good' : ''}">${connected} connected</span>
            </div>
            ${report.agents.map(agentCard).join('')}
          </section>
          <section class="qb-panel">
            <div class="qb-row">
              <h2>Data types</h2>
              <span class="muted">${fmtBytes(report.totals.totalBytes)}</span>
            </div>
            <div class="sys-cat-grid">
              ${report.categories.map(category => categoryCard(category,maxSize)).join('')}
            </div>
          </section>
        </div>
        ${dataSourcesPanelHtml(_dataSources)}
      </div>

      <div class="qb-pair" data-pane="paths">
        ${report.agents.map(agent => `<section class="qb-panel" tabindex="-1" id="sys-paths-${QB.esc(agent.id)}">
          <div class="qb-row sys-path-head">
            <img class="sys-agent-logo" src="${QB.esc(agent.logo)}" alt="">
            <h2>${QB.esc(agent.name)}</h2>
            <span class="qb-tag${agent.status === 'connected' ? ' good' : ''}">${QB.esc(statusLabel(agent.status))}</span>
          </div>
          <div class="sys-path-list">${agent.paths.map(item => pathRow(item, agent.name)).join('')}</div>
          <button class="qb-link" data-manage="${QB.esc(agent.id)}">Manage data roots <i class="qb-chevron"></i></button>
        </section>`).join('')}
      </div>

      <div class="qb-pair" data-pane="roots">
        ${claudeRootsPanelHtml(_settings, report)}
        ${codexRootsPanelHtml(_settings, report)}
      </div>

      <div class="qb-pair" data-pane="portable">
        <section class="qb-panel sys-review" id="sys-review"></section>
        <section class="qb-panel sys-local">
          <div class="qb-row"><h2>Local data</h2><span class="muted">${fmtBytes(report.app.totals.totalBytes)}</span></div>
          <div class="sys-path-list">${local.map(item => pathRow(item, 'QuotaBar')).join('')}</div>
          ${missing.length ? `<details>
            <summary>Missing paths · ${missing.length}</summary>
            ${missing.map(item => pathRow(item, 'QuotaBar')).join('')}
          </details>` : ''}
          <p class="muted">Open a folder in Explorer using its folder icon. Missing paths remain locked.</p>
        </section>
        <section class="qb-panel sys-portable">
          <div class="qb-row">
            <h2>Portable statistics</h2>
            <span class="qb-tag ${report.app.portableDataReady ? 'good' : 'warn'}" id="sys-portable-status">${portableStatus}</span>
          </div>
          <div class="qb-notice${report.app.portableDataReady ? '' : ' warn'}" id="sys-transfer-hint">${portableHint(report.app)}</div>
          <div class="sys-transfer-actions">
            <button class="qb-btn primary sys-action" id="sys-export-portable-data">Export data</button>
            <button class="qb-btn sys-action" id="sys-import-portable-data"
                    aria-expanded="false" aria-controls="sys-import-portable-panel">Import data</button>
          </div>
          <div class="sys-transfer-result" id="sys-transfer-result" role="status" aria-live="polite"></div>
          <div class="qb-row sys-cleanup">
            <div><h3>Local cleanup</h3><span class="muted">Select app data to remove.</span></div>
            <button class="qb-btn danger sys-action" id="sys-delete-toggle"
                    aria-expanded="false" aria-controls="sys-delete-panel">Delete…</button>
          </div>
          <button class="qb-link" id="sys-open-portable">Open QuotaBar folder <i class="qb-chevron"></i></button>
        </section>
      </div>

      <dialog class="qb-dialog sys-transfer-panel" id="sys-import-portable-panel" aria-labelledby="sys-import-title" hidden>
        <h2 id="sys-import-title">Import data</h2>
        <div class="qb-notice warn">Import replaces portable statistics and settings.</div>
        <div class="qb-row sys-archive"><b>Selected archive</b> <span id="sys-archive-name"></span></div>
        <p class="muted">A backup is created automatically. QuotaBar restarts after a successful import.</p>
        <div class="sys-transfer-result" id="sys-import-progress" role="status" aria-live="polite"></div>
        <div class="sys-del-footer">
          <button class="qb-btn sys-action" id="sys-import-portable-cancel">Cancel</button>
          <button class="qb-btn sys-action" id="sys-import-restart-retry" hidden>Retry restart</button>
          <button class="qb-btn sys-action primary" id="sys-import-portable-confirm">Confirm import</button>
        </div>
      </dialog>
      <dialog class="qb-dialog sys-delete-panel" id="sys-delete-panel" aria-label="Local cleanup" hidden>
        <div id="sys-del-step-select">
          <div class="qb-row"><h2>Select data</h2><span class="muted">Step 1 of 2</span></div>
          ${DELETE_GROUPS.map(g => deleteGroupRow(g, report.app.paths)).join('')}
          <div class="sys-del-footer">
            <div class="sys-del-result" id="sys-del-result"></div>
            <button class="qb-btn sys-action" id="sys-delete-cancel">Cancel</button>
            <button class="qb-btn sys-action danger" id="sys-delete-confirm" disabled>Review selection</button>
          </div>
        </div>
        <div id="sys-del-step-confirm" hidden></div>
      </dialog>
      <div id="sys-update-panel-container" data-pane="updates">${updatePanelHtml(_update, report.app?.variant)}</div>`;
    sections.bind(wrap, () => { wrap.scrollTop = 0; });
    QB.mountUsageReview?.(wrap.querySelector('#sys-review'));
    QB.portalTip?.bindDataTips(wrap, '[data-tip]');
    bindEvents(wrap);
    if (preparing(report.app)) QB.schedulePortableDataRetry?.('system', refreshReadiness);
    else QB.clearPortableDataRetry?.('system');
  }

  function preparing(app) {
    return app?.portableMigrationStatus === 'pending' || app?.portableMigrationStatus === 'running';
  }

  function portableHint(app) {
    if (preparing(app)) return 'Preparing local usage data. Transfers become available when processing finishes.';
    if (!app.portableDataReady) return 'Local usage data needs attention. Check your data roots and scan again before transferring files.';
    return 'Export statistics and settings to move your history to another Windows PC.';
  }

  async function refreshReadiness() {
    const report = _data;
    if (!report || !preparing(report.app)) return;
    try {
      const result = await QB.ipc.invoke('system:portable-status');
      if (_data !== report) return;
      report.app.portableMigrationStatus = result.status;
      report.app.portableDataReady = result.ready;
      if (!preparing(report.app)) {
        const status = _systemWrap.querySelector('#sys-portable-status');
        const hint = _systemWrap.querySelector('#sys-transfer-hint');
        status.textContent = portableDataStatusLabel(report.app);
        status.classList.toggle('good', result.ready);
        status.classList.toggle('warn', !result.ready);
        hint.textContent = portableHint(report.app);
        hint.classList.toggle('warn', !result.ready);
        setTransferBusy(_systemWrap, _transferBusy);
        QB.clearPortableDataRetry('system');
        return;
      }
    } catch { /* Retry a transient read failure without rebuilding the form. */ }
    QB.schedulePortableDataRetry('system', refreshReadiness);
  }

  function portableDataStatusLabel(app) {
    if (app?.portableMigrationStatus === 'complete' && app?.portableDataReady === true) {
      return 'Portable data: Ready';
    }
    if (preparing(app)) {
      return 'Portable data: Preparing';
    }
    return 'Portable data: Needs attention';
  }

  function activeSystemWrap(fallback) {
    return _systemWrap?.isConnected ? _systemWrap : fallback;
  }

  function setTransferBusy(wrap, busy) {
    const finished = _transferBusy && !busy;
    _transferBusy = busy;
    if (finished) renderUpdatePanel();
    [
      '#sys-export-portable-data',
      '#sys-import-portable-data',
      '#sys-delete-toggle',
      '#sys-import-portable-cancel',
      '#sys-import-portable-confirm',
      '#sys-import-restart-retry',
      '#sys-delete-cancel',
      '#sys-delete-confirm',
      '#sys-del-back',
      '#sys-del-execute',
    ].forEach((selector) => {
      const button = wrap.querySelector(selector);
      if (!button) return;
      const deleteBlocked = _deleteRefreshBlocked && [
        '#sys-delete-toggle',
        '#sys-delete-confirm',
        '#sys-del-execute',
      ].includes(selector);
      if (selector === '#sys-delete-confirm' && !busy && !deleteBlocked) {
        updateDeleteConfirmBtn(wrap);
        return;
      }
      button.disabled = busy || deleteBlocked;
    });
    wrap.querySelectorAll('[data-omit]').forEach(button => { button.disabled = busy || _deleteRefreshBlocked; });
    const importButton = wrap.querySelector('#sys-import-portable-data');
    const blocked = busy || Boolean(_stagedPortableImport) || preparing(_data?.app);
    if (importButton) importButton.disabled = blocked;
    const exportButton = wrap.querySelector('#sys-export-portable-data');
    if (exportButton) exportButton.disabled = blocked;
  }

  function setTransferResult(wrap, text, isError = false) {
    for (const selector of ['#sys-transfer-result', '#sys-import-progress']) {
      const resultEl = wrap.querySelector(selector);
      if (!resultEl) continue;
      resultEl.textContent = text;
      resultEl.classList.toggle('error', isError);
    }
  }

  function transferError(result, fallback) {
    return typeof result?.message === 'string' && result.message.trim() ? result.message : fallback;
  }

  function waitForTransferResultPaint() {
    return new Promise((resolve) => {
      let complete = false;
      const finish = () => {
        if (complete) return;
        complete = true;
        clearTimeout(fallback);
        resolve();
      };
      const fallback = setTimeout(finish, 180);
      if (typeof requestAnimationFrame !== 'function') return;
      requestAnimationFrame(() => requestAnimationFrame(finish));
    });
  }

  function setDisclosure(panel, toggle, open, focusTarget, returnFocus = false) {
    QB.portalTip?.hide();
    panel.hidden = !open;
    panel.classList.toggle('open', open);
    toggle.setAttribute('aria-expanded', String(open));
    if (open && !panel.open) panel.showModal?.();
    if (!open && panel.open) panel.close?.();
    if (open) focusTarget?.focus();
    else if (returnFocus) toggle.focus();
  }

  function applyStagedImportState(wrap, focusRetry = false) {
    if (!_stagedPortableImport) return;
    const panel = wrap.querySelector('#sys-import-portable-panel');
    const toggle = wrap.querySelector('#sys-import-portable-data');
    const retry = wrap.querySelector('#sys-import-restart-retry');
    const cancel = wrap.querySelector('#sys-import-portable-cancel');
    const confirm = wrap.querySelector('#sys-import-portable-confirm');
    if (!panel || !toggle || !retry) return;
    const name = wrap.querySelector('#sys-archive-name');
    if (name) name.textContent = _selection?.name ?? 'Portable archive';
    if (retry) retry.hidden = false;
    if (cancel) cancel.hidden = true;
    if (confirm) confirm.hidden = true;
    setDisclosure(panel, toggle, true, null);
    if (_portableRestartFailed) {
      setTransferResult(
        wrap,
        `Import is ready. Backup created at ${_stagedPortableImport.backupPath}. Restart confirmation failed. Retry restart.`,
        true,
      );
    } else {
      setTransferResult(wrap, `Backup created at ${_stagedPortableImport.backupPath}`);
    }
    if (focusRetry && !_transferBusy) retry.focus();
  }

  function showStagedImportRecovery(wrap, focusRetry = false) {
    _portableRestartFailed = true;
    applyStagedImportState(wrap, focusRetry);
  }

  function renderUpdatePanel() {
    if (_transferBusy || !_systemWrap?.isConnected) return;
    const panel = _systemWrap.querySelector('#sys-update-panel-container');
    if (!panel) return;
    panel.innerHTML = updatePanelHtml(_update, _data?.app?.variant);
    bindUpdateActions(panel);
  }

  function bindUpdateActions(wrap) {
    wrap.querySelector('#sys-update-check')?.addEventListener('click', async () => {
      _update = { ...(_update || {}), status: 'checking', error: null };
      renderUpdatePanel();
      try {
        await QB.ipc.invoke('update:check');
        await loadUpdateState(false);
        renderUpdatePanel();
      } catch {
        _update = { ..._update, status: 'error', error: 'Could not check for updates. Please try again.' };
        renderUpdatePanel();
      }
    });
    wrap.querySelector('#sys-update-install')?.addEventListener('click', () => {
      void QB.ipc.invoke('update:quit-and-install');
    });
    wrap.querySelectorAll('#sys-update-download, #sys-release-link').forEach(button => button.addEventListener('click', () => {
      void QB.ipc.invoke('shell:open-url', RELEASES_URL);
    }));
    wrap.querySelector('#sys-github-link')?.addEventListener('click', () => {
      void QB.ipc.invoke('shell:open-url', 'https://github.com/spiral023/QuotaBar');
    });
  }

  function bindEvents(wrap) {
    wrap.querySelector('#sys-refresh')?.addEventListener('click', async (event) => {
      const btn = event.currentTarget;
      btn.disabled = true;
      btn.classList.add('loading');
      try {
        const [report] = await Promise.all([loadData(true), loadDataSources()]);
        await loadSystemSettings();
        _deleteRefreshBlocked = false;
        renderUI(wrap, report);
      } catch (e) {
        console.error('system refresh failed', e);
      } finally {
        btn.disabled = false;
        btn.classList.remove('loading');
      }
    });

    const appFolder = _data?.app?.paths?.find(item => item.id === 'app-settings' && item.openPath)
      ?? _data?.app?.paths?.find(item => item.openPath);
    wrap.querySelectorAll('#sys-open-app, #sys-open-portable').forEach(button => {
      button.disabled = !appFolder;
      button.addEventListener('click', () => { if (appFolder) void openPath(appFolder.openPath); });
    });
    wrap.querySelectorAll('[data-paths]').forEach(button => button.addEventListener('click', () => {
      sections.select('paths');
      wrap.querySelector(`#sys-paths-${button.dataset.paths}`)?.focus({ preventScroll: true });
    }));
    wrap.querySelectorAll('[data-manage]').forEach(button => button.addEventListener('click', () => {
      sections.select('roots');
      wrap.querySelector(`#sys-${button.dataset.manage}-root-new`)?.focus();
    }));
    wrap.querySelectorAll('.sys-open-btn[data-open-path]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.openPath;
        if (target) void openPath(target);
      });
    });

    const importPanel = wrap.querySelector('#sys-import-portable-panel');
    const importToggle = wrap.querySelector('#sys-import-portable-data');
    const deletePanel = wrap.querySelector('#sys-delete-panel');
    const deleteToggle = wrap.querySelector('#sys-delete-toggle');

    function showImport(open, returnFocus = false) {
      setDisclosure(importPanel, importToggle, open, wrap.querySelector('#sys-import-portable-confirm'), returnFocus);
    }

    function showDelete(open, returnFocus = false) {
      setDisclosure(deletePanel, deleteToggle, open, wrap.querySelector('#sys-delete-cancel'), returnFocus);
    }

    wrap.querySelector('#sys-export-portable-data')?.addEventListener('click', async () => {
      if (_transferBusy) return;
      setTransferBusy(wrap, true);
      setTransferResult(wrap, 'Preparing archive…');
      try {
        const result = await QB.ipc.invoke('system:export-portable-data');
        const liveWrap = activeSystemWrap(wrap);
        if (result?.ok) {
          setTransferResult(liveWrap, `Exported to ${result.path}`);
        } else if (result?.cancelled) {
          setTransferResult(liveWrap, 'Export cancelled.');
        } else {
          setTransferResult(liveWrap, transferError(result, 'Export failed.'), true);
        }
      } catch {
        console.error('system:export-portable-data failed');
        setTransferResult(activeSystemWrap(wrap), 'Export failed.', true);
      } finally {
        setTransferBusy(activeSystemWrap(wrap), false);
      }
    });

    importPanel.addEventListener('cancel', event => {
      event.preventDefault();
      if (!_transferBusy && !_stagedPortableImport) wrap.querySelector('#sys-import-portable-cancel').click();
    });
    deletePanel.addEventListener('cancel', event => {
      event.preventDefault();
      if (!_transferBusy) wrap.querySelector('#sys-delete-cancel').click();
    });
    importToggle?.addEventListener('click', async () => {
      if (_transferBusy || _stagedPortableImport) return;
      showDelete(false);
      setTransferBusy(wrap, true);
      setTransferResult(wrap, '');
      try {
        const selected = await QB.ipc.invoke('system:import-portable-data', 'choose');
        if (selected?.ok) {
          _selection = selected;
          wrap.querySelector('#sys-archive-name').textContent = selected.name;
        } else {
          _selection = null;
          setTransferResult(wrap, selected?.cancelled ? 'Import cancelled.' : 'Could not select archive.', !selected?.cancelled);
        }
      } catch {
        _selection = null;
        setTransferResult(wrap, 'Could not select archive.', true);
      } finally {
        setTransferBusy(wrap, false);
      }
      if (_selection) showImport(true);
    });

    wrap.querySelector('#sys-import-portable-cancel')?.addEventListener('click', () => {
      if (_transferBusy) return;
      _selection = null;
      void QB.ipc.invoke('system:import-portable-data', 'discard').catch(() => {});
      showImport(false, true);
      setTransferResult(wrap, 'Import cancelled.');
    });

    wrap.querySelector('#sys-import-portable-confirm')?.addEventListener('click', async () => {
      if (_transferBusy) return;
      _stagedPortableImport = null;
      _portableRestartFailed = false;
      const retry = wrap.querySelector('#sys-import-restart-retry');
      if (retry) retry.hidden = true;
      setTransferBusy(wrap, true);
      setTransferResult(wrap, 'Validating and backing up…');
      let restartFailed = false;
      try {
        const result = await QB.importPortableData(async (success) => {
          _stagedPortableImport = success;
          _portableRestartFailed = false;
          applyStagedImportState(activeSystemWrap(wrap));
          await waitForTransferResultPaint();
        });
        const liveWrap = activeSystemWrap(wrap);
        if (!result?.ok && result?.cancelled) {
          setTransferResult(liveWrap, 'Import cancelled.');
        } else if (!result?.ok) {
          setTransferResult(liveWrap, transferError(result, 'Import failed.'), true);
        }
      } catch {
        console.error('system:import-portable-data failed');
        if (_stagedPortableImport) {
          restartFailed = true;
          showStagedImportRecovery(activeSystemWrap(wrap));
        } else {
          setTransferResult(activeSystemWrap(wrap), 'Import failed.', true);
        }
      } finally {
        setTransferBusy(activeSystemWrap(wrap), false);
      }
      if (restartFailed) applyStagedImportState(activeSystemWrap(wrap), true);
    });

    wrap.querySelector('#sys-import-restart-retry')?.addEventListener('click', async () => {
      if (_transferBusy || !_stagedPortableImport) return;
      setTransferBusy(wrap, true);
      setTransferResult(wrap, 'Restarting QuotaBar…');
      _portableRestartFailed = false;
      let failed = false;
      try {
        const confirmation = await QB.ipc.invoke('system:confirm-portable-import-restart');
        if (!confirmation?.ok) throw new Error('Portable import restart confirmation failed');
        const retry = activeSystemWrap(wrap).querySelector('#sys-import-restart-retry');
        if (retry) retry.hidden = true;
      } catch {
        console.error('system:confirm-portable-import-restart failed');
        failed = true;
        showStagedImportRecovery(activeSystemWrap(wrap));
      } finally {
        setTransferBusy(activeSystemWrap(wrap), false);
      }
      if (failed) applyStagedImportState(activeSystemWrap(wrap), true);
    });

    // Delete panel
    const stepSelect = wrap.querySelector('#sys-del-step-select');
    const stepConfirm = wrap.querySelector('#sys-del-step-confirm');

    function showSelectStep(focusBack = false) {
      stepSelect.hidden = false;
      stepConfirm.hidden = true;
      if (focusBack) wrap.querySelector('#sys-delete-confirm')?.focus();
    }

    function showConfirmStep() {
      if (_transferBusy || _deleteRefreshBlocked) return;
      const selected = [...wrap.querySelectorAll('.sys-delete-row.selected')];
      const groups = selected.map((row) => DELETE_GROUPS.find((g) => g.id === row.dataset.deleteGroup)).filter(Boolean);
      const stats = groups.map(g => groupStats(g.pathIds, _data?.app?.paths ?? []));
      const empty = stats.every(item => item.empty);
      const action = groups.length === 1 ? 'Delete ' + groups[0].label.toLowerCase() : 'Delete selected data';

      const rows = groups.map((g, index) => {
        return `<div class="sys-del-con-row">
          <div class="sys-del-con-name">${QB.esc(g.label)}<span class="sys-del-con-size">${stats[index].label}</span></div>
          <div class="sys-del-con-text">${QB.esc(g.consequence)}</div>
          <button type="button" class="dialog-close" data-omit="${g.id}" aria-label="Remove ${QB.esc(g.label)} from selection">×</button>
        </div>`;
      }).join('');

      stepConfirm.innerHTML = `
        <div class="qb-row"><h2>Confirm deletion</h2><span class="muted">Step 2 of 2</span></div>
        <div class="qb-notice warn">
          ${warnIcon()} This action cannot be undone.
        </div>
        ${rows}
        <div class="sys-del-footer" style="margin-top:8px">
          <div class="sys-del-result" id="sys-del-result2"></div>
          <button class="qb-btn sys-action" id="sys-del-back">Back</button>
          <button class="qb-btn sys-action danger" id="sys-del-execute" ${empty ? 'disabled' : ''}>
            ${QB.esc(action)}
          </button>
        </div>`;

      stepSelect.hidden = true;
      stepConfirm.hidden = false;

      stepConfirm.querySelectorAll('[data-omit]').forEach(button => button.addEventListener('click', () => {
        if (_transferBusy || _deleteRefreshBlocked) return;
        wrap.querySelector(`[data-delete-group="${button.dataset.omit}"]`)?.click();
        if (wrap.querySelector('.sys-delete-row.selected')) showConfirmStep();
        else {
          showSelectStep();
          wrap.querySelector('#sys-delete-cancel').focus();
        }
      }));
      wrap.querySelector('#sys-del-back')?.addEventListener('click', () => {
        if (_transferBusy) return;
        showSelectStep(true);
      });
      wrap.querySelector('#sys-del-back')?.focus();
      wrap.querySelector('#sys-del-execute')?.addEventListener('click', async () => {
        if (empty || _transferBusy || _deleteRefreshBlocked || _stagedPortableImport) return;
        setTransferBusy(wrap, true);
        wrap.querySelector('#sys-del-back').disabled = true;
        const resultEl = wrap.querySelector('#sys-del-result2');
        const groupIds = groups.map((g) => g.id);
        let deletionSucceeded = false;
        try {
          const result = await QB.ipc.invoke('system:delete-app-data', groupIds);
          if (result?.ok) {
            deletionSucceeded = true;
            if (resultEl) resultEl.textContent = `${result.deleted.length} file(s) deleted`;
            _data = null;
            setTimeout(async () => {
              try {
                const report = await loadData(true);
                _transferBusy = false;
                _deleteRefreshBlocked = false;
                renderUI(activeSystemWrap(wrap), report);
              } catch {
                console.error('system refresh after delete failed');
                _transferBusy = false;
                _deleteRefreshBlocked = true;
                const liveWrap = activeSystemWrap(wrap);
                showDelete(false);
                setTransferBusy(liveWrap, false);
                liveWrap.querySelector('#sys-refresh')?.focus();
                setTransferResult(liveWrap, 'Data was deleted, but the System view could not refresh. Select Scan before deleting again.', true);
              }
            }, 1200);
          } else {
            if (resultEl) { resultEl.textContent = 'Error deleting'; resultEl.classList.add('error'); }
            wrap.querySelector('#sys-del-back').disabled = false;
          }
        } catch {
          console.error('system:delete-app-data failed');
          if (resultEl) { resultEl.textContent = 'Error deleting'; resultEl.classList.add('error'); }
          wrap.querySelector('#sys-del-back').disabled = false;
        } finally {
          if (!deletionSucceeded) setTransferBusy(wrap, false);
        }
      });
    }

    deleteToggle?.addEventListener('click', () => {
      if (_transferBusy || _deleteRefreshBlocked) return;
      const open = deletePanel.hidden;
      if (open) {
        showImport(false);
        showSelectStep();
      }
      showDelete(open, !open);
    });
    wrap.querySelector('#sys-delete-cancel')?.addEventListener('click', () => {
      if (_transferBusy) return;
      showDelete(false, true);
      showSelectStep();
    });
    wrap.querySelectorAll('.sys-delete-row').forEach((row) => {
      row.addEventListener('click', () => {
        if (_transferBusy || _deleteRefreshBlocked) return;
        row.classList.toggle('selected');
        row.setAttribute('aria-pressed', String(row.classList.contains('selected')));
        updateDeleteConfirmBtn(wrap);
      });
    });
    wrap.querySelector('#sys-delete-confirm')?.addEventListener('click', () => {
      if (_transferBusy || _deleteRefreshBlocked) return;
      showConfirmStep();
    });

    bindUpdateActions(wrap);

    bindRoots(wrap, 'claude', 'claudeRoots', 'system:claude-roots:suggest');
    bindRoots(wrap, 'codex', 'codexHomes', 'system:codex-homes:suggest');
    setTransferBusy(wrap, _transferBusy);
    if (_stagedPortableImport) applyStagedImportState(wrap, _portableRestartFailed && !_transferBusy);
  }

  function bindRoots(wrap, id, key, channel) {
    const panel = wrap.querySelector(`#sys-${id}-root-panel`);
    const result = () => wrap.querySelector(`#sys-${id}-roots-result`);
    const inputs = () => [...wrap.querySelectorAll(`.sys-${id}-root-input`)].map(input => input.value);
    const next = () => wrap.querySelector(`#sys-${id}-root-new`).value;
    function setResult(text, error = false) {
      result().textContent = text;
      result().classList.toggle('error', error);
    }
    panel.querySelectorAll('.sys-root-input').forEach(input => input.addEventListener('input', () => {
      const current = inputs();
      const modified = next().trim() || JSON.stringify(current) !== JSON.stringify(_settings?.[key] ?? []);
      if (modified) _drafts[id] = { roots: current, next: next() };
      else delete _drafts[id];
      setResult(modified ? 'Unsaved changes' : '');
    }));

    async function save(values, message, keepNew = false) {
      if (_rootSaveBusy) return;
      _rootSaveBusy = true;
      const controls = panel.querySelectorAll('input, button:not(:disabled)');
      controls.forEach(control => { control.disabled = true; });
      setResult('Saving…');
      try {
        await QB.ipc.invoke('settings:save', { [key]: uniqueStrings(values) });
        _settings = await QB.ipc.invoke('settings:get');
        if (keepNew && next().trim()) _drafts[id] = { roots: uniqueStrings(values), next: next() };
        else delete _drafts[id];
        QB.ipc.send('quota:refresh');
        QB.ipc.send('quota:recompute-cost');
        _data = await loadData(true);
        renderUI(wrap, _data);
        setResult(message);
      } catch {
        setResult('Could not save or refresh. Check with Scan.', true);
      } finally {
        controls.forEach(control => { control.disabled = false; });
        _rootSaveBusy = false;
      }
    }

    wrap.querySelector(`#sys-${id}-roots-save`).addEventListener('click', () => save([...inputs(), next()], 'Saved'));
    wrap.querySelector(`#sys-${id}-root-add`).addEventListener('click', () => {
      if (!next().trim()) {
        wrap.querySelector(`#sys-${id}-root-new`).focus();
        return;
      }
      return save([...inputs(), next()], 'Added');
    });
    wrap.querySelectorAll(`.sys-${id}-root-remove`).forEach(btn => btn.addEventListener('click', () => {
      const roots = inputs();
      roots.splice(Number(btn.dataset.index), 1);
      return save(roots, 'Removed', true);
    }));
    wrap.querySelectorAll(`.sys-${id}-suggestion-add`).forEach(btn => btn.addEventListener('click', () =>
      save([...inputs(), btn.dataset.path], 'Added', true)));
    wrap.querySelector(`#sys-${id}-wsl-detect`).addEventListener('click', async event => {
      const btn = event.currentTarget;
      btn.disabled = true;
      btn.classList.add('loading');
      setResult('Scanning WSL…');
      try {
        const suggestions = await QB.ipc.invoke(channel);
        if (id === 'claude') _claudeSuggestions = suggestions;
        else _codexSuggestions = suggestions;
        renderUI(wrap, _data);
      } catch {
        setResult('WSL scan failed', true);
      } finally {
        btn.disabled = false;
        btn.classList.remove('loading');
      }
    });
  }

  function updateDeleteConfirmBtn(wrap) {
    const selected = [...wrap.querySelectorAll('.sys-delete-row.selected')];
    const btn = wrap.querySelector('#sys-delete-confirm');
    if (!btn) return;
    const totalBytes = selected.reduce((sum, row) => {
      const group = DELETE_GROUPS.find((g) => g.id === row.dataset.deleteGroup);
      return group ? sum + groupStats(group.pathIds, _data?.app?.paths ?? []).bytes : sum;
    }, 0);
    btn.disabled = selected.length === 0;
    btn.textContent = selected.length === 0 ? 'Review selection' : `Review selection · ${fmtBytes(totalBytes)}`;
  }

})();
