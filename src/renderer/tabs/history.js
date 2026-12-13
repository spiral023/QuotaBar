/* global QB, Chart */
'use strict';

window.QB = window.QB || {};

// IIFE-gekapselt, damit top-level let/const/function nicht mit gleichnamigen
// Symbolen anderer Tab-Skripte im gemeinsamen globalen Scope kollidieren.
(function () {

let _barChart    = null;
let _initialized = false;
let _lastRows    = [];
let _lastReport  = null;
let _chartMode   = 'tokens'; // 'cost' | 'tokens'
let _tokenMode   = 'output'; // 'total' | 'input' | 'output' | 'cache'
let _minDate      = null;
let _activePreset = null;
let _showEmpty    = true;
let _reportRequest = 0;

QB.renderHistory = async function renderHistory() {
  const container = document.getElementById('history-content');
  if (!container) return;

  if (!_initialized) {
    const minDate = await _fetchMinDate();
    if (QB.isPortableDataPreparing(minDate)) {
      container.innerHTML = '<div class="empty"><span>Preparing data…</span></div>';
      QB.schedulePortableDataRetry('history', () => QB.renderHistory());
      return;
    }
    _minDate = minDate;
    _initialized = true;
    _buildControls(container);
    await _loadAndRender();
  }
};

async function _fetchMinDate() {
  try {
    const report = await QB.ipc.invoke('reports:get', {
      type:     'daily',
      order:    'asc',
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      breakdown: false,
    });
    if (QB.isPortableDataPreparing(report)) return report;
    return report.rows?.[0]?.bucket ?? null;
  } catch {
    return null;
  }
}

// Period presets come from QB.filterBar (shared/filter-bar.js).

function _presetDates(preset) {
  return QB.presetRange(preset, _minDate);
}

function _buildControls(container) {
  const today = QB.localDayKey(new Date());

  if (_activePreset === null) _activePreset = '30d';
  const { from: fromDate } = _presetDates(_activePreset);

  const fb = QB.filterBar;
  container.innerHTML = `
    <div class="hr-controls">
      ${fb.periodRowHtml({ prefix: 'hr', preset: _activePreset, from: fromDate, to: today, reload: true })}
      <div class="hr-ctrl-row2">
        ${fb.resolutionSegHtml({ id: 'hr-agg-pills', active: 'daily' })}
        ${fb.providerSegHtml({ id: 'hr-prov-pills', active: 'all' })}
        <button class="hr-tgl${_showEmpty ? ' active' : ''}" id="hr-empty-toggle"
                title="Show empty time units" aria-pressed="${_showEmpty}">
          <svg width="11" height="11" viewBox="0 0 11 11" fill="none"
               stroke="currentColor" stroke-width="1.3" stroke-linecap="round">
            <path d="M1.5 9.5V5"/><path d="M5.5 9.5V7" stroke-dasharray="1.5 1.5"/><path d="M9.5 9.5V2.5"/>
          </svg>
          <span class="hr-tgl-label">Gaps</span>
        </button>
      </div>
    </div>
    <div id="hr-results"></div>
  `;

  fb.bindPeriod({
    prefix: 'hr',
    minDate: () => _minDate,
    onChange: ({ preset }) => {
      _activePreset = preset;
      _loadAndRender();
    },
  });

  ['hr-agg-pills', 'hr-prov-pills'].forEach(groupId => {
    container.querySelectorAll(`#${groupId} .hr-seg-btn`).forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.classList.contains('active')) return;
        container.querySelectorAll(`#${groupId} .hr-seg-btn`).forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        _loadAndRender();
      });
    });
  });

  document.getElementById('hr-empty-toggle')?.addEventListener('click', () => {
    _showEmpty = !_showEmpty;
    const btn = document.getElementById('hr-empty-toggle');
    if (btn) {
      btn.classList.toggle('active', _showEmpty);
      btn.setAttribute('aria-pressed', String(_showEmpty));
    }
    _loadAndRender();
  });

  document.getElementById('hr-load-btn').addEventListener('click', _loadAndRender);
}

