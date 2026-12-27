/* global QB, Chart */
'use strict';

window.QB = window.QB || {};

// IIFE-gekapselt, damit top-level let/const/function (z. B. _initialized,
// _minDate, PRESETS) nicht mit gleichnamigen Symbolen anderer Tab-Skripte im
// gemeinsamen globalen Scope kollidieren (sonst SyntaxError beim Laden des
// nachfolgenden history.js → QB.renderHistory bliebe undefiniert).
(function () {
const _windowHistory = QB.createAnalyticsWindowHistory(() => _agg, () => _provider);
const sections = QB.sections('Analytics views', [
  ['overview', 'Overview'], ['activity', 'Activity'], ['patterns', 'Patterns'],
  ['efficiency', 'Efficiency'], ['windows', 'Windows'],
]);
const { _buildHourHeatmap } = QB.createAnalyticsActivity(_pick);
const { _statTooltip, _activityHeatColor, _cumulativeRoiSeries, _isoWeekStart, _isoWeekNum, _aggregateBuckets, _bucketLabel, _visibleLineDatasets, _weekdayLabel } = QB.analyticsHelpers;

let _lineChart    = null;
let _donutChart   = null;
let _sessionTimeChart = null;
let _initialized  = false;
let _minDate      = null;
let _activePreset = null;
let _from         = null;
let _to           = null;
let _lastData     = null;     // aktuell gerendertes AnalyticsData (für Chart-Toggles)
let _chartMode = 'cost';
let _bars = true;
let _provider     = 'all';    // globaler Provider-Toggle: 'all' | 'claude' | 'codex' — steuert ALLE provider-abhängigen Sektionen
let _agg          = 'daily';  // 'daily' | 'weekly' | 'monthly' | 'hourly'
let _hourlyBuckets = null;    // gecachte Stunden-Daten für den Linien-Chart
let _requestGeneration = 0;
let _cacheGeneration = 0;
const _analyticsData = QB.createAnalyticsData();


// Wählt aus einem ProviderTriple ({claude, codex, all}) die Sicht des aktuellen
// globalen Toggles; fällt auf die "all"-Sicht bzw. den Fallback zurück.
function _pick(triple, fallback) {
  if (!triple) return fallback;
  const v = triple[_provider];
  return v !== undefined && v !== null ? v : (triple.all ?? fallback);
}

// Re-rendert alle provider-abhängigen Sektionen mit den zuletzt geladenen Daten.
function _applyProvider() {
  if (!_lastData) return;
  _buildLineChart(_lastData);
  _buildSessionTimeChart(_lastData);
  _buildStats(_lastData);
  if (_clock) _buildHourHeatmap(_lastData);
  _buildMatrix(_lastData);
  _buildDayPatterns(_lastData);
  _buildOverview(_lastData);
  _buildDonut(_lastData);
  _buildTopModels(_lastData);
  _buildFiveHourPressure(_lastData);
  _buildCostEfficiency(_lastData);
}

// Period presets come from QB.filterBar (shared/filter-bar.js).

const PRESET_LABELS = {
  '7d': '7 days', '30d': '30 days', week: 'this week',
  month: 'this month', year: 'this year', all: 'all time',
};

QB.renderAnalytics = async function renderAnalytics() {
  const container = document.getElementById('analytics-content');
  if (!container) return;

  if (!_initialized) {
    _initialized = true;
    _minDate = await _fetchMinDate();
    _buildControls(container);
    await _loadAndRender();
  } else {
    // Revisited tabs must also render replacement data loaded by prefetch.
    await _loadAndRender();
  }
};

QB.prefetchAnalytics = function prefetchAnalytics() {
  const { from, to } = _presetDates('30d');
  void _analyticsData.load(_query(from, to)).catch(e => console.error('analytics prefetch failed', e));
};

QB.clearAnalyticsCache = function clearAnalyticsCache() {
  QB.clearPortableDataRetry('analytics');
  QB.clearPortableDataRetry('window-history');
  _requestGeneration++;
  _cacheGeneration++;
  _windowHistory.clear();
  _lastData = null;
  _analyticsData.clear();
  _hourlyBuckets = null;
  if (_initialized && document.getElementById('tab-analytics')?.classList.contains('active')) void _loadAndRender();
};

async function _fetchMinDate() {
  try {
    const report = await QB.ipc.invoke('reports:get', {
      type:      'daily',
      order:     'asc',
      timezone:  Intl.DateTimeFormat().resolvedOptions().timeZone,
      breakdown: false,
    });
    return report.rows?.[0]?.bucket ?? null;
  } catch {
    return null;
  }
}

function _presetDates(preset) {
  return QB.presetRange(preset, _minDate);
}

function _rangeKey() {
  return `${_from}:${_to}`;
}

function _winLabel() {
  if (_activePreset && PRESET_LABELS[_activePreset]) return PRESET_LABELS[_activePreset];
  if (_from && _to) {
    const days = Math.round((new Date(_to) - new Date(_from)) / 864e5) + 1;
    return `${days} days`;
  }
  return '';
}

function _buildControls(container) {
  _activePreset = '30d';
  ({ from: _from, to: _to } = _presetDates('30d'));
  const initial = { preset: _activePreset, from: _from, to: _to, provider: _provider, agg: _agg };
  container.innerHTML = QB.filterBar.html({ prefix: 'an', title: 'Usage analytics', sections, ...initial })
    + '<div id="an-results"></div>';
  sections.bind(container, () => {
    container.scrollTop = 0;
    for (const chart of [_lineChart, _donutChart, _sessionTimeChart]) chart?.resize?.();
    if (sections.current === 'windows') _windowHistory.rebuild();
  });
  QB.filterBar.bind({
    prefix: 'an', initial, minDate: () => _minDate,
    async onChange({ preset, from, to, provider, agg }, previous) {
      _activePreset = preset;
      _from = from;
      _to = to;
      _provider = provider;
      _agg = agg;
      if (from !== previous.from || to !== previous.to || preset !== previous.preset) return _loadAndRender();
      if (!_lastData) return;
      if (agg === 'hourly') await _ensureHourlyBuckets();
      if (!_lastData) return;
      _applyProvider();
      _windowHistory.updateTitle();
      _windowHistory.rebuild();
    },
  });
}

function _query(from = _from, to = _to) {
  return { since: from, until: to, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

async function _loadAndRender() {
  const results = document.getElementById('an-results');
  if (!results) return;

  _lastData = null;
  const request = ++_requestGeneration;
  const key = _rangeKey();
  const isCurrent = () => request === _requestGeneration && key === _rangeKey();
  results.innerHTML = '<div class="empty"><div class="spinner"></div></div>';

  try {
    const data = await _analyticsData.load(_query());
    if (!isCurrent() || data === undefined) return;
    if (QB.isPortableDataPreparing(data)) {
      results.innerHTML = '<div class="empty"><span>Preparing data…</span></div>';
      QB.schedulePortableDataRetry('analytics', () => _loadAndRender());
      return;
    }
    QB.clearPortableDataRetry('analytics');
    _hourlyBuckets = null; // Datumsbereich geändert → Stunden-Cache invalidieren
    if (_agg === 'hourly') await _ensureHourlyBuckets();
    if (!isCurrent()) return;
    _renderResults(data);
  } catch (e) {
    if (!isCurrent()) return;
    console.error('analytics:get failed', e);
    results.innerHTML = '<div class="empty"><span>Failed to load</span></div>';
  }
}

function _renderResults(data) {
  const results = document.getElementById('an-results');
  if (!results) return;
  const winLabel = QB.esc(_winLabel());
  results.innerHTML = `
    <div class="qb-notice warn qb-row" id="an-partial" hidden>
      <span><b>Partial pricing</b> · Costs include priced usage only. All tokens are included. ROI is unavailable.</span>
      <button class="qb-link" id="an-history">View history<i class="qb-chevron"></i></button>
    </div>
    <div class="qb-stack" data-pane="overview">
      <section class="qb-panel an-overview">
        <div class="an-overview-kpis" id="an-overview-kpis"></div>
        <div class="qb-row an-section-head">
          <h2 id="an-line-title"></h2>
          <div class="hr-chart-legend" id="an-line-legend"></div>
          <div class="qb-row">
            <button type="button" class="an-plot" id="an-plot" data-tip="Switch between bars and lines" aria-label="Switch between bars and lines">
              <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.25"><path d="M1 12l5-6 4 3 5-7M1 15h14"/></svg>
            </button>
            <div class="qb-segment" id="an-ctype-pills">
              <button data-ctype="cost">Cost</button><button data-ctype="tokens">Tokens</button><button data-ctype="roi">ROI</button>
            </div>
          </div>
        </div>
        <div class="an-chart-wrap"><canvas id="an-line-canvas"></canvas></div>
      </section>
      <div class="qb-pair">
        <section class="qb-panel" aria-label="Usage breakdown">
          <h2>Cost by provider</h2>
          <div class="an-cost-row">
            <div class="an-donut-wrap"><canvas id="an-donut-canvas"></canvas><div id="an-donut-center"></div></div>
            <div id="an-legend"></div>
          </div>
        </section>
        <section class="qb-panel" id="an-mix"></section>
      </div>
    </div>
    <div class="qb-stack" data-pane="activity" hidden>
      <section class="qb-panel">
        <div class="qb-row an-section-head">
          <h2 id="an-session-time-title"></h2>
          <div class="hr-chart-legend" id="an-session-time-legend"></div>
        </div>
        <div class="an-chart-wrap"><canvas id="an-session-time-canvas"></canvas></div>
      </section>
      <section class="qb-panel">
        <div class="qb-row"><h2>Activity stats</h2><i class="info-icon" tabindex="0" data-tip="Average session time measures the time between first and last activity. Sessions with a single event count toward sessions but have no measurable duration.">i</i></div>
        <div class="an-stats-grid" id="an-stats-grid"></div>
      </section>
    </div>
    <div class="qb-stack" data-pane="patterns" hidden>
      <section class="qb-panel an-patterns">
        <div class="qb-row"><h2>Hourly activity</h2>
          <div class="qb-segment"><button id="an-grid" class="active">Heatmap</button><button id="an-clock">Clock</button></div>
        </div>
        <div id="an-matrix"></div><div id="an-hour-heatmap" hidden></div>
      </section>
      <div class="qb-pair an-pattern-pair">
        <section class="qb-panel">
          <div class="qb-row"><h2 id="an-weekday-title">Cost by weekday</h2>
            <div id="an-pattern-mode" class="qb-segment"><button data-pattern="cost">Cost</button><button data-pattern="calls">Calls</button></div>
          </div>
          <div id="an-weekday-bars"></div>
        </section>
        <section class="qb-panel">
          <div class="qb-row"><h2>Top 5 days</h2><span class="muted" id="an-days-label"></span></div>
          <div id="an-top-days"></div>
        </section>
      </div>
    </div>
    <div class="qb-stack" data-pane="efficiency" hidden>
      <section class="qb-panel"><h2>Cost efficiency</h2><div id="an-cost-eff"></div></section>
      <div class="qb-pair">
        <section class="qb-panel">
          <div class="qb-row"><h2>Top models by cost</h2><span class="muted">API equivalent</span></div>
          <div id="an-top-models-body"></div>
        </section>
        <section class="qb-panel">
          <div class="qb-row"><h2>Subscription return</h2><span class="qb-tag">${winLabel}</span></div>
          <div id="an-return"></div>
          <button class="qb-link" id="an-plans">Review subscriptions<i class="qb-chevron"></i></button>
        </section>
      </div>
    </div>
    <div data-pane="windows" hidden>
      <div class="qb-pair an-window-panels">
        <section class="qb-panel"><h2>5-hour pressure</h2><div id="an-peak"></div></section>
        <section class="qb-panel">
          <h2 id="an-wh-title">${_windowHistory.title()}</h2>
          <div class="qb-row an-section-head">
            <div class="qb-segment" id="an-wh-pills">
              ${[['util','Utilization'],['used','Count'],['max','Max']].map(([mode,label]) =>
                `<button data-whmode="${mode}" class="${_windowHistory.mode() === mode ? 'active' : ''}">${label}</button>`).join('')}
            </div>
            <div class="hr-chart-legend" id="an-wh-legend"></div>
          </div>
          <div class="an-chart-wrap"><canvas id="an-wh-canvas"></canvas></div>
          <div id="an-wh-note" class="muted" hidden></div>
          <div class="qb-notice">Counts 5-hour windows with a peak above 5% against estimated weekly capacity. Highlighted points include a bonus reset.</div>
        </section>
      </div>
      <div class="qb-row muted an-window-foot">Pressure · ${winLabel}<span id="an-wh-range"></span></div>
    </div>`;

  sections.sync();
  _lastData = data;
  _applyProvider();
  _bindLineToggles();
  _bindPatterns();
  document.getElementById('an-plans').addEventListener('click', () => QB.openTab('plans'));
  document.getElementById('an-history').addEventListener('click', () => QB.openTab('history'));
  QB.portalTip?.bindDataTips(results, '[data-tip]');
  void _windowHistory.render();
}

function _lineTitle() {
  if (_chartMode === 'roi') return _agg === 'hourly' ? 'Running subscription ROI · Daily' : 'Running subscription ROI';
  const unit = { daily: 'Daily', hourly: 'Hourly', weekly: 'Weekly', monthly: 'Monthly' }[_agg];
  if (_chartMode === 'tokens') return unit + ' tokens';
  return _agg === 'weekly' || _agg === 'monthly' ? unit + ' avg. cost / day' : unit + ' cost';
}

function _sessionTimeAgg() {
  return _agg === 'hourly' ? 'daily' : _agg;
}

function _sessionTimeTitle() {
  return 'Average session time per ' + ({ daily: 'day', weekly: 'week', monthly: 'month' })[_sessionTimeAgg()];
}

function _updateSessionTimeTitle() {
  const el = document.getElementById('an-session-time-title');
  if (el) el.textContent = _sessionTimeTitle();
}

async function _ensureHourlyBuckets() {
  if (_hourlyBuckets !== null) return;
  const key = _rangeKey();
  const generation = _cacheGeneration;
  const isCurrent = () => key === _rangeKey() && generation === _cacheGeneration;
  try {
    const base = {
      type: 'hourly', limit: 168,
      since: _from || undefined, until: _to || undefined,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      order: 'asc', breakdown: false,
    };
    // One request for both providers: the main process then reads the range
    // once instead of once per provider.
    const batch = await QB.ipc.invoke('reports:get-batch', { ...base, providers: ['claude', 'codex'] });
    if (!isCurrent()) return;
    const cr = batch?.claude || {};
    const xr = batch?.codex || {};
    const cm = new Map((cr.rows || []).map(r => [r.bucket, r]));
    const xm = new Map((xr.rows || []).map(r => [r.bucket, r]));
    const all = new Set([...cm.keys(), ...xm.keys()]);
    _hourlyBuckets = Array.from(all).sort().map(b => ({
      date: b, days: 1, claudeUSD: cm.get(b)?.costUSD || 0, codexUSD: xm.get(b)?.costUSD || 0,
      claudeTokens: cm.get(b)?.totalTokens || 0, codexTokens: xm.get(b)?.totalTokens || 0,
    }));
  } catch { if (isCurrent()) _hourlyBuckets = []; }
}

function _buildLineChart(data) {
  if (_lineChart) { _lineChart.destroy(); _lineChart = null; }
  const ctx = document.getElementById('an-line-canvas');
  if (!ctx || typeof Chart === 'undefined') return;

  const partial = !!data.partialPricing?.[_provider];
  if (partial && _chartMode === 'roi') _chartMode = 'cost';
  document.querySelectorAll('#an-ctype-pills button').forEach(btn => {
    btn.disabled = partial && btn.dataset.ctype === 'roi';
    btn.classList.toggle('active', btn.dataset.ctype === _chartMode);
  });
  _updateLineTitle();

  // Hourly usage reports contain API costs and tokens only. Subscription
  // costs are billed by day, so ROI uses the daily plan series in this view.
  const isRoi = _chartMode === 'roi';
  const resolution = isRoi && _agg === 'hourly' ? 'daily' : _agg;
  const buckets = resolution === 'hourly'
    ? (_hourlyBuckets || [])
    : _aggregateBuckets(data.dailyBuckets || [], resolution);
  const labels = buckets.map(b => _bucketLabel(b.date, resolution));

  const plot = document.getElementById('an-plot');
  plot.hidden = isRoi;
  plot.setAttribute('aria-pressed', String(_bars));
  // Cost uses the mean per day. ROI accumulates costs over the selected period.
  const claudeData = isRoi
    ? _cumulativeRoiSeries(buckets, 'claudeUSD', 'claudeSubUSD')
    : _chartMode === 'tokens' ? buckets.map(b => b.claudeTokens)
    : buckets.map(b => b.days > 0 ? b.claudeUSD / b.days : 0);
  const codexData = isRoi
    ? _cumulativeRoiSeries(buckets, 'codexUSD', 'codexSubUSD')
    : _chartMode === 'tokens' ? buckets.map(b => b.codexTokens)
    : buckets.map(b => b.days > 0 ? b.codexUSD / b.days : 0);

  // Plan-Wechsel-Marker (nur Tages/Wochen/Monats-Modus).
  const dayKeys = buckets.map(b => b.date);
  const changes = resolution === 'hourly'
    ? []
    : QB.charts.mapChangesToIndex(data.planChanges || [], dayKeys);

  // "Kein Abo"-Hinweis (nur ROI): keine Abo-Baseline im sichtbaren Bereich.
  const totalSub = buckets.reduce((sum, b) => sum
    + (_provider !== 'codex' ? b.claudeSubUSD || 0 : 0)
    + (_provider !== 'claude' ? b.codexSubUSD || 0 : 0), 0);
  _renderNoPlanChip(isRoi && totalSub === 0);

  const datasets = [
    {
      label: 'Claude',
      data: claudeData,
      borderColor: '#ff9771',
      backgroundColor: 'rgba(255,151,113,0.10)',
      borderWidth: 1.5,
      pointRadius: 2,
      pointHoverRadius: 4,
      tension: 0.3,
      fill: true,
    },
    {
      label: 'Codex',
      data: codexData,
      borderColor: '#8da6ff',
      backgroundColor: 'rgba(141,166,255,0.10)',
      borderWidth: 1.5,
      pointRadius: 2,
      pointHoverRadius: 4,
      tension: 0.3,
      fill: true,
    },
  ];

  if (_bars && !isRoi) {
    for (const series of datasets) {
      series.backgroundColor = series.borderColor;
      series.borderWidth = 0;
      series.borderRadius = 4;
      series.maxBarThickness = 42;
    }
  }
  const visibleDatasets = _visibleLineDatasets(_provider, datasets);
  _renderLineLegend(visibleDatasets);

  _lineChart = QB.charts.createLine(ctx, labels, visibleDatasets, { yFormat: _chartMode, stackedBars: _bars && !isRoi, planChanges: changes });
}

function _sessionDurationBucketsFor(data) {
  const buckets = data.sessionDurationBuckets || {};
  return buckets[_sessionTimeAgg()] || [];
}

function _buildSessionTimeChart(data) {
  if (_sessionTimeChart) { _sessionTimeChart.destroy(); _sessionTimeChart = null; }
  const ctx = document.getElementById('an-session-time-canvas');
  if (!ctx || typeof Chart === 'undefined') return;

  const agg = _sessionTimeAgg();
  const buckets = _sessionDurationBucketsFor(data);
  const labels = buckets.map(b => _bucketLabel(b.date, agg));
  const datasets = [
    {
      label: 'Claude',
      data: buckets.map(b => b.claudeMinutes || 0),
      borderColor: '#ff9771',
      backgroundColor: 'rgba(255,151,113,0.10)',
      borderWidth: 1.5,
      pointRadius: 2,
      pointHoverRadius: 4,
      tension: 0.3,
      fill: true,
    },
    {
      label: 'Codex',
      data: buckets.map(b => b.codexMinutes || 0),
      borderColor: '#8da6ff',
      backgroundColor: 'rgba(141,166,255,0.10)',
      borderWidth: 1.5,
      pointRadius: 2,
      pointHoverRadius: 4,
      tension: 0.3,
      fill: true,
    },
  ];

  const visibleDatasets = _visibleLineDatasets(_provider, datasets);
  _renderSessionTimeLegend(visibleDatasets);
  _updateSessionTimeTitle();
  _sessionTimeChart = QB.charts.createLine(ctx, labels, visibleDatasets, { yFormat: 'minutes' });
}

function _legend(id, datasets, chart) {
  const legend = document.getElementById(id);
  legend.innerHTML = datasets.map((d, index) =>
    `<button data-index="${index}" aria-pressed="true"><i class="model-dot" style="background:${d.borderColor}"></i>${QB.esc(d.label)}</button>`).join('');
  for (const button of legend.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      const current = chart();
      const index = Number(button.dataset.index);
      const visible = !current.isDatasetVisible(index);
      current.setDatasetVisibility(index, visible);
      current.update();
      button.setAttribute('aria-pressed', String(visible));
    });
  }
}

function _renderLineLegend(datasets) {
  _legend('an-line-legend', datasets, () => _lineChart);
}

function _renderSessionTimeLegend(datasets) {
  _legend('an-session-time-legend', datasets, () => _sessionTimeChart);
}

// Zeigt/entfernt einen kleinen Hinweis-Chip über dem Linien-Chart, wenn im
// ROI-Modus keine Abo-Baseline hinterlegt ist. Klick navigiert zum Abos-Tab.
function _renderNoPlanChip(show) {
  const existing = document.getElementById('an-noplan-chip');
  if (!show) { existing?.remove(); return; }
  if (existing) return;

  const wrap = document.querySelector('.an-chart-wrap');
  if (!wrap) return;

  const chip = document.createElement('div');
  chip.id = 'an-noplan-chip';
  chip.className = 'an-noplan-chip';
  chip.setAttribute('role', 'button');
  chip.setAttribute('tabindex', '0');
  chip.textContent = "No subscription cost for these periods. Review plans";
  const go = () => document.getElementById('tab-plans')?.click();
  chip.addEventListener('click', go);
  chip.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); }
  });
  wrap.parentNode.insertBefore(chip, wrap);
}

