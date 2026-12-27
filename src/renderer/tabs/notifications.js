/* Notification rules and history */

window.QB = window.QB || {};

// Wrapped in an IIFE so top-level const/let/function names (SEV_COLOR,
// RULE_GROUPS, initialSnapshot, ...) do not collide with other tab scripts in
// the shared global scope.
(function () {

// Severity to accent color, derived from notificationEngine.ts.
const SEV_COLOR = {
  critical: 'var(--red)',
  warning:  'var(--orange)',
  watch:    'var(--yellow)',
  info:     'var(--t300)',
};
const sevColor = sev => SEV_COLOR[sev] ?? 'var(--t300)';

// Rule definitions, including severity for the accent bar.
const RULE_GROUPS = [
  {
    label: 'Quota window',
    rules: [
      { id: 'confirmedReset',  sev: 'info',     label: 'Confirmed reset',    tooltip: 'Quota was reset at the expected time – a new cycle has started.' },
      { id: 'unexpectedReset', sev: 'watch',    label: 'Unexpected reset',   tooltip: 'A reset outside the normal cycle was detected, e.g. after a plan change.' },
      { id: 'resetSoon',       sev: 'info',     label: 'Reset soon',         tooltip: 'Quota will reset soon.',
        extras: [{ key: 'minutesBeforeReset', label: 'Min. before reset', type: 'number', min: 1, max: 120 }] },
      { id: 'resetCreditExpiry', sev: 'watch', label: 'Reset credit expiring', tooltip: 'Remind me once per upcoming expiry within 72 hours. Requires reset credit tracking in Settings.' },
      { id: 'highUsage',       sev: 'warning',  label: 'High usage',         tooltip: 'A high usage threshold has been exceeded.',
        extras: [{ key: 'thresholdPercent', label: 'Threshold %', type: 'number', min: 50, max: 99 }] },
      { id: 'criticalUsage',   sev: 'critical', label: 'Critical usage',     tooltip: 'Critical threshold reached – quota will be exhausted soon.',
        extras: [{ key: 'thresholdPercent', label: 'Threshold %', type: 'number', min: 50, max: 99 }] },
    ],
  },
  {
    label: 'Pace & forecast',
    rules: [
      { id: 'projectedDepletion', sev: 'warning', label: 'Depletion before reset', tooltip: 'At the current pace, the quota will run out before the next reset.' },
      { id: 'farAhead',           sev: 'watch',   label: 'Much too fast',          tooltip: 'Consumption rate is significantly above the planned daily average.',
        extras: [{ key: 'minDeltaPercent', label: 'Min. delta %', type: 'number', min: 5, max: 50 }] },
      { id: 'farBehind',          sev: 'info',    label: 'Much too slow',          tooltip: 'Significantly less usage than possible. Plenty of quota remaining.',
        extras: [{ key: 'minDeltaPercent', label: 'Min. delta %', type: 'number', min: 5, max: 50 }] },
    ],
  },
  {
    // Pending rules remain read-only until their detectors are available.
    label: 'Historical usage',
    rules: [
      { id: 'freshQuotaWorkWindow',     sev: 'info',    label: 'Fresh quota (work hours)',  pending: true, tooltip: 'A fresh work window is available after a reset.' },
      { id: 'quotaIdleAfterReset',      sev: 'info',    label: 'Quota idle',                pending: true, tooltip: 'Quota was reset but no activity detected.' },
      { id: 'weeklyReserveOpportunity', sev: 'info',    label: 'Weekly reserve',            pending: true, tooltip: 'Weekly remaining budget can still be used before the cycle ends.' },
      { id: 'rolling5hOutputSpike',     sev: 'watch',   label: 'Output token spike (5h)',   pending: true, tooltip: 'Unusually high output token surge in the rolling 5h window.' },
      { id: 'rolling5hProxyLimit',      sev: 'warning', label: 'Proxy limit (5h)',          pending: true, tooltip: 'Output token proxy threshold reached in the 5h window.' },
      { id: 'burnRateSpike',            sev: 'warning', label: 'Session token spike', tooltip: 'Total tokens per minute over 5 minutes vs. the previous 15. Requires sustained activity and at least 25,000 recent tokens including cache.',
        extras: [{ key: 'factor', label: 'Rate multiplier', min: 1.1, max: 100, step: 0.1 }] },
    ],
  },
  {
    label: 'Cost efficiency',
    rules: [
      { id: 'missingPlan',       sev: 'info',    label: 'Missing plan',             tooltip: 'Local provider usage data exists, but no active subscription plan is configured for ROI calculation.' },
      { id: 'cacheHitDrop',        sev: 'watch',   label: 'Cache hit rate dropped', tooltip: 'Cache hits fall below the provider threshold and drop by at least 5 percentage points. Last 5 minutes vs. previous 15.',
        extras: [{ key: 'claudeThresholdPercent', label: 'Claude %', min: 1, max: 100 },
          { key: 'codexThresholdPercent', label: 'Codex %', min: 1, max: 100 }] },
      { id: 'expensiveModelShare', sev: 'watch',   label: 'Expensive models (spike)', pending: true, tooltip: 'Sudden spike in expensive model usage (e.g. Opus).' },
      { id: 'roiMilestone',        sev: 'info',    label: 'ROI milestone',            pending: true, tooltip: 'An ROI milestone was reached based on usage patterns.' },
    ],
  },
  {
    label: 'Data quality',
    rules: [
      { id: 'providerDataHealth', sev: 'watch', label: 'Data stale / restored', tooltip: 'API data has not been updated for a while or is available again.',
        extras: [{ key: 'staleMinutes', label: 'Minutes until alert', type: 'number', min: 1, max: 60 }] },
    ],
  },
];

const ALL_RULES = RULE_GROUPS.flatMap(g => g.rules);
// Only implemented rules count toward the "X of N active" status; pending
// (Phase 3) rules are shown as disabled and cannot be enabled.
const RULE_COUNT = ALL_RULES.filter(r => !r.pending).length;

let initialSnapshot = '';
let lastFiredText = '';
let groupIndex = 0;
let savedRules = {};
let loadId = 0;
let dirty = false;
let saving = false;
let currentView = 'rules';

QB.renderNotifications = async function (section, discard = false) {
  const wrap = document.getElementById('notifications-content');
  if (!wrap) return;
  if (section === 'activity') {
    groupIndex = RULE_GROUPS.findIndex(group => group.rules.some(rule => rule.id === 'burnRateSpike'));
    currentView = 'rules';
    if (dirty || saving) selectGroup(wrap, groupIndex);
  }
  if (section === 'history' || section === 'rules') currentView = section;
  if (!discard && (dirty || saving)) {
    selectView(wrap, currentView);
    void loadNotificationHistory(wrap);
    return;
  }
  const id = ++loadId;
  let settings;
  if (!discard) wrap.innerHTML = '<div class="empty"><div class="spinner"></div><span>Loading…</span></div>';
  try {
    settings = await QB.ipc.invoke('settings:get');
  } catch {
    if (loadId !== id) return;
    if (discard) wrap.querySelector('#notif-savebar-text').textContent = 'Could not reload settings.';
    else wrap.innerHTML = '<div class="empty"><span>Failed to load settings.</span></div>';
    return;
  }
  if (loadId !== id) return;
  const ns = settings.notifications ?? {};
  savedRules = ns.rules ?? {};
  lastFiredText = '';
  wrap.innerHTML = buildNotificationsHTML(ns);
  bindNotificationsEvents(wrap);
  selectGroup(wrap, groupIndex);
  selectView(wrap, currentView);
  initialSnapshot = JSON.stringify(collectPayload(wrap));
  refreshCounts(wrap);
  updateSaveBar(wrap);
  void loadNotificationHistory(wrap);
};

function toggle(id, checked, name, extra = '') {
  return `<input type="checkbox" class="qb-switch ${id ? '' : 'notif-rule-toggle'}" ${id ? `id="${id}"` : ''}
    aria-label="${name}" ${checked ? 'checked' : ''} ${extra}>`;
}

function buildNotificationsHTML(ns) {
  const labels = ['Global settings', ...RULE_GROUPS.map(g => g.label)];
  return `
    <div class="view-head notif-head">
      <h1>Alerts</h1>
      <label class="qb-row notif-master-wrap"><span>Enable alerts</span>${toggle('notif-master', ns.enabled, 'Enable alerts')}</label>
      <div class="qb-segment notif-segment" role="group" aria-label="Notification views">
        <button class="notif-seg-btn" data-seg="rules">Rules</button>
        <button class="notif-seg-btn" data-seg="history">History</button>
      </div>
      <span class="muted" id="notif-status-sub"></span>
    </div>

    <div class="notif-view" data-view="rules">
      <nav class="qb-panel notif-rail" aria-label="Rule categories">
        ${labels.map((label, i) => `<button class="qb-row" data-category="${i-1}">
          ${label}<span class="notif-group-count"></span><i class="qb-chevron"></i>
        </button>`).join('')}
        <div class="muted">Changes apply after saving.</div>
        <div id="notif-count" class="muted"></div>
      </nav>
      <div class="qb-panel notif-config">
        <select id="notif-category" class="qb-field" aria-label="Rule category">
          ${labels.map((label, i) => `<option value="${i-1}">${label}</option>`).join('')}
        </select>
        ${buildGlobalPanel(ns)}
        ${RULE_GROUPS.map(buildRuleGroup).join('')}
      </div>
    </div>
    <section class="notif-view qb-panel" data-view="history" hidden>
      <div class="qb-row"><h2>Notification history</h2><span class="muted" id="notif-seg-history"></span></div>
      <div id="notif-history-list"><div class="empty">Loading…</div></div>
    </section>
    <div class="qb-row notif-savebar" id="notif-savebar" hidden>
      <span id="notif-savebar-text" role="status" class="muted"></span>
      <button class="qb-btn" id="notif-discard-btn">Discard</button>
      <button class="qb-btn primary" id="notif-save-btn">Save changes</button>
    </div>`;
}

function buildGlobalPanel(ns) {
  const quiet = ns.quietHours ?? {};
  const gap = ns.minimumGapMinutes ?? 0;
  const gaps = [...new Set([0,5,15,30,gap])].sort((a,b) => a-b);
  return `
    <section id="notif-global-panel" data-group="-1">
      <div class="qb-row notif-panel-head"><h2>Global settings</h2><span class="qb-tag" id="notif-enabled"></span></div>
      <div class="qb-row notif-setting">
        <div><h3>Quiet hours</h3><span class="muted">Only critical alerts come through during this time.</span></div>
        ${toggle('notif-quiet-enabled', quiet.enabled, 'Quiet hours')}
      </div>
      <div class="qb-row notif-setting" id="notif-quiet-times" ${quiet.enabled ? '' : 'hidden'}>
        <label>From <input class="qb-field" type="time" required id="notif-quiet-start" value="${QB.esc(quiet.start ?? '22:30')}"></label>
        <label>to <input class="qb-field" type="time" required id="notif-quiet-end" value="${QB.esc(quiet.end ?? '08:00')}"></label>
        <span class="muted">Local time</span>
      </div>
      <div class="qb-row notif-setting">
        <div><h3>Minimum gap</h3><span class="muted">Between consecutive alerts</span></div>
        <div class="qb-segment" role="group" aria-label="Minimum gap" id="notif-gap-pills">
          ${gaps.map(v => `<button class="pill${gap === v ? ' active' : ''}" aria-pressed="${gap === v}" data-gap="${v}">${v === 0 ? 'Off' : v + ' min'}</button>`).join('')}
        </div>
      </div>
      <button class="qb-btn" id="notif-test-btn">Send test notification</button>
      <div class="qb-notice">Each rule also has its own cooldown. You can mute a rule from notification history.</div>
    </section>`;
}

function tip(text, severity) {
  return `<span class="info-icon notif-tip" tabindex="0" role="img" aria-label="${QB.esc(text)}" data-tip="${QB.esc(text)}"
    style="color:${sevColor(severity)}">i</span>`;
}

function buildRuleGroup(group, index) {
  const enabled = group.rules.filter(r => !r.pending);
  const pending = group.rules.filter(r => r.pending);
  return `<section class="notif-group-panel" data-group="${index}" hidden>
    <div class="qb-row notif-panel-head">
      <h2>${group.label}</h2>
      ${enabled.length ? tip('Cooldown is the minimum time between two alerts of the same type.') : '<span class="qb-tag">Soon</span>'}
    </div>
    ${enabled.length ? `<div class="notif-columns notif-column-labels muted"><span>Rule</span><span>Threshold</span><span>Cooldown</span><span>Active</span></div>` : ''}
    ${enabled.map(def => buildRuleCard(def, savedRules[def.id] ?? {})).join('')}
    ${index === 0 ? '<p class="muted notif-note">Usage thresholds apply to both 5-hour and weekly limits.</p>' : ''}
    ${pending.length ? `<div class="notif-pending">
      <div class="qb-row"><h3>Upcoming rules</h3><span class="qb-tag">Soon</span></div>
      ${pending.map(r => `<div class="notif-rule is-pending" data-rule-id="${r.id}">${r.label} ${tip(r.tooltip, r.sev)}</div>`).join('')}
    </div>` : ''}
  </section>`;
}

const suffixes = { factor: '×', claudeThresholdPercent: '% Claude', codexThresholdPercent: '% Codex', cooldownMinutes: 'min', minutesBeforeReset: 'min before', thresholdPercent: '%', minDeltaPercent: '% delta', staleMinutes: 'min stale' };
function fieldText(field) {
  const minutes = Number(field.value);
  if (field.dataset.key === 'cooldownMinutes' && minutes > 0 && minutes % 60 === 0) return minutes / 60 + ' h';
  return field.value + ' ' + suffixes[field.dataset.key];
}

function ruleField(def, cfg, ex) {
  const cls = ex.key === 'cooldownMinutes' ? 'notif-cooldown-field' : 'notif-extra-field';
  const fallback = cls === 'notif-cooldown-field' ? 60 : ex.min;
  return `<label class="notif-field">
    <span class="notif-field-label">${ex.label}</span>
    <span class="qb-field notif-field-box">
      <input class="${cls}" type="number" min="${ex.min}" max="${ex.max}" step="${ex.step ?? 1}" required
        aria-label="${def.label} · ${ex.label}${ex.key === 'cooldownMinutes' ? ' (minutes)' : ''}" data-rule="${def.id}" data-key="${ex.key}"
        style="width:${String(ex.max).length + (ex.step ? 2 : .5)}ch" value="${QB.esc(cfg[ex.key] ?? fallback)}">
      <span class="notif-unit">${suffixes[ex.key]}</span>
      ${ex.key === 'cooldownMinutes' ? '<span aria-hidden="true" class="cooldown-display"></span>' : ''}
    </span>
  </label>`;
}

function buildRuleCard(def, cfg) {
  const fields = def.extras?.map(extra => ruleField(def, cfg, extra)) ?? [];
  return `
    <div class="notif-rule notif-columns" data-rule-id="${def.id}">
      <div class="notif-rule-name">
        <button class="notif-expand" aria-expanded="false">${def.label}<i class="qb-chevron down"></i></button>
        <span>${def.label}</span> ${tip(def.tooltip, def.sev)}
      </div>
      <span class="notif-value muted"></span>
      <div class="notif-rule-config">
        ${fields.length > 1 ? '<div class="notif-thresholds">' + fields.join('') + '</div>' : fields[0] || '<span class="notif-no-threshold muted">—</span>'}
        ${ruleField(def,cfg,{ key:'cooldownMinutes', label:'Cooldown', min:0, max:10080 })}
      </div>
      ${toggle('', cfg.enabled, def.label, `data-rule="${def.id}"`)}
    </div>`;
}

function selectGroup(wrap, index) {
  groupIndex = index;
  QB.portalTip?.hide();
  wrap.querySelector('#notif-category').value = String(index);
  wrap.querySelectorAll('[data-category]').forEach(btn => btn.setAttribute('aria-pressed', String(Number(btn.dataset.category) === index)));
  wrap.querySelectorAll('[data-group]').forEach(panel => { panel.hidden = Number(panel.dataset.group) !== index; });
}

function selectView(wrap, view) {
  currentView = view;
  QB.portalTip?.hide();
  wrap.querySelectorAll('.notif-seg-btn').forEach(button => {
    button.classList.toggle('active', button.dataset.seg === view);
    button.setAttribute('aria-pressed', String(button.dataset.seg === view));
  });
  wrap.querySelectorAll('.notif-view').forEach(v => { v.hidden = v.dataset.view !== view; });
  wrap.scrollTop = 0;
}

function setExpanded(rule, expanded) {
  rule.classList.toggle('expanded', expanded);
  rule.querySelector('.notif-expand').setAttribute('aria-expanded', String(expanded));
}

function bindNotificationsEvents(wrap) {
  wrap.querySelectorAll('.notif-seg-btn').forEach(btn => btn.addEventListener('click', () => selectView(wrap, btn.dataset.seg)));
  wrap.querySelectorAll('[data-category]').forEach(btn => btn.addEventListener('click', () => selectGroup(wrap, Number(btn.dataset.category))));
  wrap.querySelector('#notif-category').addEventListener('change', e => selectGroup(wrap, Number(e.target.value)));
  wrap.querySelectorAll('.notif-expand').forEach(btn => btn.addEventListener('click', () => {
    const rule = btn.closest('.notif-rule');
    const expanded = !rule.classList.contains('expanded');
    wrap.querySelectorAll('.notif-rule.expanded').forEach(other => setExpanded(other,false));
    setExpanded(rule, expanded);
  }));
  QB.portalTip?.bindDataTips(wrap, '[data-tip]');
  if (QB.portalTip) wrap.addEventListener('scroll', QB.portalTip.hide, { passive: true });

  wrap.querySelectorAll('#notif-gap-pills .pill').forEach(btn => {
    btn.addEventListener('click', () => {
      wrap.querySelectorAll('#notif-gap-pills .pill').forEach(p => {
        p.classList.toggle('active', p === btn);
        p.setAttribute('aria-pressed', String(p === btn));
      });
      updateSaveBar(wrap);
    });
  });
  wrap.querySelectorAll('input').forEach(input => input.addEventListener('input', () => {
    refreshCounts(wrap);
    updateSaveBar(wrap);
  }));
  const test = wrap.querySelector('#notif-test-btn');
  test.addEventListener('click', async () => {
    test.disabled = true;
    try {
      await QB.ipc.invoke('notification:test');
      test.textContent = 'Test requested';
    } catch { test.textContent = 'Could not send test'; }
    setTimeout(() => { test.textContent = 'Send test notification'; test.disabled = false; }, 1800);
  });
  wrap.querySelector('#notif-save-btn').addEventListener('click', () => saveNotificationSettings(wrap));
  wrap.querySelector('#notif-discard-btn').addEventListener('click', () => QB.renderNotifications(currentView, true));
}

function refreshCounts(wrap) {
  const enabled = wrap.querySelector('#notif-master').checked;
  const badge = wrap.querySelector('#notif-enabled');
  badge.textContent = enabled ? 'Enabled' : 'Paused';
  badge.classList.toggle('good', enabled);
  wrap.querySelector('#notif-quiet-times').hidden = !wrap.querySelector('#notif-quiet-enabled').checked;
  const active = wrap.querySelectorAll('.notif-rule-toggle:checked').length;
  wrap.querySelector('#notif-status-sub').textContent = enabled ? `${active} active` : 'Paused';
  const status = enabled ? `${active} of ${RULE_COUNT} rules active` : 'Alerts paused';
  wrap.querySelector('#notif-count').textContent = status + (lastFiredText ? ` · last ${lastFiredText}` : '');
  wrap.querySelectorAll('.notif-group-panel').forEach(panel => {
    const total = panel.querySelectorAll('.notif-rule-toggle').length;
    const on = panel.querySelectorAll('.notif-rule-toggle:checked').length;
    const count = wrap.querySelector(`[data-category="${panel.dataset.group}"] .notif-group-count`);
    count.textContent = total ? `${on}/${total}` : 'Soon';
  });
  wrap.querySelectorAll('.notif-rule:not(.is-pending)').forEach(rule => {
    const fields = Array.from(rule.querySelectorAll('.notif-extra-field'));
    if (!fields.length) fields.push(rule.querySelector('input[type=number]'));
    const cooldown = rule.querySelector('.notif-cooldown-field');
    rule.querySelector('.cooldown-display').textContent = fieldText(cooldown);
    rule.querySelector('.notif-value').textContent = fields.map(fieldText).join(' · ');
  });
}

function collectPayload(wrap) {
  const enabled      = wrap.querySelector('#notif-master')?.checked ?? true;
  const quietEnabled = wrap.querySelector('#notif-quiet-enabled')?.checked ?? false;
  const quietStart   = wrap.querySelector('#notif-quiet-start')?.value ?? '22:30';
  const quietEnd     = wrap.querySelector('#notif-quiet-end')?.value   ?? '08:00';
  const activeGap    = wrap.querySelector('#notif-gap-pills .pill.active');
  const minimumGapMinutes = activeGap ? parseInt(activeGap.dataset.gap, 10) : 0;

  const rules = {};
  wrap.querySelectorAll('.notif-rule-toggle').forEach(tog => {
    const id = tog.dataset.rule;
    (rules[id] ??= {}).enabled = tog.checked;
  });
  wrap.querySelectorAll('.notif-cooldown-field, .notif-extra-field').forEach(inp => {
    const id = inp.dataset.rule;
    (rules[id] ??= {})[inp.dataset.key] =
      inp.type === 'number' ? (inp.value === '' ? null : parseFloat(inp.value)) : inp.value;
  });

  return { enabled, quietHours: { enabled: quietEnabled, start: quietStart, end: quietEnd }, minimumGapMinutes, rules };
}

function countChanges(a, b) {
  if (a === b) return 0;
  if (typeof a !== 'object' || typeof b !== 'object' || a == null || b == null) return 1;
  let n = 0;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const k of keys) n += countChanges(a[k], b[k]);
  return n;
}

function updateSaveBar(wrap) {
  const bar = wrap.querySelector('#notif-savebar');
  const diff = countChanges(JSON.parse(initialSnapshot), collectPayload(wrap));
  dirty = diff > 0;
  const newlyVisible = bar.hidden && dirty;
  bar.hidden = !dirty && !saving;
  if (newlyVisible && wrap.contains(document.activeElement)) {
    const field = document.activeElement;
    (field.closest('.notif-rule') || field).scrollIntoView({ block: 'nearest' });
  }
  wrap.querySelector('#notif-savebar-text').textContent = dirty
    ? `${diff} unsaved ${diff === 1 ? 'change' : 'changes'}` : 'No changes';
  wrap.querySelector('#notif-discard-btn').disabled = saving || !dirty;
  wrap.querySelector('#notif-save-btn').disabled = saving || !dirty;
  wrap.querySelectorAll('.notif-hist-mute').forEach(button => {
    const muted = savedRules[button.dataset.rule]?.enabled === false;
    button.disabled = saving || muted;
    button.textContent = muted ? 'Disabled' : 'Mute rule';
  });
}

// Send only fields edited since the form was opened. A rule can be muted
// independently from a Windows notification, even during a threshold edit.
function changedFields(before, after) {
  const patch = {};
  for (const [key, value] of Object.entries(after)) {
    if (value !== null && typeof value === 'object') {
      const nested = changedFields(before?.[key], value);
      if (Object.keys(nested).length) patch[key] = nested;
    } else if (before?.[key] !== value) patch[key] = value;
  }
  return patch;
}

async function saveNotificationSettings(wrap) {
  if (saving) return;
  const invalid = wrap.querySelector('input:invalid');
  if (invalid) {
    selectView(wrap, 'rules');
    selectGroup(wrap, Number(invalid.closest('[data-group]').dataset.group));
    const rule = invalid.closest('.notif-rule');
    if (rule) setExpanded(rule, true);
    else wrap.querySelector('#notif-quiet-times').hidden = false;
    invalid.reportValidity();
    return;
  }
  const btn = wrap.querySelector('#notif-save-btn');
  const payload = collectPayload(wrap);
  saving = true;
  updateSaveBar(wrap);
  btn.textContent = 'Saving…';
  const patch = changedFields(JSON.parse(initialSnapshot), payload);
  try {
    const saved = await QB.ipc.invoke('notification:settings:save', patch);
    savedRules = saved.rules;
    for (const toggle of wrap.querySelectorAll('.notif-rule-toggle')) {
      const id = toggle.dataset.rule;
      const enabled = savedRules[id].enabled;
      if (toggle.checked === payload.rules[id].enabled) toggle.checked = enabled;
      payload.rules[id].enabled = enabled;
    }
    initialSnapshot = JSON.stringify(payload);
    refreshCounts(wrap);
    btn.textContent = 'Saved';
    setTimeout(() => { btn.textContent = 'Save changes'; }, 1400);
  } catch {
    btn.textContent = 'Error — retry';
  } finally {
    saving = false;
    updateSaveBar(wrap);
  }
}

function formatRelative(date) {
  const min = Math.round((Date.now() - date.getTime()) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  if (h < 24) return `${h} h ago`;
  const d = Math.round(h / 24);
  return `${d} ${d === 1 ? 'day' : 'days'} ago`;
}

async function loadNotificationHistory(wrap) {
  const list = wrap.querySelector('#notif-history-list');
  try {
    const history = await QB.ipc.invoke('notification:history');
    if (!list.isConnected) return;
    if (!history?.length) {
      list.innerHTML = '<div class="empty">No alerts yet.</div>';
      return;
    }
    lastFiredText = formatRelative(new Date(history[0].firedAt));
    refreshCounts(wrap);
    wrap.querySelector('#notif-seg-history').textContent = `${history.length} recent ${history.length === 1 ? 'alert' : 'alerts'}`;
    list.innerHTML = history.map(e => {
      const dt = new Date(e.firedAt);
      const time = dt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      const date = dt.toLocaleDateString('en-US', { day: 'numeric', month: 'short' });
      const provider = e.provider === 'claude' ? 'Claude' : e.provider === 'codex' ? 'Codex' : e.provider;
      const rule = ALL_RULES.find(r => r.id === e.ruleId);
      const label = QB.esc(rule?.label ?? e.ruleId);
      const muted = e.reason === 'rule-muted';
      return `<div class="notif-hist-entry">
        <time>${time}<small>${date}</small></time>
        <span>${provider ? `<i class="model-dot" style="background:${QB.providerColor(e.provider)}"></i>${QB.esc(provider)}` : '—'}
          ${e.windowName ? `<small>${QB.esc(e.windowName)}</small>` : ''}</span>
        <div>
          <b>${label}${muted ? ' disabled' : ''}</b>
          ${!muted ? `<div class="muted">${QB.esc(e.body ?? '')}</div>` : ''}
          <small style="color:${sevColor(rule?.sev ?? e.severity)}">${QB.esc(e.reason ?? '')}</small>
        </div>
        ${muted || !rule || rule.pending ? '' : `<button type="button" class="qb-btn notif-hist-mute" data-rule="${rule.id}"
          data-tip="Permanently disable ${label}">Mute rule</button>`}
      </div>`;
    }).join('');
    list.querySelectorAll('.notif-hist-mute').forEach(btn =>
      btn.addEventListener('click', () => void muteRuleFromHistory(wrap, btn.dataset.rule)));
    updateSaveBar(wrap);
  } catch {
    list.innerHTML = '<div class="empty">History not available.</div>';
  }
}

async function muteRuleFromHistory(wrap, ruleId) {
  if (saving) return;
  const rule = { enabled: false };
  saving = true;
  updateSaveBar(wrap);
  try {
    const saved = await QB.ipc.invoke('notification:settings:save', { rules: { [ruleId]: rule } });
    savedRules = saved.rules;
    wrap.querySelector(`.notif-rule-toggle[data-rule="${ruleId}"]`).checked = false;
    const snap = JSON.parse(initialSnapshot);
    snap.rules[ruleId].enabled = false;
    initialSnapshot = JSON.stringify(snap);
    refreshCounts(wrap);
  } catch {
    wrap.querySelector('#notif-seg-history').textContent = 'Could not mute rule. Try again.';
  } finally {
    saving = false;
    updateSaveBar(wrap);
  }
}

})();
