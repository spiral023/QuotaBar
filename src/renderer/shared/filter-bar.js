'use strict';

// Range, provider and resolution controls shared by Analytics, Models and History.
// Changes in the date dialog are drafts until Apply, then produce one update.
(function () {
  window.QB = window.QB || {};
  const presets = [
    ['7d', 'Last 7 days'], ['30d', 'Last 30 days'], ['week', 'This week'],
    ['month', 'This month'], ['year', 'This year'], ['all', 'All time'],
  ];
  const resolutions = [['hourly', 'Hour'], ['daily', 'Day'], ['weekly', 'Week'], ['monthly', 'Month']];
  const providers = [['all', 'All'], ['claude', 'Claude'], ['codex', 'Codex']];
  const providerName = key => key === 'all' ? 'All providers' : key === 'claude' ? 'Claude' : 'Codex';
  const providerId = prefix => prefix === 'an' ? 'an-provider-pills' : prefix + '-prov-pills';
  const chevron = '<i class="qb-chevron down"></i>';
  const reloadIcon = '<svg width="15" height="15" viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.25" fill="none" stroke-linecap="round"><path d="M2.5 6a5.8 5.8 0 0 1 11-1M13.5 2v3.5H10M13.5 10a5.8 5.8 0 0 1-11 1M2.5 14v-3.5H6"/></svg>';
  const calendar = '<svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" stroke-width="1.2" fill="none" stroke-linecap="round"><rect x="2" y="3" width="12" height="11" rx="1.4"/><path d="M5 1v4m6-4v4M2 7h12"/></svg>';

  function rangeLabel(from, to) {
    if (!from || !to) return 'Date range';
    const a = new Date(from + 'T12:00:00'), b = new Date(to + 'T12:00:00');
    if (!Number.isFinite(+a) || !Number.isFinite(+b) || a > b) return 'Date range';
    return new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'short', day: 'numeric' }).formatRange(a, b);
  }

  function buttons(key, choices, active) {
    return choices.map(([id, name]) =>
      `<button type="button" class="hr-seg-btn${id === active ? ' active' : ''}" aria-pressed="${id === active}" data-${key}="${id}">${name}</button>`).join('');
  }

  function html({ prefix, title, sections, from, to, preset, provider, agg, showEmpty, reload }) {
    const gaps = typeof showEmpty === 'boolean';
    return `<div class="view-head filter-head">
      <h1>${title}</h1>
      ${prefix === 'mod' ? `<div id="mod-load-status" class="muted" role="status" hidden>${reloadIcon}<span></span></div>` : ''}
      <div class="filter-actions">
        <details class="filter-provider" id="${prefix}-provider">
          <summary class="qb-btn"><span id="${prefix}-provider-label">${providerName(provider)}</span>${chevron}</summary>
          <div class="provider-list" id="${providerId(prefix)}" role="group" aria-label="Provider">${buttons('prov', providers, provider)}</div>
        </details>
        <button class="qb-btn" id="${prefix}-range" aria-haspopup="dialog">${calendar}<span id="${prefix}-range-label">${rangeLabel(from, to)}</span>${chevron}</button>
        ${prefix === 'hr' ? '<select class="qb-field" id="hr-export" aria-label="Export current report"><option value="">Export</option><option value="csv">CSV</option><option value="json">JSON</option><option value="csv-tokens">CSV · No costs</option><option value="json-tokens">JSON · No costs</option></select>' : ''}
        ${reload ? `<button id="${prefix}-load-btn" class="qb-btn hr-reload" aria-label="Reload" data-tip="Reload">${reloadIcon}</button>` : ''}
      </div>
    </div>
    <div class="qb-toolbar filter-toolbar">
      ${sections.nav()}
      <div class="filter-actions">
        <div class="qb-segment" id="${prefix}-agg-pills" role="group" aria-label="Resolution">${buttons('agg', resolutions, agg)}</div>
        ${gaps ? `<button class="qb-btn hr-tgl${showEmpty ? ' active' : ''}" id="${prefix}-empty-toggle" data-tip="Show empty time units" aria-pressed="${showEmpty}">Show gaps</button>` : ''}
      </div>
    </div>
    <dialog class="qb-dialog filter-dialog" id="${prefix}-dialog" aria-labelledby="${prefix}-dialog-title">
      <div class="qb-row"><h2 id="${prefix}-dialog-title">Date range</h2><button class="dialog-close" aria-label="Close">×</button></div>
      <div class="preset-grid">${buttons('preset', presets, preset)}</div>
      <div class="filter-dates">
        <label>From<input type="date" id="${prefix}-from" required value="${QB.esc(from)}" class="qb-field"></label>
        <label>To<input type="date" id="${prefix}-to" required value="${QB.esc(to)}" class="qb-field"></label>
      </div>
      <div class="filter-option qb-row">Provider<div class="qb-segment">${buttons('provider', providers, provider)}</div></div>
      <div class="filter-option qb-row">Resolution<div class="qb-segment">${buttons('resolution', resolutions, agg)}</div></div>
      ${gaps ? `<label class="filter-option qb-row">Show empty time units<input type="checkbox" class="qb-switch" id="${prefix}-gaps" ${showEmpty ? 'checked' : ''}></label>` : ''}
      <div class="filter-error" role="alert"></div>
      <div class="qb-row dialog-actions"><span class="muted">Local time</span><button class="qb-btn dialog-cancel">Cancel</button>
        <button class="qb-btn primary" id="${prefix}-apply">Apply filters</button></div>
    </dialog>`;
  }

  function bind({ prefix, initial, minDate, onChange, rangeForPreset }) {
    const get = name => document.getElementById(prefix + '-' + name);
    const dialog = get('dialog');
    const menu = get('provider');
    const state = { ...initial };
    let draft;
    const mark = (el, active) => {
      el.classList.toggle('active', active);
      el.setAttribute('aria-pressed', String(active));
    };
    function sync() {
      get('range-label').textContent = rangeLabel(state.from, state.to);
      get('provider-label').textContent = providerName(state.provider);
      menu.querySelectorAll('[data-prov]').forEach(b => mark(b, b.dataset.prov === state.provider));
      get('agg-pills').querySelectorAll('[data-agg]').forEach(b => mark(b, b.dataset.agg === state.agg));
      if (get('empty-toggle')) mark(get('empty-toggle'), state.showEmpty);
    }
    function apply(change) {
      const previous = { ...state };
      Object.assign(state, change);
      sync();
      onChange({ ...state }, previous);
    }
    for (const [container, key, field] of [[menu, 'prov', 'provider'], [get('agg-pills'), 'agg', 'agg']]) {
      for (const btn of container.querySelectorAll(`[data-${key}]`)) {
        btn.addEventListener('click', () => {
          if (container === menu) {
            menu.open = false;
            menu.querySelector('summary').focus();
          }
          if (state[field] !== btn.dataset[key]) apply({ [field]: btn.dataset[key] });
        });
      }
    }
    menu.addEventListener('focusout', event => {
      if (!menu.contains(event.relatedTarget)) menu.open = false;
    });
    menu.addEventListener('keydown', event => {
      if (event.key === 'Escape') { menu.open = false; menu.querySelector('summary').focus(); }
    });
    get('empty-toggle')?.addEventListener('click', () => apply({ showEmpty: !state.showEmpty }));

    function syncDraft() {
      get('from').value = draft.from;
      get('to').value = draft.to;
      if (get('gaps')) get('gaps').checked = draft.showEmpty;
      for (const [key, value] of [['preset', draft.preset], ['provider', draft.provider], ['resolution', draft.agg]]) {
        dialog.querySelectorAll(`[data-${key}]`).forEach(b => mark(b, b.dataset[key] === value));
      }
      dialog.querySelector('.filter-error').textContent = '';
    }
    const open = get('range');
    open.addEventListener('click', () => {
      window.QB.portalTip?.hide();
      draft = { ...state };
      syncDraft();
      dialog.showModal();
    });
    dialog.querySelectorAll('.dialog-close, .dialog-cancel').forEach(button => button.addEventListener('click', () => dialog.close()));
    dialog.addEventListener('close', () => {
      get('from').value = state.from;
      get('to').value = state.to;
    });
    dialog.querySelectorAll('[data-preset]').forEach(b => b.addEventListener('click', () => {
      const preset = b.dataset.preset;
      Object.assign(draft, { preset }, rangeForPreset?.(preset) ?? QB.presetRange(preset, minDate?.()));
      syncDraft();
    }));
    for (const [key, field] of [['provider', 'provider'], ['resolution', 'agg']]) {
      dialog.querySelectorAll(`[data-${key}]`).forEach(b => b.addEventListener('click', () => {
        draft[field] = b.dataset[key];
        syncDraft();
      }));
    }
    get('gaps')?.addEventListener('change', () => { draft.showEmpty = get('gaps').checked; });
    for (const field of ['from', 'to']) {
      get(field).addEventListener('change', () => {
        const dates = { preset: null, from: get('from').value, to: get('to').value };
        if (!dialog.open) { apply(dates); return; }
        Object.assign(draft, dates);
        syncDraft();
      });
    }
    get('apply').addEventListener('click', () => {
      const from = get('from').value, to = get('to').value;
      if (!from || !to || from > to) {
        dialog.querySelector('.filter-error').textContent = 'Choose a valid date range. The start must be on or before the end.';
        return;
      }
      dialog.close();
      apply({ ...draft, from, to });
    });
    window.QB.portalTip?.bindDataTips(open.closest('.view'), '.hr-reload[data-tip], .hr-tgl[data-tip]');
    return apply;
  }

  window.QB.filterBar = { html, bind };
})();