async function _loadAndRender() {
  const container = document.getElementById('history-content');
  const results   = document.getElementById('hr-results');
  if (!results || !container) return;
  const requestId = ++_reportRequest;
  QB.closeHistoryDay();
  if (_barChart) { _barChart.destroy(); _barChart = null; }

  const from = document.getElementById('hr-from')?.value;
  const to   = document.getElementById('hr-to')?.value;
  const agg  = container.querySelector('#hr-agg-pills .hr-seg-btn.active')?.dataset.agg  ?? 'daily';
  const prov = container.querySelector('#hr-prov-pills .hr-seg-btn.active')?.dataset.prov ?? 'all';

  const loadBtn = document.getElementById('hr-load-btn');
  if (loadBtn) { loadBtn.disabled = true; loadBtn.classList.add('loading'); }

  results.innerHTML = '<div class="empty"><div class="loading-dots"><span></span><span></span><span></span></div></div>';

  try {
    const isHourly = agg === 'hourly';
    const report = await QB.ipc.invoke('reports:get', {
      type:      agg,
      provider:  prov === 'all' ? undefined : prov,
      since:     from || undefined,
      until:     to   || undefined,
      timezone:  Intl.DateTimeFormat().resolvedOptions().timeZone,
      order:     'asc',
      breakdown: false,
      ...(isHourly ? { limit: 168 } : {}),
    });
    if (requestId !== _reportRequest) return;

    if (QB.isPortableDataPreparing(report)) {
      results.innerHTML = '<div class="empty"><span>Preparing data…</span></div>';
      QB.schedulePortableDataRetry('history', () => _loadAndRender());
      return;
    }

    QB.clearPortableDataRetry('history');
    _renderResults(report, agg);
  } catch (e) {
    if (requestId !== _reportRequest) return;
    results.innerHTML = '<div class="empty"><span style="color:var(--red)">Failed to load usage history.</span></div>';
  } finally {
    if (loadBtn && requestId === _reportRequest) { loadBtn.disabled = false; loadBtn.classList.remove('loading'); }
  }
}

function _renderChart() {
  if (_barChart) { _barChart.destroy(); _barChart = null; }
  const ctx = document.getElementById('hr-bar-canvas');
  if (!ctx || typeof Chart === 'undefined') return;

  const bucketMap = {};
  for (const r of _lastRows) {
    if (!bucketMap[r.bucket]) bucketMap[r.bucket] = { claude: 0, codex: 0 };
    let val;
    if (_chartMode === 'cost') {
      val = r.costUSD;
    } else if (_tokenMode === 'input') {
      val = r.inputTokens ?? 0;
    } else if (_tokenMode === 'output') {
      val = r.outputTokens ?? 0;
    } else if (_tokenMode === 'cache') {
      val = cacheTokens(r);
    } else {
      val = r.totalTokens ?? 0;
    }
    bucketMap[r.bucket][r.provider] = (bucketMap[r.bucket][r.provider] ?? 0) + val;
  }
  const labels     = Object.keys(bucketMap).sort();
  const claudeData = labels.map(b => bucketMap[b].claude ?? 0);
  const codexData  = labels.map(b => bucketMap[b].codex  ?? 0);

  const titleMap = { total: 'TOTAL TOKENS', input: 'INPUT TOKENS', output: 'OUTPUT TOKENS', cache: 'CACHE TOKENS' };
  const titleEl = document.getElementById('hr-chart-title');
  if (titleEl) titleEl.textContent = _chartMode === 'cost' ? 'COST PER PERIOD' : `${titleMap[_tokenMode]} PER PERIOD`;

  const changes = QB.charts.mapChangesToIndex(_lastReport?.planChanges || [], labels);
  _barChart = QB.charts.createStackedBar(ctx, labels, [
    { label: 'Claude', data: claudeData, backgroundColor: 'rgba(218,120,91,0.85)',  borderRadius: 2 },
    { label: 'Codex',  data: codexData,  backgroundColor: 'rgba(75,85,200,0.85)',   borderRadius: 2 },
  ], {
    yFormat: _chartMode === 'tokens' ? 'tokens' : 'cost', planChanges: changes,
    onClick: _lastReport?.request?.type === 'daily' ? (_event, hits) => {
      if (hits.length) void openHistoryDay(labels[hits[0].index], ctx);
    } : undefined,
  });
}