function _bindLineToggles() {
  document.getElementById('an-plot').addEventListener('click', () => {
    _bars = !_bars;
    if (_lastData) _buildLineChart(_lastData);
  });
  document.querySelectorAll('#an-ctype-pills button').forEach(btn => {
    btn.addEventListener('click', () => {
      if (btn.classList.contains('active')) return;
      document.querySelectorAll('#an-ctype-pills button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      _chartMode = btn.dataset.ctype;
      _updateLineTitle();
      if (_lastData) _buildLineChart(_lastData);
    });
  });
}

function _updateLineTitle() {
  const el = document.getElementById('an-line-title');
  if (el) el.textContent = _lineTitle();
}

function _cost(data) {
  return data.apiCostUSD?.[_provider === 'all' ? 'total' : _provider] ?? 0;
}

function _buildOverview(data) {
  const partial = !!data.partialPricing?.[_provider];
  const api = data.apiCostUSD?.[_provider === 'all' ? 'total' : _provider];
  const plan = data.subscriptionCostUSD?.[_provider === 'all' ? 'total' : _provider] ?? 0;
  const roi = data.roiFactor?.[_provider === 'all' ? 'combined' : _provider] ?? 0;
  const money = value => !Number.isFinite(api) || !Number.isFinite(value) || (partial && !value) ? '—'
    : value > 0 && value < 0.01 ? '&lt;$0.01' : `$${value.toFixed(2)}`;
  const amount = money(api);
  const ret = partial || !plan ? '—' : `${roi.toFixed(2)}×`;
  const c = _provider === 'codex' ? {} : data.totalTokens?.claude ?? {};
  const x = _provider === 'claude' ? {} : data.totalTokens?.codex ?? {};
  const parts = [
    ['Cache read', (c.cacheRead || 0) + (x.cached || 0), 'var(--activity-col)'],
    ['Input', (c.input || 0) + (x.input || 0), 'var(--codex-col)'],
    ['Output', (c.output || 0) + (x.output || 0), 'var(--claude-col)'],
    ['Cache write', (c.cacheCreate || 0) + (x.cacheCreate || 0), 'var(--purple)'],
  ];
  const total = parts.reduce((sum, item) => sum + item[1], 0);
  const kpis = [
    [partial ? 'Known API cost' : 'Estimated API cost', amount],
    [partial ? 'Known daily avg.' : 'Daily average', money(api / Math.max(1, data.windowDays || 1))],
    ['Total tokens', QB.fmtTokens(total)],
    ['Sessions', _pick(data.sessionStats, {}).count ?? 0],
  ];
  document.getElementById('an-partial').hidden = !partial;
  document.getElementById('an-overview-kpis').innerHTML = kpis.map(([k, v]) =>
    `<div><span class="muted">${k}</span><strong>${v}</strong></div>`
  ).join('');
  document.getElementById('an-mix').innerHTML = `<div class="qb-row"><h2>Token mix</h2><span class="muted">${QB.fmtTokens(total)} tokens</span></div>
    <div class="an-mix-bar">${parts.filter(p => p[1]).map(([, value, color]) =>
      `<i style="flex:${value};background:${color}"></i>`).join('')}</div>
    <div class="an-mix-items">${parts.map(([name, value, color]) =>
      `<div class="qb-row" tabindex="0" data-tip="${value.toLocaleString('en-US')} tokens · ${total ? (100 * value / total).toFixed(1) : 0}%"><span><i class="model-dot" style="background:${color}"></i>${name}</span><b>${QB.fmtTokens(value)}</b></div>`
    ).join('')}</div>`;
  document.getElementById('an-return').innerHTML = `<strong class="an-roi" style="color:${!partial && plan ? QB.roiColor(roi) : 'var(--t400)'}">${ret}</strong>
    <p class="muted">${partial ? 'ROI is unavailable with partial pricing.' : plan ? 'API equivalent ÷ prorated plan cost' : 'Set up a plan to calculate ROI.'}</p>
    <div class="qb-row">${partial ? 'Known cost' : 'API equivalent'}<b>${amount}</b></div>
    <div class="qb-row">Plan cost<b>$${plan.toFixed(2)}</b></div>`;
}

function _buildDonut(data) {
  _donutChart?.destroy();
  const ctx = document.getElementById('an-donut-canvas');
  if (!ctx || typeof Chart === 'undefined') return;
  const rows = ['claude', 'codex'].filter(id => _provider === 'all' || id === _provider).map(id => ({
    label: id === 'claude' ? 'Claude' : 'Codex', cost: data.apiCostUSD?.[id] ?? 0, color: QB.providerColor(id),
  }));
  const total = _cost(data);
  _donutChart = QB.charts.createDoughnut(ctx, rows.map(p => p.label), total ? rows.map(p => p.cost) : [1],
    total ? rows.map(p => p.color) : ['#343944'], { empty: total <= 0 });
  const center = document.getElementById('an-donut-center');
  center.textContent = !total && data.partialPricing?.[_provider] ? '—' : `$${total.toFixed(2)}`;
  document.getElementById('an-legend').innerHTML = rows.map(p => `
    <div class="an-legend-row">
      <span><i class="model-dot" style="background:${p.color}"></i>${p.label}</span>
      <b>$${p.cost.toFixed(2)}</b><span class="muted">${total ? (p.cost / total * 100).toFixed(1) : 0}%</span>
    </div>`).join('');
}

function _buildTopModels(data) {
  const list = document.getElementById('an-top-models-body');
  const models = (data.topModels || []).filter(m => _provider === 'all' || m.provider === _provider).slice(0, 5);
  const max = Math.max(.001, ...models.map(m => m.costUSD));
  const total = _cost(data);
  list.innerHTML = models.length ? models.map(m => `
    <div class="an-model" style="--prov:${QB.providerColor(m.provider)}">
      <div class="an-legend-row"><span class="model-name" tabindex="0" data-tip="${QB.esc(m.model)}"><i class="model-dot"></i>${QB.esc(QB.shortModelName(m.model, 'display'))}</span>
        <b>$${m.costUSD.toFixed(2)}</b><span class="muted">${total ? (m.costUSD * 100 / total).toFixed(1) : 0}%</span></div>
      <div class="an-track"><i style="width:${m.costUSD / max * 100}%"></i></div>
    </div>`).join('') : '<div class="empty">No priced models</div>';
}

function _buildStats(data) {
  const grid = document.getElementById('an-stats-grid');
  if (!grid) return;

  const claudeTok = data.totalTokens?.claude ?? {};
  const codexTok  = data.totalTokens?.codex  ?? {};
  const claudeCacheDen = (claudeTok.input ?? 0) + (claudeTok.cacheRead ?? 0);
  const codexCacheDen  = (codexTok.input ?? 0) + (codexTok.cached ?? 0);

  // Cache-Hit folgt dem Provider-Toggle: einzeln pro Anbieter, bei "all"
  // volumengewichteter Mittelwert (wie bisher).
  let cacheRate;
  if (_provider === 'claude')      cacheRate = data.cacheHitRate?.claude ?? 0;
  else if (_provider === 'codex')  cacheRate = data.cacheHitRate?.codex ?? 0;
  else {
    const den = claudeCacheDen + codexCacheDen;
    cacheRate = den > 0
      ? (((data.cacheHitRate?.claude ?? 0) * claudeCacheDen) + ((data.cacheHitRate?.codex ?? 0) * codexCacheDen)) / den
      : 0;
  }

  // API-Kosten, ROI und Token folgen ebenfalls dem Toggle.
  const apiCost = _provider === 'all'
    ? (data.apiCostUSD?.total ?? 0)
    : (data.apiCostUSD?.[_provider] ?? 0);
  const roi = _provider === 'all'
    ? (data.roiFactor?.combined ?? 0)
    : (data.roiFactor?.[_provider] ?? 0);
  const tokensFor = (t) => (t?.input ?? 0) + (t?.output ?? 0);
  const tokens = _provider === 'claude' ? tokensFor(claudeTok)
               : _provider === 'codex'  ? tokensFor(codexTok)
               : tokensFor(claudeTok) + tokensFor(codexTok);

  const sessions = _pick(data.sessionStats, {});
  const partial = data.partialPricing?.[_provider];
  const hasRoi = !partial && data.subscriptionCostUSD?.[_provider === 'all' ? 'total' : _provider] > 0;

  const tiles = [
    { lbl: 'Active days',      val: `${data.activeDays ?? 0}/${data.windowDays ?? 30}` },
    { lbl: 'Cache hit',        val: `${(cacheRate * 100).toFixed(1)}%` },
    { lbl: 'Avg session',      val: `${sessions.avgMinutes ?? 0} min` },
    { lbl: 'Sessions',         val: `${sessions.count ?? 0}` },
    { lbl: 'Ses/day',          val: `${sessions.sessionsPerActiveDay ?? 0}` },
    { lbl: 'Total hours',      val: `${sessions.totalHours ?? 0} h` },
    { lbl: partial ? 'Known cost' : 'API cost', val: partial && !apiCost ? '—' : `$${apiCost.toFixed(2)}`, color: 'var(--t100)' },
    { lbl: 'ROI', val: hasRoi ? `${roi.toFixed(1)}×` : '—', color: hasRoi ? QB.roiColor(roi) : 'var(--t400)' },
    { lbl: 'Tokens',           val: QB.fmtTokens(tokens) },
  ];

  grid.innerHTML = tiles.map(_statTileHtml).join('');

}

function _statTileHtml(t) {
  const tip = _statTooltip(t.lbl);
  const names = { 'Ses/day': 'Sessions / day', 'ROI': 'Sub ROI', 'Tokens': 'Input + output',
    '$/1k output': 'API / 1K output', '$/hr (API)': 'API / active hour', '$/hr (sub)': 'Plan / active hour',
    '$/session': 'API / session', 'Out tok/hr': 'Output / hour', 'Tok/session': 'Tokens / session' };
  const tipAttrs = tip
    ? ` tabindex="0" aria-label="${QB.esc(`${t.lbl}: ${tip}`)}" data-tip="${QB.esc(tip)}"`
    : '';
  return `
    <div class="an-stat-tile${tip ? ' an-stat-tip' : ''}"${tipAttrs}>
      <div class="an-stat-lbl">${QB.esc(names[t.lbl] || t.lbl)}</div>
      <div class="an-stat-val" style="${t.color ? `color:${t.color}` : ''}">${QB.esc(String(t.val))}</div>
    </div>
  `;
}

let _patternMode = 'cost';
let _clock = false;

function _bindPatterns() {
  const change = clock => {
    _clock = clock;
    document.getElementById('an-grid').classList.toggle('active', !clock);
    document.getElementById('an-clock').classList.toggle('active', clock);
    document.getElementById('an-hour-heatmap').hidden = !clock;
    document.getElementById('an-matrix').hidden = clock;
    if (clock) _buildHourHeatmap(_lastData);
  };
  document.getElementById('an-grid').classList.toggle('active', !_clock);
  document.getElementById('an-clock').classList.toggle('active', _clock);
  document.getElementById('an-hour-heatmap').hidden = !_clock;
  document.getElementById('an-matrix').hidden = _clock;
  document.getElementById('an-matrix').addEventListener('keydown', event => {
    const delta = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: 24, ArrowUp: -24 }[event.key];
    if (!delta) return;
    event.preventDefault();
    const cells = [...event.currentTarget.querySelectorAll('i')];
    const next = cells[cells.indexOf(event.target) + delta];
    if (!next) return;
    event.target.tabIndex = -1;
    next.tabIndex = 0;
    next.focus();
  });
  document.getElementById('an-grid').addEventListener('click', () => change(false));
  document.getElementById('an-clock').addEventListener('click', () => change(true));
  for (const btn of document.querySelectorAll('#an-pattern-mode button')) {
    btn.addEventListener('click', () => { _patternMode = btn.dataset.pattern; _buildDayPatterns(_lastData); });
  }
}

