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
let _needsReport = true;
let _chartMode   = 'tokens'; // 'cost' | 'tokens'
let _tokenMode   = 'output'; // 'total' | 'input' | 'output' | 'cache'
let _minDate      = null;
let _activePreset = null;
let _showEmpty    = true;
let _reportRequest = 0;
const sections = QB.sections('History views', [['chart', 'Chart'], ['table', 'Table'], ['projects', 'Projects'], ['sessions', 'Sessions'], ['insights', 'Insights']]);
const _localZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
let _zone = _localZone;
let _filters;
let _projectLabel;

QB.resetHistoryPrivacy = function () {
  _projectLabel = undefined;
  if (_initialized) void _loadAndRender();
};

QB.invalidateHistoryPlans = () => { _needsReport = true; };

QB.renderHistory = async function renderHistory() {
  const container = document.getElementById('history-content');
  if (!container) return;

  if (_initialized && sections.current === 'insights') showInsights();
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
  }
  if (_needsReport) {
    _needsReport = false;
    await _loadAndRender();
  }
};

async function _fetchMinDate() {
  try {
    const report = await QB.ipc.invoke('reports:get', {
      type:     'daily',
      order:    'asc',
      timezone: _zone,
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
  const parts = new Intl.DateTimeFormat('en', { timeZone: _zone, year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(new Date());
  const field = key => Number(parts.find(part => part.type === key).value);
  return QB.presetRange(preset, _minDate, new Date(field('year'), field('month') - 1, field('day'), 12));
}

function zoneMenu() {
  const names = new Set([_localZone, 'UTC', ...(Intl.supportedValuesOf?.('timeZone') ?? [])]);
  const options = Array.from(names, zone =>
    `<option value="${QB.esc(zone)}">${zone === _localZone ? 'Local · ' : ''}${QB.esc(zone.replaceAll('_', ' '))}</option>`);
  return `<div class="hr-context">
    <p class="muted" id="hr-scope">History combines local activity across sign-ins. Pinning only changes the tray.</p>
    <label class="hr-zone">Time zone<select class="qb-field" id="hr-zone">${options.join('')}</select></label>
  </div>`;
}

function showInsights() {
  const host = document.getElementById('hr-insights');
  if (!host) return;
  QB.historyInsights.show(host, {
    since: _filters.from || undefined, until: _filters.to || undefined, timezone: _zone,
    projectLabel: _projectLabel, provider: _filters.provider,
  }, _filters.agg);
}

function _buildControls(container) {
  if (_activePreset === null) _activePreset = '30d';
  _filters = { ..._presetDates(_activePreset), preset: _activePreset, agg: 'daily', provider: 'all', showEmpty: _showEmpty };
  container.innerHTML = QB.filterBar.html({ prefix: 'hr', title: 'Usage history', sections, reload: true, ..._filters })
    + zoneMenu()
    + '<div id="hr-export-status" role="status" class="muted"></div>'
    + '<button id="hr-clear-project" class="qb-btn" hidden></button><div id="hr-results"></div>';
  document.getElementById('hr-export').onchange = exportHistory;
  document.getElementById('hr-clear-project').onclick = () => {
    _projectLabel = undefined;
    void _loadAndRender();
  };
  sections.bind(container, () => {
    container.scrollTop = 0;
    if (sections.current === 'projects') void loadComparison();
    if (sections.current === 'insights') showInsights();
    else QB.historyInsights?.cancel();
    if (sections.current === 'sessions') openFirstDay();
    else {
      QB.closeHistoryDay();
      if (sections.current === 'chart') _barChart?.resize?.();
    }
  });
  const applyFilters = QB.filterBar.bind({
    prefix: 'hr', initial: _filters, minDate: () => _minDate, rangeForPreset: _presetDates,
    onChange(filters) {
      _filters = filters;
      _activePreset = filters.preset;
      _showEmpty = filters.showEmpty;
      _loadAndRender();
    },
  });
  const zone = document.getElementById('hr-zone');
  zone.onchange = async () => {
    const next = zone.value;
    _zone = next;
    _minDate = null;
    if (_activePreset === 'all') {
      const first = await _fetchMinDate();
      if (_zone !== next) return;
      if (typeof first === 'string') _minDate = first;
    }
    applyFilters(_activePreset ? _presetDates(_activePreset) : {});
    if (!_minDate && _activePreset !== 'all') {
      const first = await _fetchMinDate();
      if (_zone === next && typeof first === 'string') _minDate = first;
    }
  };
  document.getElementById('hr-load-btn').addEventListener('click', _loadAndRender);
}

async function exportHistory(event) {
  const select = event.target;
  const [format, tokensOnly] = select.value.split('-');
  select.value = '';
  if (!format) return;
  const status = document.getElementById('hr-export-status');
  const view = ['sessions', 'projects'].includes(sections.current) ? sections.current : 'periods';
  const day = view === 'sessions' ? _currentDay : null;
  if (view === 'sessions' && !day) {
    status.textContent = 'Select a day to export sessions.';
    return;
  }
  select.disabled = true;
  status.textContent = 'Preparing export…';
  try {
    const result = await QB.ipc.invoke('reports:export', {
      view, format, type: _filters.agg, provider: _filters.provider, projectLabel: _projectLabel,
      since: day || _filters.from || undefined, until: day || _filters.to || undefined,
      timezone: _zone, noCost: tokensOnly === 'tokens',
    });
    status.textContent = { saved: format.toUpperCase() + ' report saved.', cancelled: '',
      empty: 'No usage to export for these filters.',
      preparing: 'Usage data is still being prepared.', busy: 'Another export is running.' }[result.status]
      ?? 'Could not save report. Check the file extension and folder.';
  } catch {
    status.textContent = 'Could not export report.';
  } finally {
    select.disabled = false;
  }
}

async function _loadAndRender() {
  const container = document.getElementById('history-content');
  const results   = document.getElementById('hr-results');
  if (!results || !container) return;
  const requestId = ++_reportRequest;
  QB.historyInsights?.cancel();
  document.getElementById('hr-export-status').textContent = '';
  const clear = document.getElementById('hr-clear-project');
  clear.hidden = !_projectLabel;
  clear.textContent = _projectLabel ? 'Clear project filter · ' + _projectLabel + ' ×' : '';
  QB.closeHistoryDay();
  if (_barChart) { _barChart.destroy(); _barChart = null; }

  const { from, to, agg, provider: prov } = _filters;

  const loadBtn = document.getElementById('hr-load-btn');
  if (loadBtn) { loadBtn.disabled = true; loadBtn.classList.add('loading'); }

  results.innerHTML = '<div class="empty"><div class="loading-dots"><span></span><span></span><span></span></div></div>';

  try {
    const isHourly = agg === 'hourly';
    const report = await QB.ipc.invoke('reports:get', {
      type:      agg,
      projectLabel: _projectLabel,
      provider:  prov === 'all' ? undefined : prov,
      since:     from || undefined,
      until:     to   || undefined,
      timezone:  _zone,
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

  const unit = { daily: 'day', hourly: 'hour', weekly: 'week', monthly: 'month' }[_filters.agg];
  const metric = _chartMode === 'cost' ? 'Cost' : { total: 'Total tokens', input: 'Input tokens', output: 'Output tokens', cache: 'Cache tokens' }[_tokenMode];
  document.getElementById('hr-chart-title').textContent = `${metric} per ${unit}`;

  const changes = QB.charts.mapChangesToIndex(_lastReport?.planChanges, labels, _filters.agg, _filters.provider);
  _barChart = QB.charts.createStackedBar(ctx, labels, [
    { label: 'Claude', data: claudeData, backgroundColor: QB.providerColor('claude'),  borderRadius: 2 },
    { label: 'Codex',  data: codexData,  backgroundColor: QB.providerColor('codex'),   borderRadius: 2 },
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
  const pip = color ? `<span class="model-dot" style="background:${color}"></span>` : '';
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
    panel.innerHTML = '';
  }
  _dayTrigger = null;
  _currentDay = null;
};

function projectGroups(rows) {
  const groups = new Map();
  for (const row of rows) {
    const name = QB.projectLabel(row.project || row.directory);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(row);
  }
  return Array.from(groups, ([name, sessions]) => ({ name, sessions, ..._sumRows(sessions) }))
    .sort(byCost);
}

function byCost(a, b) {
  return b.costUSD - a.costUSD || b.totalTokens - a.totalTokens;
}

function dayProjectRows(rows) {
  const projects = projectGroups(rows);
  const clock = new Intl.DateTimeFormat('en-GB', {
    timeZone: _lastReport?.request?.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const cells = row => {
    const cache = row.cacheTokens ?? cacheTokens(row);
    const share = row.totalTokens ? (cache * 100 / row.totalTokens).toFixed(0) + '%' : '—';
    return `<span>${QB.fmtTokens(row.totalTokens)}</span><span>${QB.fmtTokens(cache)}<small> ${share}</small></span>
      <span>${displayCost(row.costUSD, row.partialPricing, 3)}</span>`;
  };
  return projects.map(project => {
    const label = project.name;
    const sessions = project.sessions.sort(byCost).map((row, i) => {
      const provider = row.provider === 'claude' ? 'Claude' : 'Codex';
      const last = Date.parse(row.lastActivity);
      const time = Number.isFinite(last) ? ` <small class="hr-last">Last ${clock.format(last)}</small>` : '';
      const logo = row.provider === 'claude' ? 'claude' : 'codex';
      const models = (row.modelBreakdowns || []).slice().sort(byCost).map(model => {
        const name = model.model || 'Unknown model';
        return `<div class="hr-day-grid hr-day-model">
          <span tabindex="0" data-tip="${QB.esc(name)}">
            <img src="../../logos/${logo}.png" width="15" height="15" alt="">${QB.esc(QB.shortModelName(name, 'display'))}
          </span>${cells(model)}</div>`;
      }).join('');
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
  if (sections.current !== 'sessions' || !_currentDay) {
    _returnSection = sections.current === 'sessions' ? 'chart' : sections.current;
    _dayTrigger = sections.current === 'sessions' ? null : trigger;
  }
  _currentDay = day;
  sections.select('sessions');
  const index = _days.findIndex(d => d.day === day);
  if (index >= 0 && _datePage !== Math.floor(index / 7)) {
    _datePage = Math.floor(index / 7);
    renderDays();
  } else {
    document.querySelectorAll('.hr-date-choice').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.date === day)));
  }
  const provider = _lastReport?.request?.provider ?? 'all';
  const scope = provider === 'all' ? 'All providers' : provider === 'claude' ? 'Claude' : 'Codex';
  panel.hidden = false;
  panel.innerHTML = `
    <div class="qb-row hr-section-head">
      <h2 class="hr-section-title">${new Date(day + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric' })}<span class="sr-only"> · ${day} · ${scope}</span></h2>
      <button class="hr-day-close" type="button" aria-label="Close">×</button>
    </div>
    <div class="hr-day-body" aria-live="polite">Loading sessions…</div>`;
  const close = panel.querySelector('.hr-day-close');
  close.addEventListener('click', () => {
    const previous = _dayTrigger;
    QB.closeHistoryDay();
    sections.select(_returnSection);
    (previous || document.querySelector('#history-content [data-section="chart"]')).focus();
  });
  panel.onkeydown = event => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close.click();
    }
  };
  const body = panel.querySelector('.hr-day-body');
  if (_dayTrigger === trigger || trigger === document.activeElement) close.focus({ preventScroll: true });
  panel.scrollIntoView({ block: 'nearest' });
  try {
    const report = await QB.ipc.invoke('reports:get', {
      type: 'session', projectLabel: _projectLabel, provider, since: day, until: day, breakdown: true,
      timezone: _lastReport?.request?.timezone ?? _zone,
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
    const totals = _sumRows(rows);
    const count = new Set(rows.map(row => row.project || row.directory || '.')).size;
    body.innerHTML = `
      <div class="qb-row hr-day-stats"><span>${count} ${count === 1 ? 'project' : 'projects'} · ${QB.fmtTokens(totals.totalTokens)} tokens</span><strong>${displayCost(totals.costUSD, totals.partialPricing, 2)}</strong></div>
      <div class="hr-day-grid hr-day-head"><span>Project / session / model</span><span>Tokens</span><span>Cache</span><span>API cost</span></div>
      <div class="hr-day-list">${dayProjectRows(rows)}</div>
      <div class="hr-day-note">Matching folder names are grouped. Cache includes reads and writes.${totals.partialPricing ? ' * Partial pricing.' : ''}</div>`;
    QB.portalTip?.bindDataTips(panel, '.hr-day-model [data-tip]');
    panel.scrollIntoView({ block: 'nearest' });
  } catch {
    if (requestId === _dayRequest) body.textContent = 'Could not load sessions. Select the day again to retry.';
  }
}

function aliasEditor(project, index) {
  const alias = project.sessions.find(row => typeof row.projectAlias === 'string')?.projectAlias;
  if (QB.settings?.anonymizeAccounts !== false || alias === undefined) return '';
  return `<form class="hr-alias" data-alias-project="${index}">
    <label>Local name<input class="qb-field" maxlength="32" value="${QB.esc(alias)}" placeholder="Use folder name" autocomplete="off"></label>
    <button class="qb-btn" type="submit">Save name</button>
    <button class="qb-link" type="button" data-reset-alias>Reset</button>
    <span role="status" class="muted"></span>
  </form>`;
}

function bindAliasEditors(panel, projects) {
  for (const form of panel.querySelectorAll('[data-alias-project]')) {
    const input = form.querySelector('input');
    const status = form.querySelector('[role=status]');
    form.querySelector('[data-reset-alias]').onclick = () => {
      input.value = '';
      form.requestSubmit();
    };
    form.onsubmit = async event => {
      event.preventDefault();
      const label = projects[Number(form.dataset.aliasProject)].name;
      const alias = input.value.trim();
      if (/[\\/:]|\p{C}/u.test(alias) || /^\.{1,2}$/.test(alias)) {
        status.textContent = 'Enter a short name without paths.';
        return;
      }
      const buttons = form.querySelectorAll('button');
      buttons.forEach(button => { button.disabled = true; });
      try {
        const updated = await QB.ipc.invoke('reports:rename-project', { label, alias });
        if (!panel.isConnected || QB.settings?.anonymizeAccounts !== false) return;
        if (!updated) throw new Error('Unable to save name');
        if (_projectLabel === label) _projectLabel = updated;
        await _loadAndRender();
        document.getElementById('hr-export-status').textContent = alias ? 'Local project name saved.' : 'Folder name restored.';
      } catch {
        status.textContent = 'Could not save this name.';
      } finally {
        buttons.forEach(button => { button.disabled = false; });
      }
    };
  }
}

async function loadComparison() {
  const panel = document.getElementById('hr-comparison');
  if (!panel || panel.dataset.loaded) return;
  panel.dataset.loaded = 'true';
  panel.textContent = 'Comparing projects…';
  try {
    const { from, to, provider } = _filters;
    const report = await QB.ipc.invoke('reports:get', {
      type: 'session', provider, since: from || undefined, until: to || undefined,
      timezone: _lastReport.request.timezone, projectLabel: _projectLabel, breakdown: true,
    });
    if (!panel.isConnected) return;
    if (QB.isPortableDataPreparing(report)) {
      delete panel.dataset.loaded;
      panel.textContent = 'Preparing data…';
      QB.schedulePortableDataRetry('history', loadComparison);
      return;
    }
    QB.clearPortableDataRetry('history');
    const projects = projectGroups(report.rows);
    const total = _sumRows(report.rows);
    const money = row => displayCost(row.costUSD, row.partialPricing, 2);
    panel.innerHTML = `
      <div class="qb-row hr-section-head"><h2>Project costs · ${projects.length}</h2>
        <strong>${money(total)} API equivalent</strong></div>
      <div class="hr-day-grid hr-day-head"><span>Project / provider</span><span>Tokens</span><span>Cost share</span><span>API cost</span></div>
      ${projects.map((project, index) => {
        const cells = row => {
          const share = total.costUSD ? row.costUSD / total.costUSD * 100 : null;
          return `<span>${QB.fmtTokens(row.totalTokens)}</span>
            <span>${share === null ? '—' : share.toFixed(1) + '%'}</span><span>${money(row)}</span>`;
        };
        const providers = ['claude','codex'].map(id => {
          const rows = project.sessions.filter(row => row.provider === id);
          if (!rows.length) return '';
          const models = new Map();
          for (const model of rows.flatMap(row => row.modelBreakdowns || [])) {
            if (!models.has(model.model)) models.set(model.model, []);
            models.get(model.model).push(model);
          }
          return `<div class="hr-day-grid"><span><i class="model-dot" style="background:${QB.providerColor(id)}"></i>${id === 'claude' ? 'Claude' : 'Codex'}</span>${cells(_sumRows(rows))}</div>
            ${Array.from(models, ([model, entries]) => ({ model, ..._sumRows(entries) }))
              .sort(byCost)
              .map(row => `<div class="hr-day-grid muted"><span>${QB.esc(row.model)}</span>${cells(row)}</div>`).join('')}`;
        }).join('');
        return `<details class="hr-comparison-item"${projects.length === 1 ? ' open' : ''}>
          <summary class="hr-day-grid"><span>${QB.esc(project.name)} <small>· ${project.sessions.length} session${project.sessions.length === 1 ? '' : 's'}</small></span>${cells(project)}</summary>
          <div class="hr-comparison-body">${providers}
            ${aliasEditor(project, index)}
            <button class="qb-link" data-filter-project="${index}">View project history<i class="qb-chevron"></i></button>
          </div></details>`;
      }).join('')}
      <div class="hr-day-note">New projects use local IDs. Older entries with the same folder name stay grouped. Shares use known costs.${total.partialPricing ? ' * Partial pricing.' : ''}</div>`;
    bindAliasEditors(panel, projects);
    panel.onclick = event => {
      const button = event.target.closest('[data-filter-project]');
      if (!button) return;
      _projectLabel = projects[Number(button.dataset.filterProject)].name;
      sections.select('chart');
      void _loadAndRender();
      document.getElementById('hr-clear-project').focus();
    };
  } catch {
    delete panel.dataset.loaded;
    panel.textContent = 'Could not load projects. Reload to try again.';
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
      <section data-pane="insights" id="hr-insights" hidden></section>
      <div class="hr-empty-state" data-pane="chart table projects sessions">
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
    sections.sync();
    if (sections.current === 'insights') showInsights();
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

  const days = new Map();
  for (const row of rows) {
    if (!days.has(row.bucket)) days.set(row.bucket, []);
    days.get(row.bucket).push(row);
  }
  _days = agg === 'daily' ? Array.from(days, ([day, group]) => ({ day, ..._sumRows(group) }))
    .sort((a, b) => b.day.localeCompare(a.day)) : [];
  _datePage = 0;
  _tablePage = 0;
  const daily = agg === 'daily';
  const unit = { daily: 'day', hourly: 'hour', weekly: 'week', monthly: 'month' }[agg] || 'period';
  results.innerHTML = `
    <div class="qb-stack" data-pane="chart">
      <section class="hr-summary-row qb-panel">
        <div class="hr-kpi"><div class="hr-kpi-lbl">${partial ? 'Known API cost' : 'API cost'}</div>
          <div class="hr-price">
            <div class="hr-kpi-val">${partial && !totals.costUSD ? '—' : displayCost(totals.costUSD ?? 0, false, 2)}</div>
            ${partial ? '<span class="qb-tag warn hr-pricing" tabindex="0" data-tip="Only known costs are included. Providers with missing prices are marked with *.">Partial pricing <span class="info-icon" aria-hidden="true">i</span></span>' : ''}
          </div></div>
        <div class="hr-kpi"><div class="hr-kpi-lbl">Claude</div>
          <div class="hr-kpi-val">${displayCost(claudeCost, claudeSums?.partialPricing, 2)}</div></div>
        <div class="hr-kpi"><div class="hr-kpi-lbl">Codex</div>
          <div class="hr-kpi-val">${displayCost(codexCost, codexSums?.partialPricing, 2)}</div></div>
        <div class="hr-kpi" id="hr-kpi-tokens" tabindex="0"
             data-inp="${totals.inputTokens ?? 0}" data-out="${totals.outputTokens ?? 0}"
             data-cread="${totals.cacheReadTokens ?? 0}" data-ccreate="${totals.cacheCreationTokens ?? 0}">
          <div class="hr-kpi-lbl">Tokens</div><div class="hr-kpi-val">${QB.fmtTokens(totals.totalTokens ?? 0)}</div>
        </div>
      </section>
      <section class="qb-panel">
        <div class="qb-row hr-chart-head">
          <h2 id="hr-chart-title"></h2>
          <div class="qb-segment" id="hr-chart-type-pills">
            <button class="${_chartMode === 'cost' ? 'active' : ''}" data-ctype="cost">Cost</button>
            <button class="${_chartMode === 'tokens' ? 'active' : ''}" data-ctype="tokens">Tokens</button>
          </div>
        </div>
        <div class="qb-row hr-chart-head">
          <div class="hr-chart-legend">
            ${_filters.provider !== 'codex' ? '<span><i class="model-dot" style="background:var(--claude-col)"></i>Claude</span>' : ''}
            ${_filters.provider !== 'claude' ? '<span><i class="model-dot" style="background:var(--codex-col)"></i>Codex</span>' : ''}
          </div>
          <div class="qb-segment" id="hr-token-type-row" style="display:${_chartMode === 'tokens' ? 'flex' : 'none'}">
            ${['total','input','output','cache'].map(mode =>
              `<button class="${_tokenMode === mode ? 'active' : ''}" data-ttype="${mode}">${mode[0].toUpperCase()+mode.slice(1)}</button>`).join('')}
          </div>
        </div>
        <div class="hr-chart-wrap"><canvas id="hr-bar-canvas" ${daily ? 'class="hr-interactive-chart" tabindex="-1"' : ''}></canvas></div>
        <div class="qb-row muted hr-chart-foot">
          ${daily ? 'Select a bar to see projects, sessions and models.' : `Grouped by ${unit}. Switch to Day for sessions.`}
          <button id="hr-detail-link" class="qb-link">Detail table<i class="qb-chevron"></i></button>
        </div>
      </section>
    </div>
    <section class="qb-panel hr-table-section" data-pane="table" hidden>
      <div class="hr-table-scroll"><table class="hr-table">
        <thead><tr>
          <th><button id="hr-direction">Period ↓</button></th><th>Provider</th>
          <th>API cost</th><th>Tokens</th><th>Input</th><th>Output</th><th>Cache</th>
        </tr></thead>
        <tbody id="hr-page-rows"></tbody>
        <tfoot>
          ${claudeSums ? _footRow('Claude', 'var(--claude-col)', claudeSums, 'hr-foot-sub') : ''}
          ${codexSums ? _footRow('Codex', 'var(--codex-col)', codexSums, 'hr-foot-sub') : ''}
          ${_footRow('Total', '', grandSums, 'hr-foot-total')}
        </tfoot>
      </table></div>
      <div class="qb-row hr-pager">
        <span class="muted" id="hr-page-info"></span>
        <select class="qb-field" id="hr-size" aria-label="Rows per page">
          ${[8,25,0].map(n => `<option value="${n}" ${_pageSize === n ? 'selected' : ''}>${n || 'All rows'}</option>`).join('')}
        </select>
        <button id="hr-prev" aria-label="Previous page"><i class="qb-chevron back"></i></button>
        <span id="hr-page-number"></span>
        <button id="hr-next" aria-label="Next page"><i class="qb-chevron"></i></button>
      </div>
      ${partial ? '<div class="hr-day-note">* Partial pricing. Only known costs are included.</div>' : ''}
    </section>
    <section class="qb-panel" data-pane="projects" id="hr-comparison" aria-live="polite" hidden></section>
    <section data-pane="insights" id="hr-insights" hidden></section>
    <div class="hr-projects qb-pair" data-pane="sessions" hidden>
      ${daily ? `<section class="qb-panel hr-dates">
        <h2>Daily usage</h2><div id="hr-day-options"></div>
        <div class="qb-row hr-pager">
          <span class="muted" id="hr-date-info"></span>
          <button id="hr-date-prev" aria-label="More recent days"><i class="qb-chevron back"></i></button>
          <button id="hr-date-next" aria-label="Earlier days"><i class="qb-chevron"></i></button>
        </div>
      </section>
      <section class="qb-panel" id="hr-day" aria-label="Daily project details" hidden></section>
      <div class="qb-notice" id="hr-day-help">Select a day to see projects and sessions.</div>`
      : '<div class="qb-panel"><h2>Daily usage</h2><p>Session details are available for individual days.</p><button class="qb-btn" id="hr-daily">Switch to Day</button></div>'}
    </div>`;

  QB.portalTip?.bindDataTips(results, '.hr-pricing[data-tip]');
  sections.sync();
  if (sections.current === 'insights') showInsights();
  if (sections.current === 'projects') void loadComparison();
  _renderChart();
  _bindChartToggles();
  _bindTokenKpiTooltip();
  document.getElementById('hr-detail-link').addEventListener('click', () => {
    sections.select('table');
    document.getElementById('hr-direction').focus();
  });
  document.getElementById('hr-direction').addEventListener('click', () => {
    _descending = !_descending;
    _tablePage = 0;
    renderRows();
  });
  document.getElementById('hr-size').addEventListener('change', event => {
    _pageSize = Number(event.target.value);
    _tablePage = 0;
    renderRows();
  });
  document.getElementById('hr-prev').addEventListener('click', () => { _tablePage--; renderRows(); });
  document.getElementById('hr-next').addEventListener('click', () => { _tablePage++; renderRows(); });
  renderRows();
  if (daily) {
    document.getElementById('hr-date-prev').addEventListener('click', () => { _datePage--; renderDays(); });
    document.getElementById('hr-date-next').addEventListener('click', () => { _datePage++; renderDays(); });
    renderDays();
    if (sections.current === 'sessions') openFirstDay();
  } else {
    document.getElementById('hr-daily').addEventListener('click', () =>
      document.querySelector('#hr-agg-pills [data-agg="daily"]').click());
  }
}

let _days = [];
let _datePage = 0;
let _tablePage = 0;
let _pageSize = 8;
let _descending = true;
let _currentDay = null;
let _returnSection = 'chart';

function dateName(day) {
  return new Date(day + 'T12:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function renderRows() {
  const size = _pageSize || _lastReport.rows.length;
  const start = _tablePage * size;
  const rows = [..._lastReport.rows].sort((a,b) => (_descending ? -1 : 1) * a.bucket.localeCompare(b.bucket));
  const body = document.getElementById('hr-page-rows');
  const end = Math.min(start + size, rows.length);
  const daily = _filters.agg === 'daily';
  body.innerHTML = rows.slice(start, end).map((r, i) => {
    const name = r.provider === 'claude' ? 'Claude' : 'Codex';
    return `<tr>
      <td class="bucket-cell">${daily ? `<button type="button" class="hr-day-link" data-date="${QB.esc(r.bucket)}" data-tip="${QB.esc(r.bucket)}" aria-controls="hr-day">${dateName(r.bucket)}<i class="qb-chevron"></i></button>` : QB.esc(r.bucket)}</td>
      <td><i class="model-dot" style="background:${QB.providerColor(r.provider)}"></i>${name}</td>
      <td class="cost-cell">${displayCost(r.costUSD, r.partialPricing, 3)}</td>
      <td tabindex="0" data-token-row="${i}">${QB.fmtTokens(r.totalTokens)}</td>
      <td>${QB.fmtTokens(r.inputTokens)}</td><td>${QB.fmtTokens(r.outputTokens)}</td><td>${QB.fmtTokens(cacheTokens(r))}</td>
    </tr>`;
  }).join('');
  QB.portalTip?.bindDataTips(body, '.hr-day-link[data-tip]');
  body.querySelectorAll('.hr-day-link').forEach(button => {
    button.addEventListener('click', () => void openHistoryDay(button.dataset.date, button));
  });
  for (const cell of body.querySelectorAll('[data-token-row]')) {
    const row = rows[start + Number(cell.dataset.tokenRow)];
    const name = row.provider === 'claude' ? 'Claude' : 'Codex';
    bindTokenBreakdown(cell, row, `${row.bucket} · ${name}`);
  }
  document.getElementById('hr-direction').textContent = _descending ? 'Period ↓' : 'Period ↑';
  document.getElementById('hr-page-info').textContent = `${start + 1} – ${end} of ${rows.length}`;
  document.getElementById('hr-page-number').textContent = `${_tablePage + 1} / ${Math.ceil(rows.length / size)}`;
  document.getElementById('hr-prev').disabled = start === 0;
  document.getElementById('hr-next').disabled = end === rows.length;
}

function renderDays() {
  const list = document.getElementById('hr-day-options');
  const start = _datePage * 7;
  const peak = Math.max(.001, ..._days.map(d => d.costUSD));
  list.innerHTML = _days.slice(start, start + 7).map(d =>
    `<button class="hr-date-choice" data-date="${QB.esc(d.day)}" aria-pressed="${d.day === _currentDay}">
      <span>${dateName(d.day)}</span><span class="an-track"><i style="width:${d.costUSD / peak * 100}%"></i></span>
      <span>${displayCost(d.costUSD, d.partialPricing, 2)}</span>
    </button>`).join('');
  list.querySelectorAll('button').forEach(button => button.addEventListener('click', () => void openHistoryDay(button.dataset.date, button)));
  document.getElementById('hr-date-info').textContent = `${start+1} – ${Math.min(start+7,_days.length)} of ${_days.length}`;
  document.getElementById('hr-date-prev').disabled = start === 0;
  document.getElementById('hr-date-next').disabled = start + 7 >= _days.length;
}

function openFirstDay() {
  const button = document.querySelector('#hr-day-options button');
  if (button && !_currentDay) void openHistoryDay(button.dataset.date, button);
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
  if (card) bindTokenBreakdown(card, _lastReport.totals ?? {}, 'All tokens');
}

function bindTokenBreakdown(card, tokens, label) {
  function show() {
    const row = (name, value) => `<div class="hr-tok-tip-row"><span>${name}</span><b>${QB.fmtTokens(value ?? 0)}</b></div>`;
    const html = `<b>${QB.esc(label)}</b>`
      + row('Input', tokens.inputTokens)
      + row('Output', tokens.outputTokens)
      + row('Cache Read', tokens.cacheReadTokens)
      + row('Cache Create', tokens.cacheCreationTokens)
      + '<hr class="hr-tok-tip-divider">'
      + row('Total', tokens.totalTokens);
    QB.portalTip?.show(card, null, { variant: 'rows', html });
  }

  card.addEventListener('mouseenter', show);
  card.addEventListener('mouseleave', () => QB.portalTip?.hide());
  card.addEventListener('focus', show);
  card.addEventListener('blur', () => QB.portalTip?.hide());
}

})();