function _bindChartToggles() {
  const ctypeBtns = document.querySelectorAll('#hr-chart-type-pills button');
  ctypeBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      ctypeBtns.forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      _chartMode = btn.dataset.ctype;
      const tokenRow = document.getElementById('hr-token-type-row');
      if (tokenRow) tokenRow.style.display = _chartMode === 'tokens' ? 'flex' : 'none';
      _renderChart();
    });
  });

  document.querySelectorAll('#hr-token-type-row button').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#hr-token-type-row button').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      _tokenMode = btn.dataset.ttype;
      _renderChart();
    });
  });
}

function cacheTokens(row) {
  return (row.cacheReadTokens ?? 0) + (row.cacheCreationTokens ?? 0);
}

function displayCost(amount, missing, digits) {
  return missing && !amount ? '—' : `$${amount.toFixed(digits)}${missing ? '*' : ''}`;
}

function _sumRows(rs) {
  return {
    costUSD:         rs.reduce((s, r) => s + (r.costUSD         ?? 0), 0),
    totalTokens:     rs.reduce((s, r) => s + (r.totalTokens     ?? 0), 0),
    inputTokens:     rs.reduce((s, r) => s + (r.inputTokens     ?? 0), 0),
    outputTokens:    rs.reduce((s, r) => s + (r.outputTokens    ?? 0), 0),
    cacheTokens:     rs.reduce((s, r) => s + cacheTokens(r), 0),
    partialPricing:  rs.some(r => r.partialPricing),
  };
}

function _footRow(label, color, t, cls) {
  const pip = color ? `<span class="hr-prov-pip" style="background:${color}"></span>` : '';
  return `
    <tr class="${cls}">
      <td colspan="2">${pip}${label}</td>
      <td class="num cost-cell">${displayCost(t.costUSD, t.partialPricing, 3)}</td>
      <td class="num">${QB.fmtTokens(t.totalTokens)}</td>
      <td class="num dim">${QB.fmtTokens(t.inputTokens)}</td>
      <td class="num dim">${QB.fmtTokens(t.outputTokens)}</td>
      <td class="num dim">${QB.fmtTokens(t.cacheTokens)}</td>
    </tr>`;
}

let _dayRequest = 0;
let _dayTrigger = null;

QB.closeHistoryDay = function closeHistoryDay() {
  _dayRequest++;
  const panel = document.getElementById('hr-day');
  if (panel) {
    panel.hidden = true;
    panel.replaceChildren();
  }
  _dayTrigger = null;
};

function dayProjectRows(rows) {
  const groups = new Map();
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: _lastReport?.request?.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  for (const row of rows) {
    const raw = row.project || row.directory || 'Unknown project';
    const name = raw === '.' ? 'Unknown project' : raw;
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(row);
  }
  const projects = Array.from(groups, ([name, sessions]) => ({ name, sessions, ..._sumRows(sessions) }));
  const byCost = (a, b) => b.costUSD - a.costUSD || b.totalTokens - a.totalTokens;
  const cells = row => {
    const cache = row.cacheTokens ?? cacheTokens(row);
    const share = row.totalTokens ? (cache * 100 / row.totalTokens).toFixed(0) + '%' : '—';
    return `<span>${QB.fmtTokens(row.totalTokens)}</span><span>${share}</span>
      <span>${displayCost(row.costUSD, row.partialPricing, 3)}</span>`;
  };
  return projects.sort(byCost).map((project, index) => {
    const label = QB.settings?.anonymizeAccounts === false ? project.name : 'Project ' + (index + 1);
    const sessions = project.sessions.sort(byCost).map((row, i) => {
      const provider = row.provider === 'claude' ? 'Claude' : 'Codex';
      const last = Date.parse(row.lastActivity);
      const time = Number.isFinite(last) ? ` <small>· Last ${clock.format(last)}</small>` : '';
      const models = (row.modelBreakdowns || []).slice().sort(byCost).map(model =>
        `<div class="hr-day-grid hr-day-model"><span>${QB.esc(model.model || 'Unknown model')}</span>${cells(model)}</div>`
      ).join('');
      return `<details class="hr-session">
        <summary class="hr-day-grid"><span>${provider} · Session ${i + 1}${time}</span>${cells(row)}</summary>
        ${models}
      </details>`;
    }).join('');
    return `<details class="hr-project"${projects.length === 1 ? ' open' : ''}>
      <summary class="hr-day-grid"><span>${QB.esc(label)} <small>· ${project.sessions.length} ${project.sessions.length === 1 ? 'session' : 'sessions'}</small></span>${cells(project)}</summary>
      ${sessions}
    </details>`;
  }).join('');
}