function _buildMatrix(data) {
  const hours = _pick(data.hoursByDay, []);
  const el = document.getElementById('an-matrix');
  if (!hours.length || !hours.some(row => row.some(Boolean))) {
    el.innerHTML = '<div class="empty">No activity for the selected period</div>';
    return;
  }
  const peak = Math.max(1, ...hours.flat());
  const scale = Array.from({ length: 24 }, (_, i) => i);
  const format = hour => String(hour).padStart(2, '0');
  el.innerHTML = '<span></span>' + scale.map(h => `<span>${h % 3 ? '' : format(h)}</span>`).join('')
    + [1,2,3,4,5,6,0].map(day => {
      const label = _weekdayLabel({ day });
      return `<span>${label.slice(0, 3)}</span>` + hours[day].map((n, hour) => {
        const tip = `${label} · ${format(hour)}:00 · ${n} activities`;
        return `<i tabindex="${day === 1 && hour === 0 ? 0 : -1}" role="img" aria-label="${tip}" data-tip="${tip}" style="--heat:${n ? Math.round(14 + n / peak * 86) : 0}%"></i>`;
      }).join('');
    }).join('');
}

function _buildDayPatterns(data) {
  const calls = _patternMode === 'calls';
  const unit = calls ? 'Activity' : data.partialPricing?.[_provider] ? 'Known cost' : 'Cost';
  document.getElementById('an-weekday-title').textContent = unit + ' by weekday';
  document.getElementById('an-days-label').textContent = calls ? 'Calls · output' : 'API cost';
  for (const button of document.querySelectorAll('[data-pattern]')) button.classList.toggle('active', button.dataset.pattern === _patternMode);
  const dist = _pick(data.weekdayDistribution, []);
  const costs = (data.dailyBuckets || []).map(b => ({
    date: b.date, count: (_provider !== 'codex' ? b.claudeUSD || 0 : 0) + (_provider !== 'claude' ? b.codexUSD || 0 : 0),
  }));
  const amounts = Array(7).fill(0);
  for (const item of costs) amounts[new Date(item.date + 'T12:00:00').getDay()] += item.count;
  const series = [1,2,3,4,5,6,0].map(day => {
    const row = dist.find(d => d.day === day);
    const value = calls ? row?.pct || 0 : amounts[day];
    return { day, value, count: row?.count ?? 0 };
  });
  const max = Math.max(.001, ...series.map(d => d.value));
  document.getElementById('an-weekday-bars').innerHTML = series.map(({ day, value, count }) => {
    const label = _weekdayLabel({ day });
    const text = calls ? `${(value * 100).toFixed(0)}%` : `$${value.toFixed(2)}`;
    return `<div class="an-weekday" tabindex="0" data-tip="${label} · ${text} · ${count} calls">
      <span>${text}</span><i class="${value === max ? 'best' : ''}" style="height:${Math.max(1, value / max * 54)}px"></i>${label.slice(0, 3)}</div>`;
  }).join('');
  const days = calls ? _pick(data.topActiveDays, []) : costs.filter(d => d.count > 0).sort((a,b) => b.count - a.count).slice(0, 5);
  const peak = Math.max(...days.map(d => d.count), .01);
  document.getElementById('an-top-days').innerHTML = days.length ? days.map((d, index) => `
    <div class="an-top-day-row" tabindex="0" data-tip="${QB.esc(d.date)}">
      <span>0${index + 1}</span>${_bucketLabel(d.date, 'daily')}
      <div class="an-track"><i style="width:${d.count / peak * 100}%"></i></div>
      <b>${calls ? `${d.count} · ${QB.fmtTokens(d.outputTokens)} out` : `$${d.count.toFixed(2)}`}</b>
    </div>`).join('') : '<div class="empty">No data</div>';
}

