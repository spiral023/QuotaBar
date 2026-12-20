/* global QB, Chart */
'use strict';

window.QB = window.QB || {};

(function () {
  const calc = QB.modelsCalc;

  let _data = null;
  let _dataPromise = null;
  let _generation = 0;
  let _stale = false;
  let _stackChart = null;
  let _scatterChart = null;

  // UI-State. Zeitraum (from/to) + Auflösung steuern den ganzen Tab (wie History).
  // day/week/month rechnen lokal aus _data.days; nur 'hourly' holt per IPC nach.
  let _preset = '30d';
  let _from = null;
  let _to = null;
  let _resolution = 'daily';
  let _metric = 'output';
  let _provider = 'all';
  let _benchmarkIndex = 'intelligence';
  let _showEmpty = true; // Leere Zeiteinheiten im Verteilungs-Chart einblenden (wie History)
  let _sortKey = 'costUSD';
  let _sortDesc = true;
  // Cache für Stundendaten (reports:get live), Key = `${from}|${to}`.
  let _hourlyCache = { key: null, cells: null };

  const METRIC_LABELS = [
    ['output', 'Out'], ['input', 'In'], ['cacheRead', 'Cache read'],
    ['cacheCreation', 'Cache write'], ['total', 'Total'], ['cost', 'Cost'], ['rate', '$/MTok'],
  ];

  function minDataDate() {
    return (_data && _data.days.length > 0) ? _data.days[0].date : null;
  }

  // { from, to } for a preset; shared with History and Analytics.
  function presetDates(preset) {
    return QB.presetRange(preset, minDataDate());
  }

  const CLAUDE_PALETTE = ['#ff9771', '#d999ad', '#f0b27a', '#f07470', '#e4a247', '#f5d0a9'];
  const CODEX_PALETTE  = ['#8da6ff', '#58c8cf', '#91bcda', '#a88af5', '#6485ef', '#a0d4dd'];
  const OTHER_COLOR = '#475460';
  const SCATTER_OPTIMUM_PLUGIN = {
    id: 'scatterOptimumRegion',
    beforeDatasetsDraw(chart, _args, opts) {
      const region = opts && opts.region;
      const x = chart.scales && chart.scales.x;
      const y = chart.scales && chart.scales.y;
      if (!region || !x || !y || !chart.chartArea) return;
      const { ctx, chartArea } = chart;
      const left = chartArea.left;
      const top = chartArea.top;
      const right = chartArea.right;
      const bottom = chartArea.bottom;
      const xRight = clamp(x.getPixelForValue(region.xMax), left, right);
      const yBottom = clamp(y.getPixelForValue(region.yMin), top, bottom);
      if (xRight <= left + 4 || yBottom <= top + 4) return;

      ctx.save();
      ctx.fillStyle = 'rgba(82, 208, 23, 0.085)';
      ctx.strokeStyle = 'rgba(82, 208, 23, 0.35)';
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 4]);
      roundedRect(ctx, left + 1, top + 1, xRight - left - 2, yBottom - top - 2, 5);
      ctx.fill();
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.font = "700 9px 'IBM Plex Mono', monospace";
      ctx.fillStyle = 'rgba(155, 255, 113, 0.92)';
      ctx.textBaseline = 'top';
      ctx.fillText('OPTIMUM', left + 8, top + 8);
      ctx.restore();
    },
  };

  QB.renderModels = async function renderModels() {
    const container = document.getElementById('models-content');
    if (!container) return;
    if (_data && !_stale) { renderUI(); return; }
    const generation = _generation;
    const status = document.getElementById('mod-load-status');
    const showStatus = (message) => {
      if (status) {
        status.textContent = message;
        status.hidden = false;
      } else {
        container.innerHTML = `<div class="empty"><span>${QB.esc(message)}</span></div>`;
      }
    };
    if (!_data) {
      container.innerHTML = '<div class="empty"><div class="loading-dots"><span></span><span></span><span></span></div></div>';
    }
    try {
      const result = await loadData();
      if (generation !== _generation) return;
      if (QB.isPortableDataPreparing(result)) {
        showStatus('Preparing data…');
        QB.schedulePortableDataRetry('models', () => QB.renderModels());
        return;
      }
      QB.clearPortableDataRetry('models');
      renderUI();
    } catch {
      if (generation !== _generation) return;
      console.error('models:get failed');
      QB.clearPortableDataRetry('models');
      if (status) {
        showStatus('Could not refresh models. Showing previous data.');
      } else {
        container.innerHTML = '<div class="empty"><span role="alert">Could not load models.</span> <button class="qb-btn" id="mod-retry">Try again</button></div>';
        document.getElementById('mod-retry').addEventListener('click', reloadData);
      }
    }
  };

  QB.prefetchModels = function prefetchModels() {
    void loadData().catch(() => console.error('models prefetch failed'));
  };

  function invalidateModels() {
    QB.clearPortableDataRetry('models');
    // Keep the last valid days available to filters while a replacement loads.
    _generation++;
    _stackSeq++;
    _stale = true;
    _dataPromise = null;
    _hourlyCache = { key: null, cells: null };
  }

  QB.clearModelsCache = function clearModelsCache() {
    // Replace interrupted work on screen without rebuilding idle controls on every poll.
    const interrupted = _dataPromise || !document.getElementById('mod-root')
      || document.getElementById('mod-load-status')?.hidden === false
      || (_resolution === 'hourly' && !_hourlyCache.cells);
    invalidateModels();
    if (interrupted && document.getElementById('tab-models')?.classList.contains('active')) void QB.renderModels();
  };

  function loadData() {
    if (_data && !_stale) return Promise.resolve(_data);
    if (!_dataPromise) {
      const generation = _generation;
      _dataPromise = QB.ipc.invoke('models:get')
        .then((d) => {
          if (generation !== _generation) return;
          if (!QB.isPortableDataPreparing(d)) {
            _data = d;
            _stale = false;
          }
          _dataPromise = null;
          return d;
        })
        .catch((err) => {
          if (generation !== _generation) return;
          _dataPromise = null;
          throw err;
        });
    }
    return _dataPromise;
  }

  // Stellt sicher, dass _from/_to gesetzt sind (aus aktivem Preset abgeleitet).
  function ensureRange() {
    if (!_from || !_to) {
      const { from, to } = presetDates(_preset || '30d');
      _from = from; _to = to;
    }
  }

  // Alle Tage im Zeitraum, OHNE Provider-Filter (für $/MTok-Linie nötig).
  function rangeDays() {
    ensureRange();
    return calc.filterRange(_data.days, _from, _to);
  }

  // Zeitraum + Provider-Filter — Basis für KPIs, Scatter, Tabelle, Stapelbalken.
  function visibleDays() {
    const inRange = rangeDays();
    return _provider === 'all' ? inRange : inRange.filter((d) => d.provider === _provider);
  }

  let _modelProvider = new Map();
  let _colorOrder = [];

  function colorFor(model, provider, order) {
    if (model === 'Other') return OTHER_COLOR;
    const palette = provider === 'claude' ? CLAUDE_PALETTE : CODEX_PALETTE;
    const siblings = order.filter((m) => _modelProvider.get(m) === provider);
    return palette[Math.max(siblings.indexOf(model), 0) % palette.length];
  }

  function selectedBenchmark() {
    const indexes = _data?.benchmarkIndexes || {};
    if (!indexes[_benchmarkIndex]) {
      _benchmarkIndex = indexes.intelligence ? 'intelligence' : (Object.keys(indexes)[0] || 'intelligence');
    }
    return indexes[_benchmarkIndex] || {
      label: 'Intelligence',
      asOf: _data?.benchmarksAsOf || '',
      methodology: '',
      methodologyUrl: '',
      reasoningNote: '',
      scores: _data?.benchmarks || {},
    };
  }

  function benchmarkAxisTitle(benchmark) {
    return `${benchmark?.label || 'Intelligence'} Index`;
  }

  function clamp(value, min, max) {
    if (!Number.isFinite(value)) return min;
    return Math.max(min, Math.min(max, value));
  }

  function roundedRect(ctx, x, y, width, height, radius) {
    const r = Math.min(radius, width / 2, height / 2);
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + width - r, y);
    ctx.quadraticCurveTo(x + width, y, x + width, y + r);
    ctx.lineTo(x + width, y + height - r);
    ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
    ctx.lineTo(x + r, y + height);
    ctx.quadraticCurveTo(x, y + height, x, y + height - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  const sections = QB.sections('Model views', [
    ['distribution', 'Distribution'], ['benchmarks', 'Benchmarks'], ['tokens', 'Token types'], ['details', 'Details'],
  ]);
  function filters() {
    return { preset: _preset, from: _from, to: _to, agg: _resolution, provider: _provider, showEmpty: _showEmpty };
  }

  function renderUI() {
    const container = document.getElementById('models-content');
    ensureRange();
    _modelProvider = new Map(_data.days.map((d) => [d.model, d.provider]));
    _colorOrder = calc.modelColorOrder(_data.days);
    const benchmark = selectedBenchmark();
    const hasBenchmarks = Object.keys(benchmark.scores).length > 0;

    container.innerHTML = `
      <div id="mod-root">
        <div id="mod-load-status" class="muted" role="status" hidden></div>
        ${QB.filterBar.html({ prefix: 'mod', title: 'Models', sections, reload: true, ...filters() })}
        <section class="qb-panel mod-chart-sec" data-pane="distribution">
          <div class="qb-row mod-chart-hd">
            <h2 id="mod-chart-title">Distribution</h2>
            <div class="qb-segment" id="mod-metric-pills">
              ${METRIC_LABELS.map(([k, l]) => `<button data-metric="${k}">${l}</button>`).join('')}
            </div>
          </div>
          <div class="mod-legend" id="mod-legend"></div>
          <div class="mod-hero-wrap"><canvas id="mod-stack-canvas"></canvas></div>
          <div class="mod-note" id="mod-stack-note" hidden></div>
          <div id="mod-ribbon-head" class="qb-row muted">Provider share
            <div class="hr-chart-legend"><span><i class="model-dot" style="background:var(--claude-col)"></i>Claude</span><span><i class="model-dot" style="background:var(--codex-col)"></i>Codex</span></div>
          </div>
          <div class="mod-ribbon" id="mod-ribbon"></div>
          <div class="qb-row mod-chart-footer">
            <span class="muted" id="mod-stack-source"></span>
            <button class="qb-link" id="mod-settings">Model settings<i class="qb-chevron"></i></button>
          </div>
          <details class="mod-kpi-details">
            <summary>Model statistics</summary><div class="mod-kpi-grid" id="mod-kpis"></div>
          </details>
        </section>

        <div class="qb-stack" data-pane="benchmarks" hidden>
          ${hasBenchmarks ? `
          <div class="qb-pair mod-bench">
            <section class="qb-panel an-section">
              <div class="qb-row mod-scatter-head">
                <h2 id="mod-scatter-title"></h2>
                <div class="qb-segment mod-benchmark-switch" role="group" aria-label="Benchmark index">
                  ${Object.entries(_data.benchmarkIndexes || { intelligence: benchmark }).map(([key, index]) =>
                    `<button class="${key === _benchmarkIndex ? 'active' : ''}" data-benchmark-index="${QB.esc(key)}" aria-pressed="${key === _benchmarkIndex}">${QB.esc(index.label)}</button>`).join('')}
                </div>
              </div>
              <div class="mod-scatter-wrap"><canvas id="mod-scatter-canvas"></canvas></div>
              <div class="mod-note" id="mod-scatter-empty" hidden></div>
            </section>
            <section class="qb-panel mod-score-panel">
              <div id="mod-score"></div>
              <button type="button" class="qb-link" id="mod-methodology" aria-expanded="false" aria-controls="mod-method-info">Benchmark methodology<i class="info-icon">i</i></button>
            </section>
          </div>
          <div id="mod-method-info" class="qb-notice" hidden>
            <div id="mod-scatter-note"></div>
            <div><span id="mod-methodology-text"></span> <button type="button" class="mod-methodology-link" id="mod-methodology-link" hidden>Methodology</button></div>
            <div id="mod-scatter-reasoning" hidden></div>
          </div>
          <div class="qb-panel mod-bench-rows"><div class="mod-table-scroll"><table id="mod-bench-list" aria-label="Ranked models"></table></div></div>`
          : '<div class="qb-notice">No benchmark scores available.</div>'}
        </div>

        <div class="qb-stack" data-pane="tokens" hidden>
          <div id="mod-tt-section"></div><div id="mod-cost-section"></div>
        </div>
        <div class="qb-stack" data-pane="details" hidden>
          <section class="qb-panel">
            <div class="qb-row mod-details-head"><h2>Model details</h2>
              <button class="qb-btn" id="mod-all-columns" aria-pressed="${_fullTable}">${_fullTable ? 'Summary columns' : 'All 14 columns'}</button>
            </div>
            <div class="mod-table-scroll" tabindex="0"><table class="mod-table" id="mod-table"></table></div>
          </section>
          <section class="qb-panel" id="mod-selected" hidden></section>
        </div>
      </div>`;
    sections.bind(container, id => {
      container.scrollTop = 0;
      if (id === 'distribution') _stackChart?.resize?.();
      if (id === 'benchmarks') _scatterChart?.resize?.();
    });
    QB.portalTip?.bindDataTips(container, '[data-tip]');
    document.getElementById('mod-settings').addEventListener('click', () => document.getElementById('btn-settings').click());
    document.getElementById('mod-methodology')?.addEventListener('click', event => {
      const info = document.getElementById('mod-method-info');
      info.hidden = !info.hidden;
      event.currentTarget.setAttribute('aria-expanded', String(!info.hidden));
    });
    document.getElementById('mod-all-columns').addEventListener('click', event => {
      _fullTable = !_fullTable;
      event.currentTarget.setAttribute('aria-pressed', String(_fullTable));
      event.currentTarget.textContent = _fullTable ? 'Summary columns' : 'All 14 columns';
      renderTable();
    });


    bindPills();
    syncPills();
    syncBenchmarkContent();
    renderKpis();
    renderProviderCosts();
    renderStack();
    renderTokenTypes();
    if (hasBenchmarks) renderScatter(true);
    renderTable();
  }

  function bindPills() {
    QB.filterBar.bind({
      prefix: 'mod', initial: filters(), minDate: minDataDate,
      onChange(next, previous) {
        _preset = next.preset;
        _from = next.from;
        _to = next.to;
        _provider = next.provider;
        _resolution = next.agg;
        _showEmpty = next.showEmpty;
        if (_provider !== previous.provider || _from !== previous.from || _to !== previous.to) refreshLocal();
        else refreshChart();
      },
    });
    document.querySelectorAll('#mod-metric-pills button').forEach((p) =>
      p.addEventListener('click', () => { _metric = p.dataset.metric; syncPills(); refreshChart(); }));
    document.getElementById('mod-load-btn')?.addEventListener('click', reloadData);
    document.querySelectorAll('[data-benchmark-index]').forEach((button) =>
      button.addEventListener('click', () => {
        _benchmarkIndex = button.dataset.benchmarkIndex || 'intelligence';
        renderBenchmarkView(button);
      }));
    document.getElementById('mod-methodology-link')?.addEventListener('click', (event) => {
      event.preventDefault();
      const url = event.currentTarget.dataset.methodologyUrl;
      if (url) void QB.ipc.invoke('shell:open-url', url);
    });
  }

  async function reloadData() {
    const btn = document.getElementById('mod-load-btn');
    if (btn) { btn.disabled = true; btn.classList.add('loading'); }
    invalidateModels();
    try {
      await QB.renderModels();
    } finally {
      if (btn) { btn.disabled = false; btn.classList.remove('loading'); }
    }
  }

  function syncPills() {
    document.querySelectorAll('#mod-metric-pills button').forEach((p) => p.classList.toggle('active', p.dataset.metric === _metric));
    document.querySelectorAll('#mod-agg-pills .hr-seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.agg === _resolution));
    document.querySelectorAll('#mod-prov-pills .hr-seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.prov === _provider));
  }

  function syncBenchmarkContent() {
    const benchmark = selectedBenchmark();
    const title = document.getElementById('mod-scatter-title');
    if (title) title.textContent = 'Score vs. cost';
    document.querySelectorAll('[data-benchmark-index]').forEach((button) => {
      const active = button.dataset.benchmarkIndex === _benchmarkIndex;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', String(active));
    });

    const note = document.getElementById('mod-scatter-note');
    if (note) {
      note.textContent = 'x = $/MTok effective (incl. cache) · green = better, red = worse · white line = expected score for price'
        + (benchmark.asOf ? ` · as of ${benchmark.asOf}` : '');
    }

    const methodology = document.getElementById('mod-methodology-text');
    if (methodology) methodology.textContent = benchmark.methodology || '';
    const methodologyLink = document.getElementById('mod-methodology-link');
    if (methodologyLink) {
      methodologyLink.hidden = !benchmark.methodologyUrl;
      methodologyLink.dataset.methodologyUrl = benchmark.methodologyUrl || '';
    }

    const reasoning = document.getElementById('mod-scatter-reasoning');
    if (reasoning) {
      reasoning.hidden = !benchmark.reasoningNote;
      reasoning.textContent = benchmark.reasoningNote || '';
    }
  }

  function renderBenchmarkView(focusButton) {
    syncBenchmarkContent();
    renderKpis();
    renderScatter(false);
    renderTable();
    focusButton?.focus();
  }

  // Voller Refresh (Zeitraum-/Provider-Wechsel betreffen den ganzen Tab).
  function refreshLocal() {
    syncPills();
    renderKpis();
    renderProviderCosts();
    renderStack();
    renderTokenTypes();
    renderScatter(false);
    renderTable();
  }

  // Nur der Chart (Auflösung/Metrik sind reine Chart-Optionen).
  function refreshChart() { renderStack(); }

  function renderKpis() {
    const el = document.getElementById('mod-kpis');
    const days = visibleDays();
    const prevAll = calc.previousRange(_data.days, _from, _to);
    const prev = _provider === 'all' ? prevAll : prevAll.filter((d) => d.provider === _provider);
    const k = calc.computeKpis(days, prev, selectedBenchmark().scores, _data.minModelTokenSharePct || 0);
    const partial = days.some(d => d.partialPricing);

    const trend = (deltaPct, invert) => {
      if (deltaPct == null) return '';
      const good = invert ? deltaPct < 0 : deltaPct > 0;
      const cls = deltaPct === 0 ? 'flat' : good ? 'good' : 'bad';
      const arrow = deltaPct === 0 ? '→' : deltaPct > 0 ? '▲' : '▼';
      return `<span class="mod-kpi-trend ${cls}">${arrow}${Math.abs(deltaPct).toFixed(0)}%</span>`;
    };

    el.innerHTML = `
      <div class="an-stat-tile mod-kpi-lead">
        <div class="an-stat-lbl">Avg $/MTok effective</div>
        <span class="kv-fill"></span>
        <div class="an-stat-val">${k.effPerMTok != null ? '$' + k.effPerMTok.toFixed(2) : '—'}${trend(k.effPerMTokDeltaPct, true)}</div>
        <div class="mod-kpi-sub">${partial ? 'Partial pricing · Rate unavailable' : 'Total cost ÷ total tokens, incl. cache'}</div>
      </div>
      <div class="an-stat-tile">
        <div class="an-stat-lbl">Active models</div>
        <span class="kv-fill"></span>
        <div class="an-stat-val">${k.activeModels}${k.activeModelsDelta != null
          ? `<span class="mod-kpi-trend flat">${k.activeModelsDelta >= 0 ? '+' : ''}${k.activeModelsDelta}</span>` : ''}</div>
      </div>
      <div class="an-stat-tile">
        <div class="an-stat-lbl">${partial ? 'Top by known cost' : 'Top by cost'}</div>
        <span class="kv-fill"></span>
        <div class="an-stat-val" tabindex="0" data-tip="${k.topCost ? QB.esc(k.topCost.model) : ''}">${k.topCost ? QB.esc(shortName(k.topCost.model)) : '—'}</div>
        <div class="mod-kpi-sub">${k.topCost ? '$' + k.topCost.costUSD.toFixed(0) + ' · ' + k.topCost.sharePct.toFixed(0) + '%' : ''}</div>
      </div>
      <div class="an-stat-tile">
        <div class="an-stat-lbl">Top by output</div>
        <span class="kv-fill"></span>
        <div class="an-stat-val" tabindex="0" data-tip="${k.topOutput ? QB.esc(k.topOutput.model) : ''}">${k.topOutput ? QB.esc(shortName(k.topOutput.model)) : '—'}</div>
        <div class="mod-kpi-sub">${k.topOutput ? QB.fmtTokens(k.topOutput.outputTokens) : ''}</div>
      </div>
      <div class="an-stat-tile">
        <div class="an-stat-lbl">Best value</div>
        <span class="kv-fill"></span>
        <div class="an-stat-val" tabindex="0" data-tip="${k.bestValue ? QB.esc(k.bestValue.model) : ''}">${k.bestValue ? QB.esc(shortName(k.bestValue.model)) : '—'}</div>
        <div class="mod-kpi-sub">${k.bestValue ? 'Highest score/$' : 'no score available'}</div>
      </div>
      <div class="an-stat-tile">
        <div class="an-stat-lbl">Top-3 share</div>
        <span class="kv-fill"></span>
        <div class="an-stat-val">${partial ? '—' : k.top3SharePct.toFixed(0) + '%'}</div>
        <div class="mod-kpi-sub">${partial ? 'Partial pricing' : 'Cost concentration'}</div>
      </div>`;
  }

  function shortName(model) {
    return QB.shortModelName(model, 'display');
  }

  // reports:get-Zeilen (Stunde, live) → ModelDay-ähnliche Zellen für die calc-Funktionen.
  function reportRowsToCells(rows) {
    const cells = [];
    for (const r of rows) {
      for (const m of (r.modelBreakdowns || [])) {
        cells.push({
          date: r.bucket, provider: r.provider, model: m.model,
          inputTokens: m.inputTokens, outputTokens: m.outputTokens,
          cacheCreationTokens: m.cacheCreationTokens, cacheReadTokens: m.cacheReadTokens,
          totalTokens: m.totalTokens, costUSD: m.costUSD,
          partialPricing: m.partialPricing,
          inputCostUSD: m.inputCostUSD || 0, outputCostUSD: m.outputCostUSD || 0,
          cacheCreationCostUSD: m.cacheCreationCostUSD || 0, cacheReadCostUSD: m.cacheReadCostUSD || 0,
        });
      }
    }
    return cells;
  }

  // Stundenraster gibt es nur über die Live-Quelle (Backfill ist tagesweise).
  // max. 168 h wie im History-Tab. Cache pro Zeitraum.
  async function getHourlyCells(seq) {
    const key = `${_from}|${_to}`;
    if (_hourlyCache.key === key && _hourlyCache.cells) return _hourlyCache.cells;
    const report = await QB.ipc.invoke('reports:get', {
      source: 'live', type: 'hourly',
      since: _from || undefined, until: _to || undefined,
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      order: 'asc', breakdown: true, limit: 168,
    });
    if (seq !== _stackSeq) return;
    const cells = reportRowsToCells(report.rows || []);
    _hourlyCache = { key, cells };
    return cells;
  }

  let _stackSeq = 0;

  async function renderStack() {
    const seq = ++_stackSeq;
    const note = document.getElementById('mod-stack-note');
    const srcNote = document.getElementById('mod-stack-source');
    const granularity = _resolution;
    document.getElementById('mod-chart-title').textContent =
      ({ hourly: 'Hourly', daily: 'Daily', weekly: 'Weekly', monthly: 'Monthly' })[granularity] + ' distribution';
    document.getElementById('mod-ribbon-head').hidden = _metric === 'rate';

    let cells;
    if (_resolution === 'hourly') {
      try {
        cells = await getHourlyCells(seq);
      } catch {
        if (seq !== _stackSeq) return;
        console.error('models hourly fetch failed');
        if (note) { note.hidden = false; note.textContent = 'Failed to load hourly data.'; }
        return;
      }
      if (seq !== _stackSeq) return; // durch neuere Auswahl überholt
      // Stundenmodelle (evtl. nicht normalisiert) für Farbzuordnung ergänzen.
      for (const c of cells) if (!_modelProvider.has(c.model)) _modelProvider.set(c.model, c.provider);
    } else {
      cells = rangeDays();
    }

    if (srcNote) {
      srcNote.textContent = _resolution === 'hourly'
        ? `Hourly · live source · max. 168 h · ${_from} – ${_to}`
        : `Benchmark share threshold · ${_data.minModelTokenSharePct || 0}%`;
    }

    if (_metric === 'rate') {
      renderRateLines(cells, granularity, note);
    } else {
      renderStackBars(cells, granularity, note);
    }
  }

  function renderStackBars(cellsAll, granularity, note) {
    const cells = _provider === 'all' ? cellsAll : cellsAll.filter((d) => d.provider === _provider);
    const order = _resolution === 'hourly' ? calc.modelColorOrder(cells) : _colorOrder;
    const stack = calc.buildStack(cells, _metric, granularity, 0.01, _showEmpty);

    const empty = stack.series.length === 0 || stack.series.every((s) => s.values.every((v) => v === 0));
    note.hidden = !empty;
    if (empty) {
      note.textContent = _metric === 'cacheCreation' && _provider === 'codex'
        ? 'Cache creation tokens are only available for Claude.'
        : 'No data for the selected period.';
    }

    const datasets = stack.series.map((s) => ({
      label: s.model,
      data: s.values,
      borderRadius: 3, maxBarThickness: 48,
      backgroundColor: colorFor(s.model, s.provider, order),
      hoverBackgroundColor: colorFor(s.model, s.provider, order) + 'E6',
    }));

    if (_stackChart) { _stackChart.destroy(); _stackChart = null; }
    const ctx = document.getElementById('mod-stack-canvas').getContext('2d');
    _stackChart = QB.charts.createStackedBar(ctx, stack.buckets, datasets,
      { yFormat: _metric === 'cost' ? 'cost' : 'tokens' });

    renderRibbon(cells, granularity);
    renderLegend(stack.series, order);
  }

  // $/MTok-Linie: effektiver Token-Preis je Bucket, getrennt nach Provider + Gesamt.
  function renderRateLines(cellsAll, granularity, note) {
    const rate = calc.buildRateSeries(cellsAll, granularity, _showEmpty);

    const lineDefs = [];
    if (_provider === 'all' || _provider === 'claude') lineDefs.push({ label: 'Claude', values: rate.claude, color: QB.providerColor('claude') });
    if (_provider === 'all' || _provider === 'codex')  lineDefs.push({ label: 'Codex',  values: rate.codex,  color: QB.providerColor('codex') });
    if (_provider === 'all')                            lineDefs.push({ label: 'Total', values: rate.total,  color: '#8298aa' });

    const empty = lineDefs.every((l) => l.values.every((v) => v == null));
    note.hidden = !empty;
    if (empty) note.textContent = 'No data for the selected period.';

    const datasets = lineDefs.map((l) => ({
      label: l.label, data: l.values,
      borderColor: l.color, backgroundColor: l.color,
      pointRadius: 0, pointHoverRadius: 3, borderWidth: 2, tension: 0.25, spanGaps: false,
    }));

    if (_stackChart) { _stackChart.destroy(); _stackChart = null; }
    const ctx = document.getElementById('mod-stack-canvas').getContext('2d');
    _stackChart = QB.charts.createLine(ctx, rate.buckets, datasets, { yFormat: 'rate' });

    // Ribbon ergibt für die Rate keinen Sinn → leeren; Provider-Legende zeigen.
    const ribbonEl = document.getElementById('mod-ribbon');
    if (ribbonEl) ribbonEl.innerHTML = '';
    renderProviderLegend(lineDefs);
  }

  function legendButtons(items) {
    const el = document.getElementById('mod-legend');
    el.innerHTML = items.map((item, index) => `
      <button class="mod-legend-item" data-index="${index}" aria-pressed="true" data-tip="${QB.esc(item.label)}">
        <span class="mod-legend-swatch" style="background:${item.color}"></span>${QB.esc(shortName(item.label))}
      </button>`).join('');
    for (const button of el.querySelectorAll('button')) {
      button.addEventListener('click', () => {
        const index = Number(button.dataset.index);
        const visible = !_stackChart.isDatasetVisible(index);
        _stackChart.setDatasetVisibility(index, visible);
        _stackChart.update();
        button.setAttribute('aria-pressed', String(visible));
      });
    }
  }

  function renderLegend(series, order) {
    legendButtons(series.map(s => ({ label: s.model, color: colorFor(s.model, s.provider, order) })));
  }

  function renderProviderLegend(lines) { legendButtons(lines); }

  function renderRibbon(days, granularity) {
    const el = document.getElementById('mod-ribbon');
    const ribbon = calc.providerRibbon(days, _metric, granularity);
    el.innerHTML = ribbon.map((r) => `
      <div class="mod-ribbon-cell" data-tip="${QB.esc(r.bucket)}: Claude ${(r.claudeShare * 100).toFixed(0)}%">
        <div class="mod-ribbon-claude" style="width:${(r.claudeShare * 100).toFixed(1)}%"></div>
        <div class="mod-ribbon-codex" style="width:${((1 - r.claudeShare) * 100).toFixed(1)}%"></div>
      </div>`).join('');
  }

  let _focusBenchmark;
  let _focusModel;
  let _fullTable = false;

  function modelLabel(row) {
    const logo = row.provider === 'claude' ? 'claude' : row.provider === 'codex' ? 'codex' : '';
    return `${logo ? `<img src="../../logos/${logo}.png" width="17" height="17" alt="${logo}">` : ''}${QB.esc(shortName(row.model))}`;
  }

  function renderBenchmarkList(rows, pts, benchmark) {
    const list = document.getElementById('mod-bench-list');
    const card = document.getElementById('mod-score');
    const matches = rows.filter(row => pts.some(p => p.model === row.model && p.provider === row.provider))
      .sort((a,b) => b.score - a.score || a.effPerMTok - b.effPerMTok);
    if (!matches.length) {
      list.innerHTML = '';
      card.innerHTML = '<h2>Score unavailable</h2><p class="muted">Check the dates, pricing and minimum token share.</p>';
      return;
    }
    const row = matches.find(m => m.model === _focusBenchmark) || matches[0];
    _focusBenchmark = row.model;
    card.innerHTML = `<h2 class="mod-model" tabindex="0" data-tip="${QB.esc(row.model)}">${modelLabel(row)}</h2>
      <div class="mod-index"><b>${row.score}</b> ${QB.esc(benchmarkAxisTitle(benchmark))}</div>
      <div class="an-track"><i style="width:${clamp(row.score,0,100)}%;background:${QB.providerColor(row.provider)}"></i></div>
      <div class="qb-row">Effective cost / 1M<b>$${row.effPerMTok.toFixed(2)}</b></div>
      <div class="qb-row">Tokens<b>${QB.fmtTokens(row.totalTokens)}</b></div>
      <div class="qb-row">API cost<b>$${row.costUSD.toFixed(2)}</b></div>`;
    list.innerHTML = `<thead><tr><th>Model</th><th aria-sort="descending">Index ↓</th><th>Tokens</th><th>Cost / 1M</th><th>API cost</th><th>Share</th></tr></thead>
      <tbody>${matches.map((m,i) => `<tr class="${m === row ? 'selected' : ''}">
        <td><button class="mod-model" data-select="${i}" aria-pressed="${m === row}" data-tip="${QB.esc(m.model)}">${modelLabel(m)}</button></td>
        <td>${m.score}</td><td>${QB.fmtTokens(m.totalTokens)}</td><td>$${m.effPerMTok.toFixed(2)}</td>
        <td>$${m.costUSD.toFixed(2)}</td><td>${m.sharePct.toFixed(1)}%</td></tr>`).join('')}</tbody>`;
    for (const button of list.querySelectorAll('button')) {
      button.addEventListener('click', () => {
        _focusBenchmark = matches[button.dataset.select].model;
        renderBenchmarkList(rows, pts, benchmark);
        list.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
      });
    }
  }

  function choosePoint(_event, active, chart) {
    const hit = active.find(a => a.datasetIndex === 0);
    if (!hit) return;
    const points = chart.data.datasets[0].pointsMeta;
    _focusBenchmark = points[hit.index].model;
    const benchmark = selectedBenchmark();
    renderBenchmarkList(calc.tableRows(visibleDays(), benchmark.scores), points, benchmark);
  }

  function renderSelectedModel(row, fmt) {
    const panel = document.getElementById('mod-selected');
    panel.hidden = !row;
    if (!row) return;
    _focusModel = row.model;
    panel.innerHTML = `<div class="qb-row"><h2>Selected model · ${QB.esc(shortName(row.model))}</h2><span class="qb-tag">${QB.esc(PROVIDER_LABELS[row.provider] || row.provider)}</span></div>
      <div class="mod-selected-grid">${COLUMNS.slice(7).map(([key, label]) => `<div><span class="muted">${label}</span><b>${fmt[key](row)}</b></div>`).join('')}</div>`;
  }

  function renderScatter(initial) {
    const canvas = document.getElementById('mod-scatter-canvas');
    if (!canvas) return; // Benchmark-Sektion nicht gerendert (keine Benchmarks)

    const benchmark = selectedBenchmark();
    const rows = calc.tableRows(visibleDays(), benchmark.scores);
    const pts = calc.scatterPoints(rows, _data.minModelTokenSharePct || 0);
    renderBenchmarkList(rows, pts, benchmark);

    // Hinweis statt leerem Graph, wenn im gewählten Fenster/Provider-Filter
    // kein Modell mit Benchmark-Score Kosten verursacht hat.
    const emptyNote = document.getElementById('mod-scatter-empty');
    if (emptyNote) {
      const isEmpty = pts.length === 0;
      emptyNote.hidden = !isEmpty;
      emptyNote.textContent = isEmpty
        ? 'No models with benchmark score in the selected period/filter.'
        : '';
      canvas.style.visibility = isEmpty ? 'hidden' : '';
    }

    // Trendkurve „erwartete Intelligenz für diesen Preis" (y = a + b·ln x) über die
    // sichtbaren Punkte; null bei < 4 Punkten o. entarteten x → keine Linie.
    const trendFit = calc.scatterTrendCurve(pts);
    const datasets = [{
      data: pts.map((p) => ({ x: p.x, y: p.y, r: p.r })),
      pointsMeta: pts,
      trendFit, // vom Tooltip fürs Residuum gelesen (überlebt den Update-Pfad)
      ...calc.scatterBubbleColors(pts, QB.providerColor),
      borderWidth: 1,
      hoverRadius: 2,
      order: 0, // über der Trendlinie
    }];
    if (trendFit) {
      datasets.push({
        type: 'line',
        data: trendFit.samples,
        parsing: false,
        pointRadius: 0,
        pointHitRadius: 0,
        fill: false,
        borderColor: 'rgba(255,255,255,0.7)',
        borderWidth: 2,
        tension: 0,
        order: 10, // hinter den Blasen gezeichnet
      });
    }
    const data = { datasets };
    const axisColors = calc.scatterAxisColorScale(pts);
    const optimumRegion = calc.scatterOptimumRegion(pts);
    // Beim (Neu-)Aufbau der UI ist das Canvas-Element frisch — ein zuvor an das
    // alte (jetzt detachte) Canvas gebundenes Chart würde sonst ins Leere
    // zeichnen. Daher bei initial=true zerstören und neu erstellen.
    if (_scatterChart && !initial) {
      _scatterChart.data = data;
      applyScatterAxisColors(_scatterChart, axisColors);
      _scatterChart.options.scales.y.title.text = benchmarkAxisTitle(benchmark);
      _scatterChart.options.plugins.scatterOptimumRegion.region = optimumRegion;
      _scatterChart.update();
      return;
    }
    if (_scatterChart) _scatterChart.destroy();
    const ctx = canvas.getContext('2d');
    _scatterChart = new Chart(ctx, {
      type: 'bubble',
      data,
      plugins: [SCATTER_OPTIMUM_PLUGIN],
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ? 0 : 240 },
        onClick: choosePoint,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: '#0f1319', borderColor: 'rgba(255,255,255,0.1)', borderWidth: 1,
            titleColor: '#b4c8d8', bodyColor: '#8298aa', padding: 8,
            filter: (item) => Array.isArray(item.dataset.pointsMeta), // Trendlinie nicht hoverbar
            callbacks: {
              label: (item) => {
                const p = item.dataset.pointsMeta[item.dataIndex];
                const base = ' ' + p.model + ': Score ' + p.y + ' · $' + p.x.toFixed(2) + '/MTok · ' + p.sharePct.toFixed(1) + '% of cost';
                const resid = calc.trendResidual(p, item.dataset.trendFit);
                if (resid == null) return base;
                const sign = resid >= 0 ? '+' : '−';
                const arrow = resid >= 0 ? '▲' : '▼';
                return [base, ' ' + sign + Math.abs(resid).toFixed(1) + ' ' + (resid >= 0 ? 'above' : 'below') + ' trend ' + arrow];
              },
            },
          },
          scatterOptimumRegion: { region: optimumRegion },
        },
        scales: {
          x: {
            title: { display: true, text: '$ / MTok (effective)', color: '#a4aebe', font: { size: 11 } },
            grid: { color: 'rgba(255,255,255,0.04)' }, border: { display: false },
            ticks: { color: (ctx) => axisColors.costColor(tickValue(ctx)), font: { family: 'DM Sans', size: 11 },
                     callback: (v) => '$' + Number(v).toFixed(1) },
          },
          y: {
            title: { display: true, text: benchmarkAxisTitle(benchmark), color: '#a4aebe', font: { size: 11 } },
            grid: { color: 'rgba(255,255,255,0.04)' }, border: { display: false },
            ticks: { color: (ctx) => axisColors.scoreColor(tickValue(ctx)), font: { family: 'DM Sans', size: 11 } },
          },
        },
      },
    });
  }

  function applyScatterAxisColors(chart, axisColors) {
    chart.options.scales.x.ticks.color = (ctx) => axisColors.costColor(tickValue(ctx));
    chart.options.scales.y.ticks.color = (ctx) => axisColors.scoreColor(tickValue(ctx));
  }

  function tickValue(ctx) {
    return ctx && ctx.tick ? ctx.tick.value : 0;
  }

  const COLUMNS = [
    ['model', 'Model', 'txt'], ['inputTokens', 'Input', 'num'], ['outputTokens', 'Output', 'num'],
    ['cacheReadTokens', 'Cache R', 'num'], ['cacheCreationTokens', 'Cache C', 'num'],
    ['totalTokens', 'Total', 'num'], ['costUSD', 'Cost', 'num'], ['effPerMTok', '$/MTok', 'num'],
    ['score', 'Score', 'num'], ['scorePerDollar', 'Score/$', 'num'], ['sharePct', 'Share', 'num'],
    ['cacheHitRate', 'Cache hit', 'num'], ['firstUsed', 'First', 'num'], ['lastUsed', 'Last', 'num'],
  ];

  function renderTable() {
    const table = document.getElementById('mod-table');
    const cols = _fullTable ? COLUMNS : COLUMNS.slice(0, 7);

    const rows = calc.tableRows(visibleDays(), selectedBenchmark().scores);
    rows.sort((a, b) => {
      const av = a[_sortKey], bv = b[_sortKey];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      const cmp = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
      return _sortDesc ? -cmp : cmp;
    });

    const fmt = {
      model: r => `<button type="button" class="mod-model" data-tip="${QB.esc(r.model)}">${modelLabel(r)}</button>`,
      inputTokens: (r) => QB.fmtTokens(r.inputTokens),
      outputTokens: (r) => QB.fmtTokens(r.outputTokens),
      cacheReadTokens: (r) => QB.fmtTokens(r.cacheReadTokens),
      cacheCreationTokens: (r) => r.provider === 'codex' && !r.cacheCreationTokens ? '—' : QB.fmtTokens(r.cacheCreationTokens),
      totalTokens: (r) => QB.fmtTokens(r.totalTokens),
      costUSD: (r) => r.partialPricing && !r.costUSD ? '—' : '$' + r.costUSD.toFixed(2) + (r.partialPricing ? '*' : ''),
      effPerMTok: (r) => r.effPerMTok != null ? '$' + r.effPerMTok.toFixed(2) : '—',
      score: (r) => r.score != null ? r.score : '—',
      scorePerDollar: (r) => r.scorePerDollar != null ? r.scorePerDollar.toFixed(1) : '—',
      sharePct: (r) => r.sharePct.toFixed(1) + '%',
      cacheHitRate: (r) => r.cacheHitRate != null ? (r.cacheHitRate * 100).toFixed(0) + '%' : '—',
      firstUsed: (r) => QB.esc(r.firstUsed),
      lastUsed: (r) => QB.esc(r.lastUsed),
    };

    const totals = rows.reduce((acc, r) => ({
      inputTokens: acc.inputTokens + r.inputTokens,
      outputTokens: acc.outputTokens + r.outputTokens,
      cacheReadTokens: acc.cacheReadTokens + r.cacheReadTokens,
      cacheCreationTokens: acc.cacheCreationTokens + r.cacheCreationTokens,
      totalTokens: acc.totalTokens + r.totalTokens,
      costUSD: acc.costUSD + r.costUSD,
    }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, costUSD: 0 });

    const partial = rows.some(r => r.partialPricing);
    const totalCost = fmt.costUSD({ ...totals, partialPricing: partial });
    const totalRate = !partial && totals.totalTokens > 0 ? '$' + ((totals.costUSD / totals.totalTokens) * 1e6).toFixed(2) : '—';
    const totalRow = `<td class="txt">Total · ${rows.length} models</td>
      <td>${QB.fmtTokens(totals.inputTokens)}</td><td>${QB.fmtTokens(totals.outputTokens)}</td>
      <td>${QB.fmtTokens(totals.cacheReadTokens)}</td><td>${QB.fmtTokens(totals.cacheCreationTokens)}</td>
      <td>${QB.fmtTokens(totals.totalTokens)}</td><td>${totalCost}</td>
      ${_fullTable ? `<td>${totalRate}</td><td colspan="6"></td>` : ''}`;
    const selected = rows.find(row => row.model === _focusModel) || rows[0];
    renderSelectedModel(selected, fmt);

    table.innerHTML = `
      ${partial ? '<caption>* Partial pricing. Shares use known costs only.</caption>' : ''}
      <thead><tr>${cols.map(([key, label, cls]) => `
        <th aria-sort="${_sortKey === key ? (_sortDesc ? 'descending' : 'ascending') : 'none'}" class="${cls === 'txt' ? 'txt' : ''} ${_sortKey === key ? (_sortDesc ? 'sorted-desc' : 'sorted-asc') : ''}" data-key="${key}">
          <button>${label}${_sortKey === key ? (_sortDesc ? ' ↓' : ' ↑') : ''}</button>
        </th>`).join('')}</tr></thead>
      <tbody>
        ${rows.map((r) => `<tr class="${r === selected ? 'selected' : ''}">${cols.map(([key, , cls]) =>
          `<td class="${cls === 'txt' ? 'txt' : ''}">${fmt[key](r)}</td>`).join('')}</tr>`).join('')}
        <tr class="mod-total">${totalRow}</tr>
      </tbody>`;

    table.querySelectorAll('.mod-model').forEach((button, index) => {
      button.addEventListener('click', () => {
        table.querySelectorAll('tr.selected').forEach(tr => tr.classList.remove('selected'));
        button.closest('tr').classList.add('selected');
        renderSelectedModel(rows[index], fmt);
      });
    });
    table.querySelectorAll('th').forEach((th) => th.addEventListener('click', () => {
      const key = th.dataset.key;
      if (_sortKey === key) { _sortDesc = !_sortDesc; } else { _sortKey = key; _sortDesc = true; }
      renderTable();
      table.querySelector(`[data-key="${key}"] button`)?.focus({ preventScroll: true });
    }));
  }

  const PROVIDER_LABELS = { all: 'All providers', claude: 'Claude', codex: 'Codex', other: 'Other' };
  // Token-Typ → Akzentfarbe (identisch zur TOKEN-TYPEN-Sektion, visuell verzahnt).
  const COST_TYPE_COLORS = { input: '#8da6ff', output: '#ff9771', cacheRead: '#55d4be', cacheCreation: '#b79afa' };

  // „Echte Nutzung": je Provider eine Tabelle mit Menge + Kosten je Token-Typ,
  // Gesamtzeile zeigt Total-Tokens, Total-$ und effektiven $/MTok. Backend-exakt:
  // Σ Typ-Kosten == Gesamtkosten.
  function renderProviderCosts() {
    const el = document.getElementById('mod-cost-section');
    if (!el) return;
    const days = visibleDays();
    const providers = calc.providerCostBreakdown(days);
    if (providers.length > 1) providers.unshift(...calc.providerCostBreakdown(days.map(day => ({ ...day, provider: 'all' }))));
    const withData = providers.filter((p) => p.totalTokens > 0);
    if (withData.length === 0) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.className = 'qb-panel';

    const fmtUSD = (v, partial) => partial && !v ? '—' : '$' + v.toFixed(2);
    const fmtRate = (v) => v != null ? '$' + v.toFixed(2) : '—';

    const blocks = withData.map((p) => {
      const name = QB.esc(PROVIDER_LABELS[p.provider] || p.provider);
      const bodyRows = p.rows.map((r) => `
        <tr>
          <td class="mod-cost-type"><span class="mod-cost-tdot" style="background:${COST_TYPE_COLORS[r.key] || OTHER_COLOR}"></span>${QB.esc(r.label)}</td>
          <td class="mod-cost-share">${r.tokenPct.toFixed(1)}%</td>
          <td>${QB.fmtTokens(r.tokens)}</td>
          <td>${fmtUSD(r.costUSD, p.partialPricing)}</td>
          <td class="mod-cost-perm">${fmtRate(r.perMTok)}</td>
        </tr>`).join('');
      return `
        <div class="mod-cost-provider" data-cost="${QB.esc(p.provider)}" ${p !== withData[0] ? 'hidden' : ''}>
          <div class="mod-table-scroll"><table class="mod-cost-table" aria-label="Token costs · ${name}">
            ${p.partialPricing ? '<caption>Partial pricing · Only known costs are included.</caption>' : ''}
            <thead><tr><th>Token type</th><th class="mod-cost-share">Share</th><th>Amount</th><th>Cost</th><th class="mod-cost-perm">$/MTok</th></tr></thead>
            <tbody>
              ${bodyRows}
              <tr class="mod-cost-total">
                <td>Total</td>
                <td class="mod-cost-share">100.0%</td>
                <td>${QB.fmtTokens(p.totalTokens)}</td>
                <td>${fmtUSD(p.totalCostUSD, p.partialPricing)}</td>
                <td class="mod-cost-effcell">${fmtRate(p.effPerMTok)}</td>
              </tr>
            </tbody>
          </table></div>
        </div>`;
    }).join('');

    const anyStale = withData.some((p) => !p.hasCostBreakdown && p.totalCostUSD > 0);

    el.innerHTML = `
      <div class="qb-row mod-cost-head"><h2>Actual cost by token type <i class="info-icon" tabindex="0" data-tip="Effective cost per million tokens includes cached usage.">i</i></h2>
        ${withData.length > 1 ? `<div class="qb-segment">${withData.map((p, index) =>
          `<button class="${index ? '' : 'active'}" aria-pressed="${index === 0}" data-cost-mode="${QB.esc(p.provider)}">${QB.esc(PROVIDER_LABELS[p.provider])}</button>`
        ).join('')}</div>` : ''}
      </div>
      ${blocks}
      ${anyStale ? '<div class="mod-cost-note">Some older days have total costs only. Per-type costs may be incomplete.</div>' : ''}`;
    for (const button of el.querySelectorAll('[data-cost-mode]')) {
      button.addEventListener('click', () => {
        for (const item of el.querySelectorAll('[data-cost-mode]')) {
          item.classList.toggle('active', item === button);
          item.setAttribute('aria-pressed', String(item === button));
        }
        for (const panel of el.querySelectorAll('[data-cost]')) panel.hidden = panel.dataset.cost !== button.dataset.costMode;
      });
    }
  }

  const TOKEN_TYPE_META = [
    ['cacheRead', 'Cache read'], ['input', 'Input'], ['output', 'Output'], ['cacheCreation', 'Cache write'],
  ];

  function renderTokenTypes() {
    const el = document.getElementById('mod-tt-section');
    const b = calc.tokenTypeBreakdown(visibleDays());
    el.className = 'qb-panel';
    if (!b.total) { el.innerHTML = '<div class="empty">No tokens in this period.</div>'; return; }
    el.innerHTML = `
      <div class="qb-row"><h2>Token types</h2><span class="muted">${QB.fmtTokens(b.total)} tokens</span></div>
      <div class="mod-tt-grid">
        ${TOKEN_TYPE_META.map(([key, name]) => `
          <div class="mod-tt-tile" style="--prov:${COST_TYPE_COLORS[key]}">
            <span><i class="model-dot"></i>${name}</span>
            <div class="qb-row"><b>${QB.fmtTokens(b[key])}</b><span class="muted">${b[key + 'Pct'].toFixed(2)}%</span></div>
            <div class="an-track"><i style="width:${b[key + 'Pct']}%"></i></div>
          </div>`).join('')}
      </div>`;
  }

  QB.__modelsTest = { benchmarkAxisTitle };

})();
