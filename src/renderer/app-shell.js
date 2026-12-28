/* global QB */
'use strict';

(function () {

    let layoutReady = false;
    let lastRefreshedAt = null;
    let footerTimer     = null;
    let activePillVal    = 60;
    let activeProxyMode  = 'auto';
    let _lastSnapshots   = null;
    let inSettings       = false;

    let activeTab = 'live';

    const TAB_ORDER = ['live', 'analytics', 'models', 'notifications', 'history', 'plans', 'system'];

    function showView() {
      QB.portalTip?.hide();
      for (const name of TAB_ORDER) {
        const view = document.getElementById('view-' + (name === 'live' ? 'dashboard' : name));
        const active = !inSettings && name === activeTab;
        view.hidden = !active;
        const button = document.getElementById('tab-' + name);
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
      }
      document.getElementById('view-settings').hidden = !inSettings;
      QB.liveDetails?.refreshStatus();
      QB.refreshAgents?.();
      QB.refreshAccounts?.();
      const settings = document.getElementById('btn-settings');
      settings.classList.toggle('active', inSettings);
      settings.setAttribute('aria-pressed', String(inSettings));
    }

    function switchTab(tab, section) {
      if (!TAB_ORDER.includes(tab)) return;
      inSettings = false;
      if (activeTab === 'history' && tab !== 'history') QB.historyInsights?.cancel();
      activeTab = tab;
      showView();
      if (tab === 'analytics')     QB.renderAnalytics();
      if (tab === 'models')        QB.renderModels();
      if (tab === 'notifications') QB.renderNotifications(section);
      if (tab === 'history')       QB.renderHistory();
      if (tab === 'plans' && QB.renderPlans) QB.renderPlans();
      if (tab === 'system')        QB.renderSystem(section);
    }

    QB.openTab = switchTab;
    document.getElementById('planner-settings').onclick = () => {
      document.getElementById('btn-settings').click();
      document.getElementById('inp-reserve').focus();
    };
    for (const tab of TAB_ORDER) {
      const button = document.getElementById('tab-' + tab);
      button.addEventListener('click', () => switchTab(tab));
      // Start expensive tab reads on intent. Most dashboard visits only need Live.
      if (tab === 'analytics' || tab === 'models') {
        const prefetch = () => tab === 'analytics' ? QB.prefetchAnalytics?.() : QB.prefetchModels?.();
        button.addEventListener('pointerenter', prefetch);
        button.addEventListener('focus', prefetch);
      }
    }
    showView();
    QB.portalTip?.bindDataTips(document.body, '.tbtn[data-tip], .tab-btn[data-tip], .logo-version [data-tip]');
    QB.portalTip?.bindDataTips(document.getElementById('view-dashboard'), '[data-tip]');
    document.body.addEventListener('scroll', () => QB.portalTip?.hide(), true);
    document.body.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !event.defaultPrevented && inSettings) {
        event.preventDefault();
        document.getElementById('btn-back').click();
      }
    });

    // ── IPC ──────────────────────────────────────────────────────

    QB.ipc.on('quota:update', (data) => {
      const checkedAt = Date.parse(data.lastRefreshedAt);
      lastRefreshedAt = Number.isFinite(checkedAt) ? new Date(checkedAt) : null;
      clearDashboardDataCache();
      // Models-Tab-Cache invalidieren — beim nächsten Tab-Besuch frisch laden
      if (QB.clearModelsCache) QB.clearModelsCache();
      render(data.snapshots);
      QB.refreshAccounts?.();
      // Joins an in-progress cost-window switch (the skeleton then stays
      // until this fresher recompute lands too); a plain background refresh
      // updates the values silently without flashing a skeleton.
      void loadAnalyticsSummary(undefined, { skeleton: _statsLoadingCount > 0 });
      startFooterTimer();
      restartRefreshFuse();
    });

    QB.ipc.on('ui:show-tab', (tab) => switchTab(tab));

    QB.ipc.send('quota:ready');

    QB.ipc.on('quota:ready-ack', async (data) => {
      QB.windowVisible = data.visible !== false;
      document.body.classList.toggle('view-dashboard', data.viewMode === 'dashboard');
      document.body.classList.toggle('view-compact',   data.viewMode !== 'dashboard');
      const s = await QB.ipc.invoke('settings:get');
      QB.settings = s;
      QB.liveLayout.init();
      QB.liveDetails?.refreshStatus();
      layoutReady = true;
      QB.refreshAgents?.();
      QB.refreshAccounts?.();
      const compact = data.viewMode !== 'dashboard';
      for (const button of document.querySelectorAll('.tab-btn')) {
        const name = button.querySelector('.tab-lbl')?.textContent;
        if (name) button.setAttribute('aria-label', name);
        if (compact && name) button.dataset.tip = name;
      }
      const modeButton = document.getElementById('btn-view-switch');
      modeButton.dataset.tip = compact ? 'Open dashboard' : 'Switch to compact view';
      modeButton.setAttribute('aria-label', modeButton.dataset.tip);
      if (compact) modeButton.innerHTML = '<svg viewBox="0 0 16 16" stroke="currentColor" fill="none"><path d="M2 6V2h4m4 0h4v4m0 4v4h-4m-4 0H2v-4"/></svg>';
      if (_lastSnapshots) render(_lastSnapshots);
      updateFooter();
      pollIntervalSec = s.pollIntervalSeconds ?? 120;
      restartRefreshFuse();
      // Cost Window initialisieren
      const activeCostWindow = s.costWindow ?? '30d';
      document.querySelectorAll('#window-pill-grid .pill').forEach(p => {
        p.classList.toggle('active', p.dataset.win === activeCostWindow);
      });
      // Insights-Panel Zustand
      document.getElementById('insights-panel').classList.toggle('open', !!s.insightsPanelOpen);
      document.getElementById('insights-toggle').setAttribute('aria-expanded', String(!!s.insightsPanelOpen));
      // Analytics sofort laden — Skeleton statt "—"/"Lädt…" beim Start
      void loadAnalyticsSummary(activeCostWindow, { skeleton: true });
    });

    QB.ipc.on('window:pin-state', (pinned) => {
      document.getElementById('btn-pin').classList.toggle('active', pinned);
      const pin = document.getElementById('btn-pin');
      pin.dataset.tip = pinned ? 'Unpin window' : 'Keep window open';
      pin.setAttribute('aria-label', pin.dataset.tip);
      pin.setAttribute('aria-pressed', String(pinned));
    });

    void loadAppChromeMeta();

    // ── Global buttons ───────────────────────────────────────────

    document.getElementById('btn-pin').addEventListener('click', () => {
      QB.ipc.send('window:toggle-pin');
    });

    document.getElementById('btn-refresh').addEventListener('click', () => {
      const btn = document.getElementById('btn-refresh');
      btn.classList.add('spinning');
      QB.ipc.send('quota:refresh');
      setTimeout(() => btn.classList.remove('spinning'), 1600);
    });

    document.getElementById('btn-close').addEventListener('click', () => {
      QB.ipc.send('window:close');
    });

    document.getElementById('btn-view-switch').addEventListener('click', async () => {
      const settings = await QB.ipc.invoke('settings:get');
      const newMode = settings.viewMode === 'dashboard' ? 'compact' : 'dashboard';
      await QB.ipc.invoke('window:set-view', newMode);
    });

    document.getElementById('open-dashboard').addEventListener('click', () => {
      document.getElementById('btn-view-switch').click();
    });
    function closeSettings() {
      inSettings = false;
      showView();
      // The settings view hides the active tab. Repopulate reports that
      // may have been invalidated while it was hidden.
      if (activeTab === 'analytics') QB.renderAnalytics();
      if (activeTab === 'models') QB.renderModels();
      document.getElementById('btn-settings').focus();
    }
    document.getElementById('btn-back').addEventListener('click', closeSettings);
    document.getElementById('btn-settings').addEventListener('click', () => {
      if (inSettings) return closeSettings();
      inSettings = true;
      showView();
      const label = document.getElementById('tab-' + activeTab).querySelector('.tab-lbl').textContent;
      document.getElementById('settings-return').textContent = 'Back to ' + label;
      void loadSettingsUI();
    });

    // ── Interval pills ───────────────────────────────────────────

    document.querySelectorAll('#pill-grid .pill').forEach(btn => {
      btn.addEventListener('click', () => {
        activePillVal = parseInt(btn.dataset.val, 10);
        document.querySelectorAll('#pill-grid .pill').forEach(p => p.classList.remove('active'));
        btn.classList.add('active');
      });
    });

    // ── Proxy mode pills ─────────────────────────────────────────
    function applyProxyModeUI(mode) {
      activeProxyMode = mode;
      document.querySelectorAll('#proxy-mode-grid .pill').forEach(p => {
        p.classList.toggle('active', p.dataset.proxy === mode);
      });
      const urlRow = document.getElementById('proxy-url-row');
      if (urlRow) urlRow.style.display = mode === 'manual' ? '' : 'none';
    }

    document.querySelectorAll('#proxy-mode-grid .pill').forEach(btn => {
      btn.addEventListener('click', () => {
        applyProxyModeUI(btn.dataset.proxy);
        const result = document.getElementById('proxy-test-result');
        if (result) { result.textContent = ''; result.classList.remove('error'); }
      });
    });

    document.getElementById('btn-proxy-test').addEventListener('click', async () => {
      const btn = document.getElementById('btn-proxy-test');
      const result = document.getElementById('proxy-test-result');
      btn.disabled = true;
      const prevLabel = btn.textContent;
      btn.textContent = 'Testing…';
      if (result) { result.textContent = ''; result.classList.remove('error'); }
      try {
        const res = await QB.ipc.invoke('settings:test-proxy', {
          mode: activeProxyMode,
          url: document.getElementById('inp-proxy-url').value.trim(),
        });
        if (result) {
          if (res?.ok) {
            const via = res.proxyUrl ? `via ${res.proxyUrl}` : 'direct';
            result.textContent = `✓ Reachable (${via}, HTTP ${res.status})`;
            result.classList.remove('error');
          } else {
            result.textContent = `✗ ${res?.error || 'Connection failed'}`;
            result.classList.add('error');
          }
        }
      } catch (e) {
        if (result) { result.textContent = '✗ Test failed'; result.classList.add('error'); }
        console.error('settings:test-proxy failed', e);
      } finally {
        btn.disabled = false;
        btn.textContent = prevLabel;
      }
    });

    // ── Settings: load ───────────────────────────────────────────

    async function loadSettingsUI() {
      try {
        const s = await QB.ipc.invoke('settings:get');
        document.getElementById('tog-offline').checked   = !!s.pricingOfflineMode;
        document.getElementById('tog-anonymize').checked = !!s.anonymizeAccounts;
        document.getElementById('inp-min-share').value   = s.minModelTokenSharePct ?? 0;
        document.getElementById('inp-reserve').value = s.budgetReservePercent ?? 0;
        document.getElementById('inp-weekend').value = s.weekendWeightPercent ?? 100;
        document.getElementById('tog-resets').checked = s.trackResetCredits !== false;
        document.getElementById('tog-accounts').checked = !!s.additionalAccounts;
        document.getElementById('tog-service-status').checked = !!s.serviceStatusEnabled;
        document.getElementById('tog-adaptive').checked = !!s.adaptivePolling;
        document.getElementById('tog-openrouter').checked = !!s.openRouterEnabled;
        document.getElementById('tog-deepseek').checked = !!s.deepSeekEnabled;
        const proxy = s.proxy || { mode: 'auto', url: '' };
        document.getElementById('inp-proxy-url').value = proxy.url || '';
        applyProxyModeUI(['off', 'auto', 'manual'].includes(proxy.mode) ? proxy.mode : 'auto');
        QB.settings = s;

        void QB.accountEditor?.showPin();
        activePillVal = s.pollIntervalSeconds ?? 120;
        const stdVals = [30, 60, 120, 300];
        const closest = stdVals.reduce((a, b) =>
          Math.abs(b - activePillVal) < Math.abs(a - activePillVal) ? b : a);
        document.querySelectorAll('#pill-grid .pill').forEach(p => {
          p.classList.toggle('active', parseInt(p.dataset.val, 10) === closest);
        });
      } catch (e) {
        console.error('Failed to load settings', e);
      }
    }

    // ── Settings: save ───────────────────────────────────────────

    document.getElementById('btn-save').addEventListener('click', async () => {
      for (const id of ['inp-reserve', 'inp-weekend']) {
        if (!document.getElementById(id).reportValidity()) return;
      }
      const btn = document.getElementById('btn-save');
      btn.disabled = true;
      btn.textContent = 'Saving…';

      const rawShare = Number(document.getElementById('inp-min-share').value);
      const payload = {
        pollIntervalSeconds: activePillVal,
        budgetReservePercent: Number(document.getElementById('inp-reserve').value),
        weekendWeightPercent: Number(document.getElementById('inp-weekend').value),
        trackResetCredits: document.getElementById('tog-resets').checked,
        additionalAccounts: document.getElementById('tog-accounts').checked,
        serviceStatusEnabled: document.getElementById('tog-service-status').checked,
        adaptivePolling: document.getElementById('tog-adaptive').checked,
        openRouterEnabled: document.getElementById('tog-openrouter').checked,
        deepSeekEnabled: document.getElementById('tog-deepseek').checked,
        pricingOfflineMode:  document.getElementById('tog-offline').checked,
        anonymizeAccounts:   document.getElementById('tog-anonymize').checked,
        minModelTokenSharePct: Number.isFinite(rawShare) ? Math.min(100, Math.max(0, rawShare)) : 0,
        proxy: {
          mode: activeProxyMode,
          url: document.getElementById('inp-proxy-url').value.trim(),
        },
      };

      try {
        await QB.ipc.invoke('settings:save', payload);
        pollIntervalSec = activePillVal;
        restartRefreshFuse();
        clearDashboardDataCache();
        if (QB.clearAnalyticsCache) QB.clearAnalyticsCache();
        if (QB.clearModelsCache) QB.clearModelsCache();
        const privacyChanged = QB.settings?.anonymizeAccounts !== payload.anonymizeAccounts;
        QB.settings = { ...(QB.settings || {}), ...payload };
        void QB.accountEditor?.showPin();
        if (privacyChanged) {
          QB.resetHistoryPrivacy?.();
          QB.refreshAgents?.();
        }
        if (!inSettings && activeTab === 'models') QB.renderModels();
        QB.closeHistoryDay?.();
        if (_lastSnapshots) render(_lastSnapshots);
        btn.textContent = '✓ Saved';
        setTimeout(() => { btn.textContent = 'Save settings'; btn.disabled = false; }, 1800);
      } catch {
        btn.textContent = 'Error — try again';
        btn.disabled = false;
      }
    });
    // ── Render ────────────────────────────────────────────

    function render(snapshots) {
      _lastSnapshots = snapshots;
      QB.renderLive(snapshots);
      QB.planner?.update({ snapshots });
    }

    async function loadAppChromeMeta() {
      try {
        const meta = await QB.ipc.invoke('app:meta');
        const versionEl = document.getElementById('titlebar-version');
        if (versionEl && meta?.version) {
          versionEl.textContent = `v${meta.version}`;
          versionEl.dataset.tip = meta.variant?.label ? `${meta.variant.label} build` : '';
        }
      } catch (e) {
        console.error('app:meta failed', e);
      }
    }

    // ── Analytics Summary laden ──────────────────────────────────────

    const analyticsSummaryCache = new Map();

    function activeCostWindowFromUI() {
      return document.querySelector('#window-pill-grid .pill.active')?.dataset.win ?? '30d';
    }

    function statsVisible() {
      return layoutReady && QB.liveLayout.shown('stats') && (document.body.classList.contains('view-compact')
        ? QB.settings?.insightsPanelOpen : QB.liveLayout.expanded('stats'));
    }

    QB.refreshLiveStats = () => {
      if (statsVisible()) void loadAnalyticsSummary();
      else clearInactiveSummaryRetries(null);
    };

    async function loadAnalyticsSummary(costWindow, { skeleton = false } = {}) {
      if (!statsVisible()) return;
      const win = costWindow ?? activeCostWindowFromUI();
      clearInactiveSummaryRetries(win);
      // Synchronous (before the first await): the old values are already
      // replaced by skeleton bars when the click handler returns.
      if (skeleton) setQuickStatsLoading();
      const token = ++_summaryRenderToken;
      try {
        const s = await loadAnalyticsSummaryForWindow(win);
        if (token !== _summaryRenderToken) return; // stale — a newer request owns the UI
        if (QB.isPortableDataPreparing(s)) {
          QB.schedulePortableDataRetry(`analytics-summary:${win}`, () => loadAnalyticsSummary(win));
        } else {
          QB.clearPortableDataRetry(`analytics-summary:${win}`);
        }
        if (_statsLoadingCount > 0) {
          // Hold the result until every in-flight load is done, so the
          // numbers appear exactly once instead of changing after the fact.
          _pendingSummary = { token, summary: s };
        } else {
          renderSummary(s);
        }
      } catch (e) {
        console.error('analytics:summary failed', e);
      } finally {
        if (skeleton) clearStatsLoading();
      }
    }

    function renderSummary(s) {
      if (QB.isPortableDataPreparing(s)) {
        for (const el of document.querySelectorAll('#qs-grid .qs-tile-val')) el.textContent = 'Preparing data…';
        document.getElementById('ins-cost-roi').textContent = 'Preparing data…';
        document.getElementById('ins-days-session').textContent = '';
        renderSparkline([]);
        const tbody = document.getElementById('top-models-body');
        if (tbody) tbody.innerHTML = '<tr><td colspan="3" style="text-align:center">Preparing data…</td></tr>';
        return;
      }
      updateQuickStats(s);
      updateTopModels(s);
      updateInsights(s);
    }

    function loadAnalyticsSummaryForWindow(costWindow) {
      if (!analyticsSummaryCache.has(costWindow)) {
        analyticsSummaryCache.set(
          costWindow,
          QB.ipc.invoke('analytics:summary', { costWindow }).catch(error => {
            analyticsSummaryCache.delete(costWindow);
            throw error;
          }).then(summary => {
            if (QB.isPortableDataPreparing(summary)) analyticsSummaryCache.delete(costWindow);
            return summary;
          })
        );
      }
      return analyticsSummaryCache.get(costWindow);
    }

    function clearDashboardDataCache() {
      analyticsSummaryCache.clear();
      clearInactiveSummaryRetries(null);
    }

    QB.refreshPlanCosts = function refreshPlanCosts() {
      clearDashboardDataCache();
      void loadAnalyticsSummary();
      QB.ipc.send('quota:recompute-cost');
    };

    function clearInactiveSummaryRetries(activeWindow) {
      for (const win of ['7d', '30d', 'all']) {
        if (win !== activeWindow) QB.clearPortableDataRetry(`analytics-summary:${win}`);
      }
    }

    // Reference counter: the skeleton stays as long as at least one
    // skeleton-holding load is in flight; the result of the newest request
    // is rendered exactly once when the counter reaches zero.
    let _statsLoadingCount = 0;
    let _summaryRenderToken = 0;
    let _pendingSummary = null; // { token, summary }

    const TOP_MODELS_SKELETON = [72, 58, 44].map(w =>
      `<tr>
        <td><span class="skel-bar" style="width:${w}px"></span></td>
        <td><span class="skel-bar" style="width:34px"></span></td>
        <td><span class="skel-bar" style="width:20px"></span></td>
      </tr>`
    ).join('');

    function setQuickStatsLoading() {
      _statsLoadingCount++;
      if (_statsLoadingCount > 1) return; // skeleton already showing
      for (const el of document.querySelectorAll('#qs-grid .qs-tile-val')) {
        el.classList.remove('reveal');
        el.classList.add('skel');
      }
      const tbody = document.getElementById('top-models-body');
      if (tbody) {
        tbody.classList.remove('reveal');
        tbody.innerHTML = TOP_MODELS_SKELETON;
      }
      document.getElementById('qs-grid')?.closest('.rp-section')?.classList.add('cw-loading');
      document.getElementById('top-models-table')?.closest('.rp-section')?.classList.add('cw-loading');
    }

    function clearStatsLoading() {
      _statsLoadingCount = Math.max(0, _statsLoadingCount - 1);
      if (_statsLoadingCount > 0) return;
      // Write the held values first, then unmask — the skeleton is replaced
      // directly by the final numbers, never by a stale intermediate state.
      if (_pendingSummary && _pendingSummary.token === _summaryRenderToken) {
        renderSummary(_pendingSummary.summary);
      }
      _pendingSummary = null;
      const vals = document.querySelectorAll('#qs-grid .qs-tile-val');
      for (const el of vals) el.classList.remove('skel', 'reveal');
      // Force a reflow so the reveal animation restarts even when the cached
      // data resolved before the skeleton was ever painted (instant switch).
      void document.getElementById('qs-grid')?.offsetWidth;
      for (const el of vals) el.classList.add('reveal');
      document.getElementById('top-models-body')?.classList.add('reveal');
      document.getElementById('qs-grid')?.closest('.rp-section')?.classList.remove('cw-loading');
      document.getElementById('top-models-table')?.closest('.rp-section')?.classList.remove('cw-loading');
    }

    function updateQuickStats(s) {
      const roi = s.roiFactor?.combined ?? 0;
      const partial = s.partialPricing?.all;
      const cost = s.apiCostUSD?.total ?? 0;
      const vals = {
        'qs-api-cost':    partial && !cost ? '—' : '$' + cost.toFixed(2).replace(/\.00$/, ''),
        'qs-roi':         partial || !s.subscriptionCostUSD?.total ? '—' : `${roi.toFixed(2)}×`,
        'qs-active-days': `${s.activeDays ?? 0}/${s.windowDays ?? 30}`,
        'qs-session':     `${s.avgSessionMinutes ?? 0} min`,
      };
      for (const [id, val] of Object.entries(vals)) {
        const el = document.getElementById(id);
        if (el) { el.textContent = val; }
      }
      const win = activeCostWindowFromUI();
      const winLabel = win === '7d' ? '7d' : win === 'all' ? 'all time' : '30d';
      const lbl = document.getElementById('qs-api-cost-lbl');
      if (lbl) lbl.textContent = partial ? 'Partial pricing' : 'API equivalent';
      if (lbl) lbl.dataset.window = winLabel;
      const tip = document.getElementById('qs-api-cost-tip');
      if (tip) {
        tip.tabIndex = 0;
        const period = win === 'all' ? 'All stored usage, including archived events.'
          : `Last ${win === '7d' ? 7 : 30} local calendar days including today. Provider cards use a rolling window.`;
        tip.dataset.tip = partial ? period + ' Only known costs are included. ROI is unavailable.' : period;
      }
    }

    function updateTopModels(s) {
      const tbody = document.getElementById('top-models-body');
      // Rows are recreated below; without this, silent background refreshes
      // would replay the staggered reveal animation on every poll.
      tbody.classList.remove('reveal');
      if (!s.topModels?.length) {
        tbody.innerHTML = '<tr><td colspan="3" style="color:var(--t400);text-align:center">No data</td></tr>';
        return;
      }
      tbody.innerHTML = s.topModels.map(m =>
        `<tr>
          <td class="model-name" tabindex="0" data-tip="${QB.esc(m.model)}"><span class="model-dot" style="background:${QB.providerColor(m.provider)}"></span>${QB.esc(QB.shortModelName(m.model, 'display'))}</td>
          <td>$${m.costUSD.toFixed(2)}</td>
          <td>${(m.pctOfTotal * 100).toFixed(1)}%</td>
        </tr>`
      ).join('');
    }

    function updateInsights(s) {
      const roi  = s.roiFactor?.combined ?? 0;
      const cost = s.apiCostUSD?.total ?? 0;
      const sub  = s.subscriptionCostUSD?.total ?? 0;
      const costRow = document.getElementById('ins-cost-roi');
      costRow.textContent = s.partialPricing?.all
        ? 'Partial pricing · ROI unavailable'
        : sub ? `$${cost.toFixed(2)} · ${roi.toFixed(2)}× ROI` : `$${cost.toFixed(2)} API equivalent`;
      costRow.dataset.tip = s.partialPricing?.all ? 'Only known costs are included.'
        : `$${cost.toFixed(2)} API equivalent vs $${sub.toFixed(2)} subscription`;
      document.getElementById('ins-days-session').textContent =
        `${s.windowDays ?? 30} days · ${s.activeDays ?? 0} active · Avg ${s.avgSessionMinutes ?? 0}m`;
      renderSparkline(s.sparkline7d ?? []);
    }

    function renderSparkline(data) {
      const small = document.getElementById('ins-sparkline');
      const plot = document.getElementById('ins-plot');
      const large = document.getElementById('qs-sparkline');
      if (!data.length) { plot.innerHTML = ''; delete small.dataset.tip; large.innerHTML = ''; return; }
      const dates = data.map(day => new Date(day.date + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric' }));
      const tooltip = data.map((day, i) =>
        `${dates[i]} · Claude $${day.claudeUSD.toFixed(2)} · Codex $${day.codexUSD.toFixed(2)}`
      ).join('\n');
      function draw(series, compact = false) {
        const max = Math.max(.01, ...series.flatMap(item => item.values));
        const x = i => 2 + i * 396 / Math.max(data.length - 1, 1);
        const lines = series.map(({ color, values }) => {
          const points = values.map((value, i) => `${x(i)},${46 - value / max * 40}`).join(' ');
          return `<polygon points="2,50 ${points} ${x(values.length - 1)},50" fill="${color}" opacity=".085"/>
            <polyline points="${points}" stroke="${color}" stroke-width="2" vector-effect="non-scaling-stroke" fill="none" stroke-linejoin="round"/>`;
        }).join('');
        return `<svg viewBox="0 0 400 50" preserveAspectRatio="none" ${compact ? '' : `role="img" aria-label="Daily API cost for the last seven days" tabindex="0" data-tip="${QB.esc(tooltip)}"`}>${lines}</svg>`;
      }
      small.dataset.tip = tooltip;
      plot.innerHTML = draw([{ color: 'var(--green)', values: data.map(day => day.claudeUSD + day.codexUSD) }], true);
      large.innerHTML = draw([
        { color: 'var(--claude-col)', values: data.map(day => day.claudeUSD) },
        { color: 'var(--codex-col)', values: data.map(day => day.codexUSD) },
      ]) + `<div class="qb-row muted"><span>${dates[0]}</span><div class="qs-legend">
        <span><i class="model-dot" style="background:var(--claude-col)"></i>Claude</span>
        <span><i class="model-dot" style="background:var(--codex-col)"></i>Codex</span>
      </div><span>${dates[dates.length - 1]}</span></div>`;
    }

    document.getElementById('ins-sparkline').addEventListener('click', () => {
      const shown = !document.getElementById('right-panel').classList.contains('compact-expanded');
      QB.liveLayout.compact(shown);
      if (shown) document.getElementById('right-panel').scrollIntoView({ block: 'nearest' });
    });

    // Compact insights
    document.getElementById('insights-toggle').addEventListener('click', async () => {
      const panel = document.getElementById('insights-panel');
      document.getElementById('insights-body').classList.add('fold-motion');
      const isOpen = panel.classList.toggle('open');
      const toggle = document.getElementById('insights-toggle');
      QB.settings.insightsPanelOpen = isOpen;
      QB.refreshLiveStats();
      QB.liveLayout.apply();
      toggle.setAttribute('aria-expanded', String(isOpen));
      try {
        await QB.ipc.invoke('settings:save', { insightsPanelOpen: isOpen });
      } catch {
        QB.settings.insightsPanelOpen = !isOpen;
        QB.liveLayout.apply();
        panel.classList.toggle('open', !isOpen);
        toggle.setAttribute('aria-expanded', String(!isOpen));
      }
    });

    // Cost-Window-Pills im rechten Panel
    document.querySelectorAll('#window-pill-grid .pill').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#window-pill-grid .pill').forEach(p => p.classList.remove('active'));
        btn.classList.add('active');
        const win = btn.dataset.win;
        void loadAnalyticsSummary(win, { skeleton: true });
        void QB.ipc.invoke('settings:save', { costWindow: win }).then(() => {
          QB.ipc.send('quota:recompute-cost');
        });
      });
    });

    // ── Footer ────────────────────────────────────────────────────

    function startFooterTimer() {
      if (footerTimer) clearInterval(footerTimer);
      updateFooter();
      footerTimer = setInterval(updateFooter, 5000);
    }
    // Null means additional accounts are enabled but have not reported yet.
    let accountWarning = null;
    QB.setAccountWarning = message => {
      accountWarning = message;
      updateFooter();
    };

    function updateFooter() {
      const el = document.getElementById('footer-ts');
      const snapshots = _lastSnapshots ?? [];
      const stale = snapshots.filter(s => s.status === 'stale');
      const failed = snapshots.filter(s => s.status === 'error' || s.status === 'not_authenticated');
      const offline = !snapshots.length || failed.length === snapshots.length;
      const label = offline ? 'Live data unavailable' : failed.length ? 'Some limits unavailable'
        : stale.length > 1 ? 'Readings are stale' : stale.length ? `${stale[0].provider === 'codex' ? 'Codex' : 'Claude'} data is stale`
        : accountWarning === null ? 'Primary accounts online' : accountWarning || 'Quota readings current';
      document.body.style.setProperty('--health-color', offline ? 'var(--gray)' : stale.length || failed.length || accountWarning ? 'var(--yellow)' : 'var(--green)');
      const sec = lastRefreshedAt ? Math.max(0, Math.round((Date.now() - lastRefreshedAt.getTime()) / 1000)) : null;
      const time = sec === null ? 'Waiting for data' : sec < 10 ? 'Checked just now' :
        'Checked ' + (sec < 60 ? sec + 's ago' : Math.floor(sec / 60) + 'm ago');
      document.getElementById('header-ts').textContent = time;
      el.classList.toggle('account-warning', !!accountWarning && label === accountWarning);
      el.textContent = document.body.classList.contains('view-compact') && !offline && !stale.length && !failed.length && !accountWarning ? time : label;
    }

    // ── Refresh-Fuse ──────────────────────────────────────────────

    let pollIntervalSec = 60;

    function restartRefreshFuse() {
      const fill = document.getElementById('refresh-fuse-fill');
      if (!fill) return;
      // Beim Öffnen mitten im Intervall nicht bei 0 starten: bereits
      // verstrichene Zeit per negativem animation-delay überspringen.
      const elapsed = lastRefreshedAt
        ? Math.min(Math.max((Date.now() - lastRefreshedAt.getTime()) / 1000, 0), pollIntervalSec)
        : 0;
      fill.style.setProperty('--fuse-duration', pollIntervalSec + 's');
      fill.style.animationDelay = `-${elapsed}s, ${pollIntervalSec - elapsed}s`;
      fill.classList.remove('run');
      void fill.offsetWidth; // Reflow erzwingen, damit die Animation neu startet
      fill.classList.add('run');
    }
})();