const _PRESSURE_BUCKETS = [
  { key: 'crit', lbl: '≥90%', color: '#ff858d' },
  { key: 'high', lbl: '75-90', color: '#ffbd71' },
  { key: 'mid',  lbl: '50-75', color: '#a4ed70' },
  { key: 'low',  lbl: '25-50', color: '#55d4be' },
  { key: 'min',  lbl: '5-25',  color: '#8da6ff' },
];

function _pressureColumn(title, dist) {
  if (!dist || dist.total === 0) {
    return `
      <div class="an-pcol">
        <div class="an-pcol-head">${QB.esc(title)}</div>
        <div class="an-pcol-empty">Not enough window data yet</div>
      </div>`;
  }
  const maxCount = Math.max(..._PRESSURE_BUCKETS.map(b => dist.buckets[b.key]), 1);
  const rows = _PRESSURE_BUCKETS.map(b => {
    const c = dist.buckets[b.key];
    const w = Math.round((c / maxCount) * 100);
    return `
      <div class="an-threshold-row">
        <div class="an-threshold-lbl">${b.lbl}</div>
        <div class="an-threshold-track"><div class="an-threshold-fill" style="width:${w}%;background:${b.color}"></div></div>
        <div class="an-threshold-pct">${c}</div>
      </div>`;
  }).join('');
  const worst = dist.worst
    ? `${Math.round(dist.worst.pct)}% · ${new Date(dist.worst.windowStart).toLocaleString('en-US', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}`
    : '—';
  return `
    <div class="an-pcol">
      <div class="an-pcol-head">${QB.esc(title)} · <b>${dist.hotCount}/${dist.total}</b> hot (&gt;=90%)</div>
      <div class="an-threshold">${rows}</div>
      <div class="an-pcol-worst">Worst ${QB.esc(worst)}</div>
      ${dist.uncertainGaps ? `<div class="an-pcol-worst">Unconfirmed resets after gaps: ${dist.uncertainGaps}</div>` : ''}
    </div>`;
}

