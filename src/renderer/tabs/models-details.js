/* global QB */
'use strict';

/** @typedef {import('./models-calc').Day} Day */
/** @typedef {import('./models-calc').ModelTableRow} ModelTableRow */

/** @param {(row: ModelTableRow) => string} modelLabel */
QB.createModelDetails = function createModelDetails(modelLabel) {
  const calc = QB.modelsCalc;
  const SUMMARY_COUNT = 7;
  /** @typedef {typeof COLUMNS[number][0]} Column */
  /** @type {Column} */
  let _sortKey = 'costUSD';
  let _sortDesc = true;
  let _fullTable = false;
  /** @type {string | undefined} */
  let _focusModel;

  /** @param {Pick<ModelTableRow, 'costUSD' | 'partialPricing'>} row */
  function formatCost(row) {
    if (row.partialPricing && !row.costUSD) return '—';
    return '$' + row.costUSD.toFixed(2) + (row.partialPricing ? '*' : '');
  }

  /** @type {Record<Column, (row: ModelTableRow) => string>} */
  const fmt = {
    model: r => `<button type="button" class="mod-model" data-tip="${QB.esc(r.model)}">${modelLabel(r)}</button>`,
    inputTokens: (r) => QB.fmtTokens(r.inputTokens),
    outputTokens: (r) => QB.fmtTokens(r.outputTokens),
    cacheReadTokens: (r) => QB.fmtTokens(r.cacheReadTokens),
    cacheCreationTokens: (r) => r.provider === 'codex' && !r.cacheCreationTokens ? '—' : QB.fmtTokens(r.cacheCreationTokens),
    totalTokens: (r) => QB.fmtTokens(r.totalTokens),
    costUSD: formatCost,
    effPerMTok: (r) => r.effPerMTok != null ? '$' + r.effPerMTok.toFixed(2) : '—',
    score: (r) => r.score != null ? String(r.score) : '—',
    scorePerDollar: (r) => r.scorePerDollar != null ? r.scorePerDollar.toFixed(1) : '—',
    sharePct: (r) => r.sharePct.toFixed(1) + '%',
    cacheHitRate: (r) => r.cacheHitRate != null ? (r.cacheHitRate * 100).toFixed(0) + '%' : '—',
    firstUsed: (r) => QB.esc(r.firstUsed),
    lastUsed: (r) => QB.esc(r.lastUsed),
  };

  /** @param {ModelTableRow | undefined} row */
  function renderSelectedModel(row) {
    const panel = document.getElementById('mod-selected');
    if (!panel) return;
    panel.hidden = !row;
    if (!row) return;
    _focusModel = row.model;
    panel.innerHTML = `<div class="qb-row"><h2>Selected model · ${QB.esc(QB.shortModelName(row.model, 'display'))}</h2><span class="qb-tag">${QB.esc(PROVIDER_LABELS[row.provider] || row.provider)}</span></div>
      <div class="mod-selected-grid">${COLUMNS.slice(SUMMARY_COUNT).map(([key, label]) => `<div><span class="muted">${label}</span><b>${fmt[key](row)}</b></div>`).join('')}</div>`;
  }

  const COLUMNS = /** @type {const} */ ([
    ['model', 'Model', 'txt'], ['inputTokens', 'Input', 'num'], ['outputTokens', 'Output', 'num'],
    ['cacheReadTokens', 'Cache R', 'num'], ['cacheCreationTokens', 'Cache C', 'num'],
    ['totalTokens', 'Total', 'num'], ['costUSD', 'Cost', 'num'], ['effPerMTok', '$/MTok', 'num'],
    ['score', 'Score', 'num'], ['scorePerDollar', 'Score/$', 'num'], ['sharePct', 'Share', 'num'],
    ['cacheHitRate', 'Cache hit', 'num'], ['firstUsed', 'First', 'num'], ['lastUsed', 'Last', 'num'],
  ]);

  /** @param {ModelTableRow[]} rows */
  function renderTable(rows) {
    const table = document.getElementById('mod-table');
    const toggle = document.getElementById('mod-all-columns');
    if (!table || !toggle) return;
    const cols = _fullTable ? COLUMNS : COLUMNS.slice(0, SUMMARY_COUNT);
    toggle.setAttribute('aria-pressed', String(_fullTable));
    toggle.textContent = _fullTable ? 'Summary columns' : `All ${COLUMNS.length} columns`;
    toggle.onclick = () => {
      _fullTable = !_fullTable;
      if (!_fullTable && !COLUMNS.slice(0, SUMMARY_COUNT).some(([key]) => key === _sortKey)) {
        _sortKey = 'costUSD';
        _sortDesc = true;
      }
      renderTable(rows);
    };

    rows.sort((a, b) => {
      const av = a[_sortKey], bv = b[_sortKey];
      if (av == null && bv == null) return 0;
      if (av == null) return 1;
      if (bv == null) return -1;
      const cmp = typeof av === 'string' ? av.localeCompare(String(bv)) : av - Number(bv);
      return _sortDesc ? -cmp : cmp;
    });

    const totals = rows.reduce((acc, r) => ({
      inputTokens: acc.inputTokens + r.inputTokens,
      outputTokens: acc.outputTokens + r.outputTokens,
      cacheReadTokens: acc.cacheReadTokens + r.cacheReadTokens,
      cacheCreationTokens: acc.cacheCreationTokens + r.cacheCreationTokens,
      totalTokens: acc.totalTokens + r.totalTokens,
      costUSD: acc.costUSD + r.costUSD,
    }), { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, totalTokens: 0, costUSD: 0 });

    const partial = rows.some(r => r.partialPricing);
    const totalCost = formatCost({ ...totals, partialPricing: partial });
    const totalRate = !partial && totals.totalTokens > 0 ? '$' + ((totals.costUSD / totals.totalTokens) * 1e6).toFixed(2) : '—';
    const totalRow = `<td class="txt">Total · ${rows.length} models</td>
      <td>${QB.fmtTokens(totals.inputTokens)}</td><td>${QB.fmtTokens(totals.outputTokens)}</td>
      <td>${QB.fmtTokens(totals.cacheReadTokens)}</td><td>${QB.fmtTokens(totals.cacheCreationTokens)}</td>
      <td>${QB.fmtTokens(totals.totalTokens)}</td><td>${totalCost}</td>
      ${_fullTable ? `<td>${totalRate}</td><td colspan="6"></td>` : ''}`;
    const selected = rows.find(row => row.model === _focusModel) || rows[0];
    renderSelectedModel(selected);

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
        button.closest('tr')?.classList.add('selected');
        renderSelectedModel(rows[index]);
      });
    });
    table.querySelectorAll('th').forEach((th, index) => th.addEventListener('click', () => {
      const [key] = cols[index];
      if (_sortKey === key) { _sortDesc = !_sortDesc; } else { _sortKey = key; _sortDesc = true; }
      renderTable(rows);
      table.querySelectorAll('th')[index]?.querySelector('button')?.focus({ preventScroll: true });
    }));
  }

  /** @type {Record<string, string>} */
  const PROVIDER_LABELS = { all: 'All providers', claude: 'Claude', codex: 'Codex', other: 'Other' };
  /** @type {Record<string, string>} */
  const COST_TYPE_COLORS = { input: '#8da6ff', output: '#ff9771', cacheRead: '#55d4be', cacheCreation: '#b79afa' };

  /** @param {Day[]} days */
  function renderProviderCosts(days) {
    const el = document.getElementById('mod-cost-section');
    if (!el) return;
    const providers = calc.providerCostBreakdown(days);
    if (providers.length > 1) providers.unshift(...calc.providerCostBreakdown(days.map(day => ({ ...day, provider: 'all' }))));
    const withData = providers.filter((p) => p.totalTokens > 0);
    if (withData.length === 0) { el.hidden = true; el.innerHTML = ''; return; }
    el.hidden = false;
    el.className = 'qb-panel';

    /** @param {number} v @param {boolean} [partial] */
    const fmtUSD = (v, partial) => partial && !v ? '—' : '$' + v.toFixed(2);
    /** @param {number | null} v */
    const fmtRate = (v) => v != null ? '$' + v.toFixed(2) : '—';

    const blocks = withData.map((p) => {
      const name = QB.esc(PROVIDER_LABELS[p.provider] || p.provider);
      const bodyRows = p.rows.map((r) => `
        <tr>
          <td class="mod-cost-type"><span class="mod-cost-tdot" style="background:${COST_TYPE_COLORS[r.key] || '#475460'}"></span>${QB.esc(r.label)}</td>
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
      if (!(button instanceof HTMLElement)) continue;
      button.addEventListener('click', () => {
        for (const item of el.querySelectorAll('[data-cost-mode]')) {
          item.classList.toggle('active', item === button);
          item.setAttribute('aria-pressed', String(item === button));
        }
        for (const panel of el.querySelectorAll('[data-cost]')) {
          if (panel instanceof HTMLElement) panel.hidden = panel.dataset.cost !== button.dataset.costMode;
        }
      });
    }
  }

  const TOKEN_TYPE_META = /** @type {const} */ ([
    ['cacheRead', 'Cache read'], ['input', 'Input'], ['output', 'Output'], ['cacheCreation', 'Cache write'],
  ]);

  /** @param {Day[]} days */
  function renderTokenTypes(days) {
    const el = document.getElementById('mod-tt-section');
    if (!el) return;
    const b = calc.tokenTypeBreakdown(days);
    el.className = 'qb-panel';
    if (!b.total) { el.innerHTML = '<div class="empty">No tokens in this period.</div>'; return; }
    el.innerHTML = `
      <div class="qb-row"><h2>Token types</h2><span class="muted">${QB.fmtTokens(b.total)} tokens</span></div>
      <div class="mod-tt-grid">
        ${TOKEN_TYPE_META.map(([key, name]) => `
          <div class="mod-tt-tile" style="--prov:${COST_TYPE_COLORS[key]}">
            <span><i class="model-dot"></i>${name}</span>
            <div class="qb-row"><b>${QB.fmtTokens(b[key])}</b><span class="muted">${b[`${key}Pct`].toFixed(2)}%</span></div>
            <div class="an-track"><i style="width:${b[`${key}Pct`]}%"></i></div>
          </div>`).join('')}
      </div>`;
  }

  return {
    renderTable,
    renderBreakdowns(days) {
      renderProviderCosts(days);
      renderTokenTypes(days);
    },
  };
};