async function openHistoryDay(day, trigger) {
  const panel = document.getElementById('hr-day');
  if (!panel || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return;
  const requestId = ++_dayRequest;
  _dayTrigger = trigger;
  const provider = _lastReport?.request?.provider ?? 'all';
  const scope = provider === 'all' ? 'All providers' : provider === 'claude' ? 'Claude' : 'Codex';
  panel.hidden = false;
  panel.innerHTML = `
    <div class="hr-section-head">
      <span class="hr-section-title">Projects · ${day} · ${scope}</span>
      <button class="hr-day-close" type="button">Close</button>
    </div>
    <div class="hr-day-body" aria-live="polite">Loading sessions…</div>`;
  const close = panel.querySelector('.hr-day-close');
  close.addEventListener('click', () => {
    const previous = _dayTrigger;
    QB.closeHistoryDay();
    previous?.focus();
  });
  const body = panel.querySelector('.hr-day-body');
  close.focus({ preventScroll: true });
  panel.scrollIntoView({ block: 'nearest' });
  try {
    const report = await QB.ipc.invoke('reports:get', {
      type: 'session', provider, since: day, until: day, breakdown: true,
      timezone: _lastReport?.request?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    if (requestId !== _dayRequest) return;
    if (QB.isPortableDataPreparing(report)) {
      body.textContent = 'Preparing data. Select the day again to retry.';
      return;
    }
    const rows = report.rows ?? [];
    if (!rows.length) {
      body.textContent = 'No sessions for this day.';
      return;
    }
    const partial = rows.some(row => row.partialPricing);
    body.innerHTML = `
      <div class="hr-day-note">Same folder names are grouped. Cache includes reads and writes.${partial ? ' * Partial pricing.' : ''}</div>
      <div class="hr-day-grid hr-day-head"><span>Project / session / model</span><span>Tokens</span><span>Cache</span><span>API cost</span></div>
      <div class="hr-day-list">${dayProjectRows(rows)}</div>`;
    panel.scrollIntoView({ block: 'nearest' });
  } catch {
    if (requestId === _dayRequest) body.textContent = 'Could not load sessions. Select the day again to retry.';
  }
}

function _renderResults(report, agg) {
  const results = document.getElementById('hr-results');
  if (!results) return;

  const rawRows = report.rows ?? [];
  const totals  = report.totals ?? {};
  // Chart uses gap-filled data; table/summaries use real data only
  _lastReport = report;
  _lastRows = _showEmpty ? _fillEmptyBuckets(rawRows, agg ?? 'daily') : rawRows;
  const rows = rawRows;

  if (!rows.length) {
    results.innerHTML = `
      <div class="hr-empty-state">
        <div class="hr-empty-icon">
          <svg width="28" height="28" viewBox="0 0 28 28" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round">
            <rect x="3" y="5" width="22" height="18" rx="2"/>
            <path d="M3 10h22"/><path d="M8 3v4"/><path d="M20 3v4"/>
            <path d="M8 15h5"/><path d="M8 19h3"/>
          </svg>
        </div>
        <div class="hr-empty-text">No usage data for this period</div>
        <div class="hr-empty-sub">Claude Code and Codex usage appears here as soon as it is recorded</div>
      </div>
    `;
    return;
  }

  const claudeRows = rows.filter(r => r.provider === 'claude');
  const codexRows  = rows.filter(r => r.provider === 'codex');
  const claudeSums = claudeRows.length ? _sumRows(claudeRows) : null;
  const codexSums  = codexRows.length  ? _sumRows(codexRows)  : null;
  const grandSums  = _sumRows(rows);

  const claudeCost  = claudeSums?.costUSD  ?? 0;
  const codexCost   = codexSums?.costUSD   ?? 0;
  const partial = grandSums.partialPricing;

  const titleMap = { total: 'TOTAL TOKENS', input: 'INPUT TOKENS', output: 'OUTPUT TOKENS', cache: 'CACHE TOKENS' };
  const chartTitle = _chartMode === 'cost' ? 'COST PER PERIOD' : `${titleMap[_tokenMode]} PER PERIOD`;

  results.innerHTML = `
    <div class="hr-summary-row">
      <div class="hr-kpi">
        <div class="hr-kpi-lbl">${partial ? '* Partial pricing' : 'Total API cost'}</div>
        <div class="hr-kpi-val">${displayCost(totals.costUSD ?? 0, partial, 2)}</div>
      </div>
      <div class="hr-kpi hr-kpi-provider" style="--prov-col:var(--claude-col)">
        <div class="hr-kpi-lbl">Claude</div>
        <div class="hr-kpi-val">${displayCost(claudeCost, claudeSums?.partialPricing, 2)}</div>
      </div>
      <div class="hr-kpi hr-kpi-provider" style="--prov-col:var(--codex-col)">
        <div class="hr-kpi-lbl">Codex</div>
        <div class="hr-kpi-val">${displayCost(codexCost, codexSums?.partialPricing, 2)}</div>
      </div>
      <div class="hr-kpi" id="hr-kpi-tokens" tabindex="0"
           data-inp="${totals.inputTokens ?? 0}"
           data-out="${totals.outputTokens ?? 0}"
           data-cread="${totals.cacheReadTokens ?? 0}"
           data-ccreate="${totals.cacheCreationTokens ?? 0}"
           style="cursor:default">
        <div class="hr-kpi-lbl">Tokens</div>
        <div class="hr-kpi-val">${QB.fmtTokens(totals.totalTokens ?? 0)}</div>
      </div>
    </div>

    <div class="hr-chart-section">
      <div class="hr-chart-head">
        <span class="hr-section-title" id="hr-chart-title">${chartTitle}</span>
        <div class="hr-chart-head-right">
          <div class="mod-seg" id="hr-chart-type-pills">
            <button ${_chartMode === 'cost'   ? 'class="active"' : ''} data-ctype="cost">$</button>
            <button ${_chartMode === 'tokens' ? 'class="active"' : ''} data-ctype="tokens">Token</button>
          </div>
          <div class="hr-chart-legend">
            <span class="hr-legend-dot" style="background:var(--claude-col)"></span>
            <span class="hr-legend-dot" style="background:var(--codex-col)"></span>
          </div>
        </div>
      </div>
      <div class="mod-seg mod-metric-seg" id="hr-token-type-row"
           style="display:${_chartMode === 'tokens' ? 'flex' : 'none'};margin-bottom:6px">
        <button ${_tokenMode === 'total'  ? 'class="active"' : ''} data-ttype="total">Total</button>
        <button ${_tokenMode === 'input'  ? 'class="active"' : ''} data-ttype="input">In</button>
        <button ${_tokenMode === 'output' ? 'class="active"' : ''} data-ttype="output">Out</button>
        <button ${_tokenMode === 'cache'  ? 'class="active"' : ''} data-ttype="cache">Cache</button>
      </div>
      <div class="hr-chart-wrap">
        <canvas id="hr-bar-canvas" ${agg === 'daily' ? 'class="hr-interactive-chart" tabindex="-1"' : ''}></canvas>
      </div>
    </div>

    <section class="hr-table-section" id="hr-day" aria-label="Daily project details" hidden></section>
    <div class="hr-table-section">
      <div class="hr-section-head">
        <span class="hr-section-title">DETAIL VIEW</span>
        <span class="hr-row-count">${agg === 'daily' ? 'Select a bar or date for projects · ' : ''}${rows.length} rows</span>
      </div>
      <div class="hr-table-scroll">
        <table class="hr-table">
          <thead>
            <tr>
              <th>Period</th>
              <th>Provider</th>
              <th class="num">API cost</th>
              <th class="num">Tokens</th>
              <th class="num">Input</th>
              <th class="num">Output</th>
              <th class="num">Cache</th>
            </tr>
          </thead>
          <tbody>
            ${rows.map(r => {
              const isC = r.provider === 'claude';
              const col = isC ? 'var(--claude-col)' : 'var(--codex-col)';
              return `
                <tr>
                  <td class="bucket-cell">${agg === 'daily'
                    ? `<button type="button" class="hr-day-link" aria-controls="hr-day">${QB.esc(r.bucket)}</button>`
                    : QB.esc(r.bucket)}</td>
                  <td>
                    <span class="hr-prov-pip" style="background:${col}"></span>
                    ${QB.esc(isC ? 'Claude' : 'Codex')}
                  </td>
                  <td class="num cost-cell">${displayCost(r.costUSD, r.partialPricing, 3)}</td>
                  <td class="num">${QB.fmtTokens(r.totalTokens)}</td>
                  <td class="num dim">${QB.fmtTokens(r.inputTokens)}</td>
                  <td class="num dim">${QB.fmtTokens(r.outputTokens)}</td>
                  <td class="num dim">${QB.fmtTokens(cacheTokens(r))}</td>
                </tr>
              `;
            }).join('')}
          </tbody>
          <tfoot>
            ${claudeSums ? _footRow('Claude', 'var(--claude-col)', claudeSums, 'hr-foot-sub') : ''}
            ${codexSums  ? _footRow('Codex',  'var(--codex-col)',  codexSums,  'hr-foot-sub') : ''}
            ${_footRow('Total', '', grandSums, 'hr-foot-total')}
          </tfoot>
        </table>
      </div>
    </div>

  `;

  _renderChart();
  results.querySelectorAll('.hr-day-link').forEach(button => {
    button.addEventListener('click', () => void openHistoryDay(button.textContent, button));
  });
  _bindChartToggles();
  _bindTokenKpiTooltip();
}

// ── Gap filling ───────────────────────────────────────────────────────────────

function _fillEmptyBuckets(rows, agg) {
  if (!rows.length) return rows;

  const sequence = QB.modelsCalc.fillReportBuckets(rows.map(r => r.bucket), agg);
  const providers = [...new Set(rows.map(r => r.provider))];
  const existing  = new Set(rows.map(r => `${r.provider}\0${r.bucket}`));

  const zero = () => ({
    costUSD: 0, totalTokens: 0, inputTokens: 0,
    outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    models: [],
  });

  const filled = [...rows];
  for (const bucket of sequence) {
    for (const provider of providers) {
      if (!existing.has(`${provider}\0${bucket}`)) {
        filled.push({ bucket, provider, ...zero() });
      }
    }
  }
  return filled.sort((a, b) => a.bucket.localeCompare(b.bucket));
}


// ── Token-KPI-Tooltip ─────────────────────────────────────────────────────────

function _bindTokenKpiTooltip() {
  const card = document.getElementById('hr-kpi-tokens');
  if (!card) return;

  const row = (label, value, extraClass = '') => `<div class="hr-tok-tip-row${extraClass}"><span class="hr-tok-tip-lbl">${label}</span><span class="hr-tok-tip-val">${QB.fmtTokens(value)}</span></div>`;

  function show() {
    const inp     = parseInt(card.dataset.inp,     10) || 0;
    const out     = parseInt(card.dataset.out,     10) || 0;
    const cread   = parseInt(card.dataset.cread,   10) || 0;
    const ccreate = parseInt(card.dataset.ccreate, 10) || 0;
    const total   = inp + out + cread + ccreate;

    // Values are parsed integers formatted by QB.fmtTokens; labels are constants.
    const html = row('Input', inp)
      + row('Output', out)
      + row('Cache Read', cread)
      + (ccreate > 0 ? row('Cache Create', ccreate) : '')
      + '<hr class="hr-tok-tip-divider">'
      + row('Total', total, ' hr-tok-tip-total');
    QB.portalTip?.show(card, null, { variant: 'rows', html });
  }

  card.addEventListener('mouseenter', show);
  card.addEventListener('mouseleave', () => QB.portalTip?.hide());
  card.addEventListener('focus', show);
  card.addEventListener('blur', () => QB.portalTip?.hide());
}

})();