function _buildFiveHourPressure(data) {
  const el = document.getElementById('an-peak');
  if (!el) return;
  const dist  = _pick(data.fiveHourPressure, null);
  const title = _provider === 'claude' ? 'Claude' : _provider === 'codex' ? 'Codex' : 'All providers';
  el.innerHTML = `
    <div class="an-pressure">
      ${_pressureColumn(title, dist)}
    </div>`;
}


function _buildCostEfficiency(data) {
  const elTiles = document.getElementById('an-cost-eff');
  if (!elTiles) return;
  const partial = data.partialPricing?.[_provider];
  const eff = _pick(data.costEfficiency, {
    costPer1kOutputTokens: 0, costPerActiveHour: 0, subCostPerActiveHour: 0,
    costPerSession: 0, outputTokensPerActiveHour: 0, tokensPerSession: 0,
  });

  const tiles = [
    { lbl: '$/1k output',  val: partial ? '—' : `$${(eff.costPer1kOutputTokens ?? 0).toFixed(3)}` },
    { lbl: '$/hr (API)',   val: partial ? '—' : `$${(eff.costPerActiveHour ?? 0).toFixed(2)}` },
  ];
  if ((eff.subCostPerActiveHour ?? 0) > 0) {
    tiles.push({ lbl: '$/hr (sub)', val: `$${eff.subCostPerActiveHour.toFixed(2)}` });
  }
  tiles.push({ lbl: '$/session',   val: partial ? '—' : `$${(eff.costPerSession ?? 0).toFixed(2)}` });
  tiles.push({ lbl: 'Out tok/hr',  val: QB.fmtTokens(Math.round(eff.outputTokensPerActiveHour ?? 0)) });
  tiles.push({ lbl: 'Tok/session', val: QB.fmtTokens(Math.round(eff.tokensPerSession ?? 0)) });

  elTiles.innerHTML = `<div class="an-stats-grid">` +
    tiles.map(_statTileHtml).join('') + '</div>';

}

// ── 5h-Fenster-Historie: ein Chart, beide Anbieter, umschaltbare Metrik ──────
// Folgt dem Muster des Kosten/ROI-Linien-Charts: reagiert auf Datumswahl
// (_from/_to) und Auflösung (_agg), umschaltbar zwischen Auslastung %, genutzten
// und möglichen Fenstern.

QB.__analyticsTest = {
  activityHeatColor: _activityHeatColor,
  statTooltip: _statTooltip,
  visibleLineDatasets: _visibleLineDatasets,
  sessionTimeAgg: _sessionTimeAgg,
  sessionDurationBucketsFor: _sessionDurationBucketsFor,
  weekdayLabel: _weekdayLabel,
};

})();
