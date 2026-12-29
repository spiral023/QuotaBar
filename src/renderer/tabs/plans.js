/* global QB */
'use strict';
window.QB = window.QB || {};

(function () {

let _plans = [];
let _fxEstimated = false;
let _editing = null; // transient editor draft (carries _mode/_fromId) or null
let _rate = null;
let _saving = false;
let _loadId = 0;

const PROVIDERS = [
  { id: 'claude', label: 'Claude' },
  { id: 'codex', label: 'Codex' },
];
const NAME_SUGGESTIONS = ['Pro', 'Max', 'Max 20×', 'Team'];

QB.renderPlans = async function renderPlans() {
  const c = document.getElementById('plans-content');
  if (!c || _editing || _saving) return;
  const id = ++_loadId;
  try {
    const [plans, fx] = await Promise.all([
      QB.ipc.invoke('plans:get'),
      QB.ipc.invoke('fx:status').catch(() => ({ estimated: false })),
    ]);
    if (id !== _loadId || _editing || _saving) return;
    _rate = fx?.rate;
    _plans = Array.isArray(plans) ? plans : [];
    _fxEstimated = !!(fx && fx.estimated);
    _renderUI();
  } catch (e) {
    if (id !== _loadId || _editing || _saving) return;
    c.innerHTML = '<div class="empty"><span>Failed to load</span></div>';
  }
};

function _uid() { return 'p_' + Math.random().toString(36).slice(2, 10); }

// First day of local provider usage, independent of the selected report filters.
async function _firstUsageDate(provider) {
  try {
    const report = await QB.ipc.invoke('reports:get', {
      source: 'backfill', type: 'daily', provider,
      order: 'asc', timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, breakdown: false,
    });
    return report?.rows?.[0]?.bucket ?? null;
  } catch {
    return null;
  }
}

async function _save(plans) {
  _loadId++;
  // Strip any transient editor fields — only the 7 PlanPeriod fields persist.
  const clean = plans.map((p) => ({
    id: p.id,
    provider: p.provider,
    name: p.name,
    amount: p.amount,
    currency: p.currency,
    startsAt: p.startsAt,
    endsAt: p.endsAt,
  }));
  await QB.ipc.invoke('plans:save', clean);
  _plans = clean;
  QB.clearAnalyticsCache?.();
  QB.invalidateHistoryPlans?.();
  QB.refreshPlanCosts?.();
}

function _isActive(p) {
  const now = Date.now();
  return new Date(p.startsAt).getTime() <= now
    && (!p.endsAt || new Date(p.endsAt).getTime() > now);
}

function _fmtAmount(p) {
  const sym = p.currency === 'EUR' ? '€' : '$';
  return `${sym}${Number(p.amount).toFixed(2)}`;
}

function _fmtDate(s) {
  if (!s) return '';
  return new Date(s).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' });
}

// `datetime-local` inputs show and return local wall-clock time without a zone.
// Stored plans are UTC ISO strings, so slicing them would display UTC and the
// submit path would re-read it as local time, shifting the plan on every save.
function _toLocalInputValue(value) {
  if (!value) return '';
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const p = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

function _nowLocalIso() {
  return _toLocalInputValue(new Date());
}

/* ── Rendering ─────────────────────────────────────────────── */

function _rowHtml(p) {
  const active = _isActive(p);
  const id = QB.esc(p.id);
  return `
    <div class="pl-row${active ? ' is-active' : ''}">
      <div class="qb-row">
        <h3>${QB.esc(p.name)}</h3>
        ${active ? '<span class="qb-tag good">Active</span>' : ''}
        <strong class="pl-row-amt">${_fmtAmount(p)}</strong>
      </div>
      <div class="muted pl-row-range">${_fmtDate(p.startsAt)} – ${p.endsAt ? _fmtDate(p.endsAt) : 'ongoing'}</div>
      <div class="qb-row pl-row-actions">
        <button class="qb-btn" data-act="edit" data-id="${id}">Edit</button>
        ${active ? `<button class="qb-btn" data-act="change" data-id="${id}">Change price from…</button>` : ''}
        <button class="pl-danger" data-act="del" data-id="${id}">Delete</button>
      </div>
    </div>`;
}

function _cardHtml(prov) {
  const list = _plans.filter(p => p.provider === prov.id).sort((a,b) => b.startsAt.localeCompare(a.startsAt));
  const active = list.filter(_isActive);
  const scheduled = list.filter(p => Date.parse(p.startsAt) > Date.now());
  const previous = list.filter(p => !active.includes(p) && !scheduled.includes(p));
  return `
    <section class="qb-panel pl-card">
      <header class="qb-row">
        ${QB.providerIconHtml(prov.id)}
        <h2>${prov.label}</h2>
        <button class="qb-btn" data-act="add" data-prov="${prov.id}">+ Add plan</button>
      </header>
      ${active.length ? active.map(_rowHtml).join('') :
        `<div class="pl-empty muted">No active subscription for ${prov.label}.</div>`}
      ${scheduled.length ? `<h2>Scheduled plans</h2>${scheduled.map(_rowHtml).join('')}` : ''}
      ${previous.length ? `<div class="qb-row"><h2>Previous plans</h2><span class="muted">${previous.length} ended</span></div>
        ${previous.map(_rowHtml).join('')}` : ''}
    </section>`;
}

function _renderUI() {
  const c = document.getElementById('plans-content');
  if (!c) return;
  const hasEur = _plans.some(p => p.currency === 'EUR');
  const estimated = hasEur && (_fxEstimated || _rate?.estimated);
  c.innerHTML = `
    <div class="view-head">
      <h1>Plans</h1>
      <span class="qb-row muted" data-tip="Plan prices are monthly. ROI and API costs are shown in USD." tabindex="0">
        <span class="info-icon">i</span>Monthly prices · ${hasEur ? 'USD / EUR' : 'USD'}
      </span>
    </div>
    <div class="qb-pair">${PROVIDERS.map(_cardHtml).join('')}</div>
    <div class="qb-notice pl-fx-note${estimated ? ' warn' : ''}">
      ROI uses the price in effect on each day.${estimated
        ? ' Some EUR amounts use estimated exchange rates.'
        : hasEur ? ' EUR prices are converted to USD using daily exchange rates.' : ''}
    </div>
    <div id="pl-error" class="qb-notice error" role="alert" hidden></div>`;
  QB.portalTip.bindDataTips(c, '[data-tip]');
  c.querySelectorAll('[data-act]').forEach(btn =>
    btn.addEventListener('click', () => _onAction(btn.dataset)));
}

/* ── Actions ───────────────────────────────────────────────── */

async function _onAction(ds) {
  if (_saving) return;
  if (ds.act === 'add') {
    _editing = {
      id: _uid(), provider: ds.prov, name: '', amount: '',
      currency: 'USD', startsAt: _nowLocalIso(), endsAt: null, _mode: 'add',
    };
  } else if (ds.act === 'edit') {
    const o = _plans.find((p) => p.id === ds.id);
    if (!o) return;
    _editing = { ...o, _mode: 'edit' };
  } else if (ds.act === 'change') {
    const o = _plans.find((p) => p.id === ds.id);
    if (!o) return;
    _editing = {
      id: _uid(), provider: o.provider, name: o.name, amount: o.amount,
      currency: o.currency, startsAt: _nowLocalIso(), endsAt: o.endsAt,
      _mode: 'change', _fromId: o.id,
    };
  } else if (ds.act === 'del') {
    if (!confirm('Delete this subscription?')) return;
    _saving = true;
    try {
      await _save(_plans.filter(p => p.id !== ds.id));
      _renderUI();
    } catch {
      const error = document.getElementById('pl-error');
      error.textContent = 'Could not delete the plan. Try again.';
      error.hidden = false;
    } finally { _saving = false; }
    return;
  }
  _renderEditor();
}

/* ── Editor modal ──────────────────────────────────────────── */

function _closeEditor() {
  if (_saving) return;
  _editing = null;
  const dialog = document.querySelector('#plans-content dialog');
  dialog?.close();
  dialog?.remove();
}

function _renderEditor() {
  const e = _editing;
  const prov = PROVIDERS.find(p => p.id === e.provider);
  const title = `${{ edit: 'Edit', change: 'Change', add: 'Add' }[e._mode]} ${prov.label} plan`;
  const names = prov.id === 'codex' ? ['Plus', ...NAME_SUGGESTIONS] : NAME_SUGGESTIONS;
  const wrap = document.createElement('dialog');
  wrap.className = 'qb-dialog pl-dialog';
  wrap.setAttribute('aria-labelledby', 'pl-title');
  wrap.innerHTML = `
    <header class="qb-row">
      ${QB.providerIconHtml(prov.id)}<h2 id="pl-title">${title}</h2>
      <button class="dialog-close" id="pl-close" aria-label="Close">×</button>
    </header>
    <div class="qb-notice">${e._mode === 'change'
      ? `The current ${QB.esc(e.name)} plan ends when the new price takes effect.`
      : `Select a start date or use the first recorded day of ${prov.label} activity.`}</div>
    <label class="pl-f">Plan name
      <input id="pl-name" class="qb-field" list="pl-name-sugg" autocomplete="off" autofocus
             value="${QB.esc(e.name)}" placeholder="e.g. ${names[0]}">
      <datalist id="pl-name-sugg">${names.map(s => `<option value="${s}"></option>`).join('')}</datalist>
    </label>
    <div class="pl-chips">${names.map(s =>
      `<button class="qb-tag pl-chip" data-name="${s}">${s}</button>`).join('')}</div>

    <div class="pl-f">
      <label for="pl-amount">Monthly price</label>
      <div class="qb-row">
        <input id="pl-amount" class="qb-field" type="number" min="0" step="0.01"
          inputmode="decimal" value="${QB.esc(e.amount)}" placeholder="0.00">
        <div class="qb-segment" role="group" aria-label="Currency">
          ${['USD','EUR'].map(unit => `<button class="pl-cur-btn" data-cur="${unit}">${unit}</button>`).join('')}
        </div>
      </div>
      <span class="muted" id="pl-fx-preview"></span>
    </div>
    <div class="pl-f-grid">
      <div class="pl-f">
        <label for="pl-start">Start · Local time</label>
        <input id="pl-start" class="qb-field" type="datetime-local" value="${_toLocalInputValue(e.startsAt)}" aria-describedby="pl-start-error">
        <span id="pl-start-error" role="alert" hidden></span>
      </div>
      <label class="pl-f">End · Optional
        <span class="pl-end-wrap">
          <input id="pl-end" class="qb-field" type="datetime-local" value="${_toLocalInputValue(e.endsAt)}">
          <span class="pl-ongoing" aria-hidden="true">Ongoing</span>
        </span>
      </label>
    </div>
    ${e._mode === 'change' ? '' : `<button class="qb-link" id="pl-start-begin" aria-label="Use first recorded day for ${prov.label}">Since start</button>`}
    <div id="pl-err" class="qb-notice error" role="alert" hidden></div>
    <div class="qb-row dialog-actions">
      <button class="qb-btn" id="pl-cancel">Cancel</button>
      <button class="qb-btn primary" id="pl-ok">Save plan</button>
    </div>`;
  document.getElementById('plans-content').appendChild(wrap);
  const $ = id => wrap.querySelector('#' + id);
  let currency = e.currency;

  function updatePreview() {
    const amt = parseFloat($('pl-amount').value);
    const prev = $('pl-fx-preview');
    prev.hidden = currency !== 'EUR' || !(amt > 0);
    prev.textContent = _rate?.value > 0
      ? `Estimated USD equivalent · $${(amt * _rate.value).toFixed(2)} per month`
      : 'Converted to USD using the daily exchange rate.';
    wrap.querySelectorAll('.pl-cur-btn').forEach(button => {
      button.classList.toggle('active', button.dataset.cur === currency);
      button.setAttribute('aria-pressed', String(button.dataset.cur === currency));
    });
    wrap.querySelectorAll('.pl-chip').forEach(button => {
      button.classList.toggle('good', button.dataset.name === $('pl-name').value);
    });
  }

  wrap.querySelectorAll('.pl-cur-btn').forEach(b => b.addEventListener('click', () => {
    currency = b.dataset.cur;
    updatePreview();
  }));
  wrap.querySelectorAll('.pl-chip').forEach(b => b.addEventListener('click', () => {
    $('pl-name').value = b.dataset.name;
    $('pl-name').focus();
    updatePreview();
  }));
  const end = $('pl-end');
  const updateEnd = () => end.classList.toggle('empty-end', !end.value && !end.validity.badInput);
  end.addEventListener('input', updateEnd);
  updateEnd();
  $('pl-name').addEventListener('input', updatePreview);
  $('pl-amount').addEventListener('input', updatePreview);
  updatePreview();

  const beginBtn = $('pl-start-begin');
  const start = $('pl-start');
  start.addEventListener('input', () => {
    if (!start.value && !start.hasAttribute('aria-invalid')) return;
    _validateStart(start);
  });
  beginBtn?.addEventListener('click', async () => {
    const original = beginBtn.textContent;
    beginBtn.disabled = true;
    beginBtn.textContent = '…';
    const first = await _firstUsageDate(e.provider);
    if (!wrap.isConnected) return;
    if (first) {
      start.value = first + 'T00:00';
      _validateStart(start);
      beginBtn.textContent = original;
    } else {
      beginBtn.textContent = 'No data';
      setTimeout(() => { beginBtn.textContent = original; }, 1800);
    }
    beginBtn.disabled = false;
  });
  $('pl-close').addEventListener('click', _closeEditor);
  $('pl-cancel').addEventListener('click', _closeEditor);
  $('pl-ok').addEventListener('click', () => _submitEditor(currency));
  wrap.addEventListener('mousedown', ev => {
    const box = wrap.getBoundingClientRect();
    if (ev.target === wrap && (ev.clientY < box.top || ev.clientY > box.bottom || ev.clientX < box.left || ev.clientX > box.right)) _closeEditor();
  });
  wrap.addEventListener('cancel', ev => { ev.preventDefault(); _closeEditor(); });
  wrap.showModal();
}

function _validateStart(input) {
  let message = '';
  const current = _editing._mode === 'change' && _plans.find(p => p.id === _editing._fromId);
  const time = Date.parse(input.value);
  if (!Number.isFinite(time)) {
    message = 'Please enter a start date.';
  } else if (current) {
    // The local editor accepts whole minutes. The previous start itself is excluded.
    const first = (Math.floor(Date.parse(current.startsAt) / 60000) + 1) * 60000;
    const display = date => new Intl.DateTimeFormat('en-GB', {
      day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    }).format(date);
    if (time < first) {
      message = 'Earliest start: ' + display(first);
    } else if (current.endsAt && time >= Date.parse(current.endsAt)) {
      message = 'Start before ' + display(Date.parse(current.endsAt)) + '.';
    }
  }
  const error = document.getElementById('pl-start-error');
  error.textContent = message;
  error.hidden = !message;
  if (message) input.setAttribute('aria-invalid', 'true');
  else input.removeAttribute('aria-invalid');
  return !message;
}

async function _submitEditor(currency) {
  const name = document.getElementById('pl-name').value.trim();
  const amount = parseFloat(document.getElementById('pl-amount').value);
  const start = document.getElementById('pl-start');
  const startsAt = start.value;
  const endVal = document.getElementById('pl-end').value;
  const err = document.getElementById('pl-err');

  const showErr = (msg) => {
    err.textContent = msg;
    err.hidden = false;
  };

  if (!name) return showErr('Please enter a name.');
  if (!Number.isFinite(amount) || amount < 0) return showErr('Amount must be 0 or greater.');
  err.hidden = true;
  if (!_validateStart(start)) {
    start.focus();
    return;
  }
  if (document.getElementById('pl-end').validity.badInput) return showErr('Enter a complete end date or clear it.');
  // Keep precision and the original UTC offset when only another field was edited.
  const instant = (local, previous) => previous && local === _toLocalInputValue(previous)
    ? previous : new Date(local).toISOString();
  const endsAt = endVal ? instant(endVal, _editing.endsAt) : null;
  const rec = {
    id: _editing.id,
    provider: _editing.provider,
    name,
    amount,
    currency,
    startsAt: instant(startsAt, _editing._mode === 'edit' ? _editing.startsAt : null),
    endsAt,
  };

  if (endsAt && Date.parse(endsAt) <= Date.parse(rec.startsAt)) return showErr('End must be after start.');

  let plans = _editing._mode === 'edit'
    ? _plans.map(p => p.id === rec.id ? rec : p)
    : [..._plans, rec];
  if (_editing._mode === 'change') {
    const current = _plans.find(p => p.id === _editing._fromId);
    plans = plans.map(p => p.id === current.id ? { ...p, endsAt: rec.startsAt } : p);
  }
  const ok = document.getElementById('pl-ok');
  _saving = ok.disabled = true;
  try {
    await _save(plans);
  } catch {
    return showErr('Could not save your plan. Try again.');
  } finally { _saving = ok.disabled = false; }
  _closeEditor();
  _renderUI();
}

})();
