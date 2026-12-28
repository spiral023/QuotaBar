/* global QB */
'use strict';

window.QB = window.QB || {};

(function () {

let _countdowns = [];
let _cdTimer = null;
let _detachProviderDrag = null;
let _snapshots = [];
let _detail = null;
let _restored = false;

function countdown(resetsAt) {
  const ms = Date.parse(resetsAt) - Date.now();
  if (!Number.isFinite(ms)) return '—';
  if (ms <= 0) return 'now';
  const m = Math.floor(ms / 60000);
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor(m % 1440 / 60)}h`;
  if (m >= 60) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return QB.formatCountdown(resetsAt);
}

function tick() {
  for (const { id, resetsAt } of _countdowns) {
    const el = document.getElementById(id);
    if (el) el.textContent = countdown(resetsAt);
  }
  const next = document.getElementById('next-reset');
  if (next) {
    const first = _countdowns.filter(w => w.provider && Date.parse(w.resetsAt) > Date.now())
      .sort((a, b) => Date.parse(a.resetsAt) - Date.parse(b.resetsAt))[0];
    next.textContent = first ? `Next reset · ${first.provider} in ${countdown(first.resetsAt)}` : '';
  }
}

function stopCd() {
  if (_cdTimer) { clearInterval(_cdTimer); _cdTimer = null; }
}

function providerName(provider) {
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

function quotaWarning(win) {
  const pace = win?.pace;
  if (!pace || pace.willLastToReset || !Number.isFinite(pace.etaSeconds) || pace.etaSeconds > 1800) return null;
  const minutes = Math.max(0, Math.round(pace.etaSeconds / 60));
  const gap = Math.max(0, Math.round((win.safetyGapSeconds || 0) / 60));
  const limit = minutes ? `Limit in ${minutes}m` : 'Limit reached';
  const message = minutes ? `At the current pace the limit will be reached in about ${minutes} minutes.` : 'The 5-hour limit has been reached.';
  return {
    label: gap ? `${limit} · ${gap}m gap` : limit,
    message: gap ? `${message} The reset is ${gap} minutes later.` : message,
    critical: pace.etaSeconds <= 900,
  };
}

function staleLabel(snap) {
  const measured = Date.parse(snap.measuredAt);
  const known = Number.isFinite(measured);
  const hint = known ? 'Last successful reading: ' + new Date(measured).toLocaleString()
    : 'The last successful reading could not be dated.';
  const minutes = Math.max(0, Math.floor((Date.now() - measured) / 60000));
  const hours = Math.floor(minutes / 60);
  const age = !known ? '' : minutes < 60 ? ` · ${minutes}m`
    : ` · ${hours}h` + (minutes % 60 ? ` ${minutes % 60}m` : '');
  return `<span class="qb-tag warn b-stale" tabindex="0" data-tip="${QB.esc(hint)}">Stale${age}</span>`;
}

function windowInsightHtml(win, snap) {
  const rate = win.burnRatePctPerHour;
  const burn = Number.isFinite(rate)
    ? `<span class="burn ${rate > 100 ? 'b-bad' : rate > 50 ? 'b-warn' : ''}" tabindex="0" data-tip="Average burn rate over up to five recent measurements.">${rate >= 0 ? '+' : ''}${rate.toFixed(1)}% / h</span>`
    : '<span></span>';
  const warning = quotaWarning(win);
  let status = '';
  if (warning) status = `<span class="${warning.critical ? 'b-bad' : 'b-warn'}" tabindex="0" data-tip="${QB.esc(warning.message)}">${warning.label}</span>`;
  else if (win.pace?.willLastToReset) status = '<span class="b-ok">On pace</span>';
  else if (Number.isFinite(win.pace?.etaSeconds)) status = `<span class="b-warn">Limit in ~${Math.round(win.pace.etaSeconds / 60)}m</span>`;
  if (snap.status === 'stale') status = '';
  if (!Number.isFinite(rate) && !status) return '';
  return `<div class="qb-row bar-sub-row">${burn}${status}</div>`;
}

function clamp(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

function orderSnapshots(snapshots, order = QB.settings?.providerOrder) {
  const preferred = Array.isArray(order) ? order : ['claude', 'codex'];
  const rank = new Map(preferred.map((provider, index) => [provider, index]));
  return [...snapshots].sort((a, b) =>
    (rank.get(a.provider) ?? Number.MAX_SAFE_INTEGER)
      - (rank.get(b.provider) ?? Number.MAX_SAFE_INTEGER));
}

function providerCardAttrs(provider) {
  const name = provider.charAt(0).toUpperCase() + provider.slice(1);
  return `data-provider-card data-provider="${QB.esc(provider)}" tabindex="0" aria-roledescription="Draggable provider card" aria-label="${QB.esc(name)} provider card. Drag to reorder or use Alt and arrow keys."`;
}

function paceClass(stage) {
  if (stage === 'farAhead') return 'b-bad';
  return ['slightlyAhead', 'ahead'].includes(stage) ? 'b-warn' : 'b-ok';
}

function paceLabel(stage) {
  return ({
    onTrack:'On track', slightlyAhead:'Slightly above pace', ahead:'Above pace', farAhead:'Well above pace',
    slightlyBehind:'Slightly below pace', behind:'Below pace', farBehind:'Well below pace',
  })[stage] || stage;
}

function timeProgressPct(w) {
  if (!w?.resetsAt || !w?.windowSeconds) return null;
  const ms = new Date(w.resetsAt).getTime() - Date.now();
  const duration = w.windowSeconds;
  if (!Number.isFinite(ms) || ms <= 0 || ms > duration * 1000) return null;
  const elapsed = duration - ms / 1000;
  return Math.min(100, Math.max(0, (elapsed / duration) * 100));
}

function markerCls(actual, expected) {
  const delta = actual - expected;
  if (Math.abs(delta) <= 2) return 'm-ok';
  return delta > 0 ? 'm-warn' : 'm-bad';
}

function timeMarkerHtml(actual, expected) {
  if (expected === null || expected === undefined) return '';
  const cls = markerCls(actual, expected);
  return `<div class="bar-time-marker ${cls}" style="left:${expected.toFixed(1)}%" tabindex="0" data-tip="Time progress: ${Math.round(expected)}%"></div>`;
}

function providerIconHtml(provider) {
  const cls = `prov-icon icon-${QB.esc(provider)}`;
  const logos = { claude: '../../logos/claude.png', codex: '../../logos/codex.png' };
  const src = Object.hasOwn(logos, provider) ? logos[provider] : null;
  if (!src) return `<div class="${cls}"></div>`;
  return `<div class="${cls}"><img class="prov-logo" src="${src}" alt="" aria-hidden="true" draggable="false"></div>`;
}

QB.providerIconHtml = providerIconHtml;

function effectiveUsageWindow(fiveH, weekly) {
  const windows = [fiveH, weekly].filter(w => Number.isFinite(w?.usedPercent));
  if (windows.length === 0) return null;
  return windows.reduce((best, win) => win.usedPercent > best.usedPercent ? win : best);
}

function effectiveUsageLabel(win) {
  if (!win || typeof win.usedPercent !== 'number') return '—';
  const prefix = win.name === 'weekly' ? 'Wk' : win.name === 'fiveHour' ? '5h' : '';
  const pct = `${Math.round(win.usedPercent)}%`;
  return prefix ? `${prefix} ${pct}` : pct;
}

function fmtWindows(n) {
  return n.toFixed(1);
}

function windowBudgetRowHtml(snap, currentUsage) {
  const wb = snap.windowBudget;
  if (!wb) return '';
  const id = `wb-row-${QB.esc(snap.provider)}`;
  if (wb.weeklyOnly) {
    // Kein 5h-Fenster (größere Codex-Tarife): Die Fenster-Leiste hat keine
    // Bezugsgröße und entfällt. Ein erkannter Bonus-Reset bleibt sichtbar —
    // ohne Fenster-Zahl, die es ohne Verhältnis nicht gibt. Ohne Badge nichts
    // rendern, sonst bliebe der margin-top des leeren Wrappers als Lücke stehen.
    const badge = bonusBadgeHtml(wb, null);
    return badge ? `<div class="wb-wrap" id="${id}">${badge}</div>` : '';
  }
  if (wb.learning) {
    const tip = 'QuotaBar is learning the ratio between the 5h and weekly limit from your usage.\n'
      + `Progress: ${Math.round(wb.sampleFivePct)} % of 200 % 5h usage observed.`;
    return `<div class="wb-wrap" id="${id}"><div class="wb-row"><span class="wb-learning" tabindex="0" data-tip="${QB.esc(tip)}">Window budget: still learning…</span></div></div>`;
  }
  const adjusted = currentUsage && currentUsage.bonusResetCount > 0;
  const total = adjusted ? currentUsage.totalWindows : wb.windowsPerWeek;
  const usedWindows = adjusted ? currentUsage.budgetEquivalentUsedWindows : wb.usedWindows;
  const remainingWindows = adjusted ? currentUsage.remainingWindows : wb.remainingWindows;
  const priorWindows = adjusted ? currentUsage.preResetUsedWindows : 0;
  const segCount = Math.max(1, Math.ceil(total));
  const segs = [];
  for (let i = 0; i < segCount; i++) {
    const capacity = Math.min(1, total - i);          // letztes Segment ggf. partiell
    const totalUsed = clamp(usedWindows - i, 0, capacity);
    const priorUsed = clamp(priorWindows - i, 0, capacity);
    const currentUsed = Math.max(0, totalUsed - priorUsed);
    const priorPct = capacity > 0 ? (priorUsed / capacity) * 100 : 0;
    const currentPct = capacity > 0 ? (currentUsed / capacity) * 100 : 0;
    const isCurrent = usedWindows > i && usedWindows < i + capacity;
    const isFree = totalUsed === 0;
    segs.push(`<div class="wb-seg${isFree ? ' wb-free' : ''}" style="flex:${capacity.toFixed(2)}">` +
      (priorPct > 0 ? `<div class="wb-fill wb-prior" style="width:${priorPct.toFixed(0)}%"></div>` : '') +
      (currentPct > 0 ? `<div class="wb-fill${isCurrent ? ' wb-current' : ''}" style="left:${priorPct.toFixed(0)}%;width:${currentPct.toFixed(0)}%"></div>` : '') +
      `</div>`);
  }
  let tip = `Weekly budget converted to full 5h windows.\n`
    + `Learned from your usage: ~${fmtWindows(total)} full 5h windows fit in one weekly window.`;
  if (adjusted) {
    tip = `Unscheduled reset taken into account.\n`
      + `Budget equivalent: ${currentUsage.resetAdjustedWeeklyPercent.toFixed(0)} % weekly utilization across all reset segments.\n`
      + `Counted 5h windows: ${currentUsage.observedUsedWindows}.`;
  }
  const adjustedHtml = adjusted
    ? `<div class="qb-notice wb-adjusted">
        <span>${Math.round(currentUsage.observedUsedWindows)} counted</span>
        <span>+${fmtWindows(currentUsage.preResetUsedWindows)} before reset</span>
      </div>`
    : '';
  return `<div class="wb-wrap" id="${id}">
  <div class="qb-row"><h2>Estimated 5-hour windows</h2>${bonusBadgeHtml(wb, currentUsage)}</div>
  <div tabindex="0" class="wb-row${adjusted ? ' wb-row-adjusted' : ''}" data-tip="${QB.esc(tip)}">
    <div class="wb-bar">${segs.join('')}</div>
    <div class="wb-stats">
      <span>5h windows: ${fmtWindows(usedWindows)} used</span>
      <span>${fmtWindows(remainingWindows)} remaining</span>
    </div>
    ${adjustedHtml}
  </div>
  </div>`;
}

function bonusBadgeHtml(wb, currentUsage) {
  const hasTrackerBonus = wb.bonus && wb.bonus.active;
  const hasObservedReset = currentUsage && currentUsage.bonusResetCount > 0;
  if (!hasTrackerBonus && !hasObservedReset) return '';
  const extra = hasTrackerBonus ? wb.bonus.estimatedExtraWindows : currentUsage.preResetUsedWindows;
  const label = hasTrackerBonus ? 'Bonus week' : 'Reset accounted for';
  const tip = hasTrackerBonus
    ? 'Unscheduled reset detected: the weekly budget was renewed without shifting the '
      + '7d reset point. Until then, effectively additional budget is available.\n'
      + 'The number is a rough estimate and capped by the remaining time.'
    : 'A weekly reset within the same 7d period was reconstructed from local snapshots. '
      + 'The window row counts usage before and after the reset together.';
  return `<div class="wb-bonus" tabindex="0" data-tip="${QB.esc(tip)}">
    <span class="wb-bonus-icon" aria-hidden="true">⚡</span>
    <span class="wb-bonus-text">${label}${extra >= 0.1
      ? ` · ≈ +<span class="wb-bonus-num">${fmtWindows(extra)}</span> 5h windows`
      : ''}</span>
  </div>`;
}

const _wbCharts = {};
const _budgetReadings = new Map();
const _budgetMode = new Map();
let _wbDataPromise = null;
let _wbGeneration  = 0;

function budgetTitle(snap) {
  if (!snap.windowBudget || snap.windowBudget.learning) return 'Usage details';
  return snap.windowBudget.weeklyOnly ? 'Weekly trend' : 'Window budget';
}

function budgetSummary(snap, currentUsage) {
  const wb = snap.windowBudget;
  if (!wb) return '';
  if (wb.learning) return windowBudgetRowHtml(snap);
  const adjusted = currentUsage?.bonusResetCount > 0;
  const used = adjusted ? currentUsage.budgetEquivalentUsedWindows : wb.usedWindows;
  const total = adjusted ? currentUsage.totalWindows : wb.windowsPerWeek;
  const summary = wb.weeklyOnly ? 'Weekly only' : `${fmtWindows(used)} of ${+total.toFixed(1)} windows used`;
  const bonus = wb.bonus?.active || adjusted;
  return `<div class="qb-row bar-sub-row">
    <span id="wb-summary-${QB.esc(snap.provider)}">${summary}${bonus ? ' · ' + (wb.bonus?.active ? 'Bonus week' : 'Reset accounted for') : ''}</span>
    <button class="qb-link" data-wb-toggle="wbc-${QB.esc(snap.provider)}">${budgetTitle(snap)}<i class="qb-chevron"></i></button>
  </div>`;
}

function weeklyQuota(snap, weekly) {
  if (!snap.windowBudget?.weeklyOnly) return windowBudgetRowHtml(snap);
  return `<div class="qb-panel wb-quota">
    <div class="qb-row"><h2>Weekly quota</h2><span class="qb-tag">Weekly only</span></div>
    ${meterHtml(weekly)}
    <div class="qb-notice">This account only reports a weekly limit. Five-hour estimates are unavailable.</div>
    ${windowBudgetRowHtml(snap)}
  </div>`;
}

function budgetDetailHtml(snap, weekly) {
  const wb = snap.windowBudget;
  const id = QB.esc(snap.provider);
  const label = QB.esc(providerName(snap.provider));
  const pace = snap.status === 'ok' ? weekly?.pace : null;
  const reset = weekly?.resetsAt;
  const mode = _budgetMode.get(snap.provider) || 'remaining';
  const row = (key, text) => `<div class="qb-row wb-fact"><span>${key}</span>${text}</div>`;
  const details = `${pace ? row('Weekly pace', `<span class="${paceClass(pace.stage)}">${QB.esc(paceLabel(pace.stage))}</span>`) : ''}
    ${reset ? row('Weekly reset', `<span id="cd-${id}-detail">${countdown(reset)}</span>`) : ''}`;
  if (reset) _countdowns.push({ id: `cd-${id}-detail`, resetsAt: reset });
  const graph = Number.isFinite(weekly?.usedPercent) && weekly.usedPercent >= 0 && weekly.usedPercent <= 100;
  const chart = graph ? `<section class="qb-panel">
      <div class="qb-row wb-view"><h2>${label} · ${wb?.weeklyOnly ? 'Weekly only' : 'Weekly quota'}</h2>
        <div class="qb-segment" role="group" aria-label="Quota display">
        ${['remaining', 'used'].map(key => `<button data-budget-mode="${key}" data-budget-for="${id}" aria-pressed="${key === mode}"
          class="${key === mode ? 'active' : ''}">${key === 'used' ? 'Used' : 'Remaining'}</button>`).join('')}</div>
      </div>
      <div class="wb-chart-wrap"><canvas id="wb-chart-${id}" aria-label="Weekly quota" aria-describedby="wb-legend-${id}" role="img"></canvas></div>
      <div class="wb-legend muted" id="wb-legend-${id}"></div>
    </section>
    <section class="qb-panel"><h2>Forecast</h2><div class="wb-forecast" id="wb-forecast-${id}">Loading…</div>${details}</section>`
    : `<section class="qb-panel"><h2>${label} · Usage details</h2>${details}
      <p class="qb-notice">${wb?.learning ? 'The window budget will appear once enough quota usage has been observed.' : 'No weekly forecast available for this account.'}</p>
    </section>`;
  return `<div class="budget-detail" data-budget-detail id="wbc-${id}" hidden>
    <div class="${graph ? 'qb-pair wb-panels' : ''}">${chart}</div>
    ${graph && wb ? weeklyQuota(snap, weekly) : ''}
    ${QB.liveDetails?.details(snap) ?? ''}
  </div>`;
}

function wbForecastHtml(fc, remaining, mode) {
  const last = remaining?.actual.at(-1);
  if (remaining?.outdated) return '<strong>Forecast paused</strong><p class="muted">Waiting for a fresh quota reading.</p>';
  if (remaining && !remaining.guide.length) return '<strong>Reset time unavailable</strong><p class="muted">Showing recent observations only.</p>';
  if (last?.y === 0) return '<strong>Weekly limit reached</strong><p class="muted">0% remaining at the last reading.</p>';
  const fmt = (iso) => new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  const conf = { high: 'High confidence', medium: 'Rough estimate', none: 'Uncertain' };
  const method = fc.primaryKind === 'profile' ? 'Weekly profile' : 'Linear';
  const title = fc.reason === 'insufficient-data' ? 'No reliable forecast'
    : fc.primaryLastsUntilReset ? 'Expected to last until reset'
    : fc.primaryAt ? `Limit reached around ${fmt(fc.primaryAt)}` : 'No forecast available';
  const description = fc.reason === 'insufficient-data' ? 'Insufficient data' : `${method} · ${conf[fc.confidence] || 'Uncertain'}`;
  const burn = fc.burnRateLastsUntilReset ? 'Within budget' : fc.burnRateAt ? `Limit around ${fmt(fc.burnRateAt)}` : '';
  const label = mode === 'used' ? 'Used' : 'Remaining';
  const amount = (when, value) => Number.isFinite(value)
    ? `<div class="qb-row wb-fact">${label} ${when}<span>${Math.round(mode === 'used' ? 100 - value : value)}%</span></div>` : '';
  const projected = fc.primaryLastsUntilReset ? remaining?.projected.at(-1)?.y : undefined;
  return `<strong>${QB.esc(title)}</strong><div class="muted">${description}</div>
    ${amount('now', last?.y)}${amount('at reset', projected)}
    ${burn ? `<div class="qb-row wb-fact">Current pace<span class="${fc.burnRateLastsUntilReset ? 'b-ok' : 'b-warn'}">${QB.esc(burn)}</span></div>` : ''}`;
}

function drawBudget(snap, d) {
  const id = snap.provider;
  const canvas = document.getElementById('wb-chart-' + id);
  if (!canvas) return;
  const mode = _budgetMode.get(id) || 'remaining';
  const remaining = d.remaining;
  const panel = document.getElementById('wb-forecast-' + id);
  if (panel) panel.innerHTML = wbForecastHtml(d.forecast, remaining, mode);
  if (_wbCharts[id]) { _wbCharts[id].destroy(); delete _wbCharts[id]; }
  if (!(remaining?.actual.length ?? d.hasSeriesData)) {
    canvas.closest('.wb-chart-wrap').innerHTML = '<div class="wb-hint">No quota history available yet.</div>';
    return;
  }
  const weekly = snap.windows.find(w => w.name === 'weekly');
  _wbCharts[id] = QB.weeklyBudgetChart(canvas.getContext('2d'), d.series, d.forecast,
    weekly?.resetsAt ?? null, id, remaining, mode);
  const legend = document.getElementById('wb-legend-' + id);
  if (!legend || !remaining) return;
  const last = remaining.actual.at(-1);
  const pct = Math.round(mode === 'used' ? 100 - last.y : last.y);
  const time = x => new Date(x).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const title = `${pct}% ${mode} · ${time(last.x)}`;
  const keys = [`<span class="wb-measured">${QB.esc(title)}</span>`];
  if (remaining.guide.length) keys.push('<span class="wb-ideal">Even use</span>');
  if (remaining.projected.length) keys.push(`<span class="wb-key ${d.forecast.primaryLastsUntilReset ? '' : 'wb-early'}">${d.forecast.primaryKind === 'profile' ? 'Weekly' : 'Linear'} forecast</span>`);
  if (remaining.bonuses.length) keys.push(`<span class="wb-reset-key" tabindex="0" data-tip="${QB.esc(remaining.bonuses.map(time).join('\n'))}">Bonus reset × ${remaining.bonuses.length}</span>`);
  if (remaining.gaps) keys.push(`<span>${remaining.gaps} data gap${remaining.gaps === 1 ? '' : 's'}</span>`);
  if (remaining.outdated) keys.push('<span class="b-warn">Last successful reading</span>');
  legend.innerHTML = keys.join('');
  canvas.setAttribute('aria-label', 'Weekly quota · ' + title);
}

async function hydrateWindowBudgets(snapshots, gen) {
  const expanded = !!_detail;
  const wanted = snapshots.filter(s => (s.windowBudget && !s.windowBudget.learning)
    || (expanded && s.windows.some(w => w.name === 'weekly' && Number.isFinite(w.usedPercent))));
  if (wanted.length === 0) return;
  try {
    if (!_wbDataPromise) _wbDataPromise = expanded ? QB.ipc.invoke('windowBudget:get', 'expanded') : QB.ipc.invoke('windowBudget:get');
    const data = await _wbDataPromise;
    if (gen !== _wbGeneration) return;
    if (QB.isPortableDataPreparing(data)) {
      _wbDataPromise = null;
      for (const snap of wanted) {
        const forecast = document.getElementById(`wb-forecast-${snap.provider}`);
        if (forecast) forecast.textContent = 'Preparing data…';
      }
      QB.schedulePortableDataRetry('window-budget', () => {
        if (gen !== _wbGeneration) return;
        return hydrateWindowBudgets(snapshots, gen);
      });
      return;
    }
    QB.clearPortableDataRetry('window-budget');
    for (const snap of wanted) {
      const d = data.perProvider?.[snap.provider];
      const fcEl = document.getElementById(`wb-forecast-${snap.provider}`);
      const canvas = document.getElementById(`wb-chart-${snap.provider}`);
      if (!fcEl || !canvas) continue;
      if (!d) {
        fcEl.textContent = 'No forecast available';
        canvas.closest('.wb-chart-wrap').innerHTML = '<div class="wb-hint">No readings for this window yet.</div>';
        continue;
      }
      const row = document.getElementById(`wb-row-${snap.provider}`);
      if (row && d.currentUsage) row.outerHTML = windowBudgetRowHtml(snap, d.currentUsage);
      const summary = document.getElementById(`wb-summary-${snap.provider}`);
      if (summary && d.currentUsage?.bonusResetCount > 0) {
        summary.parentNode.outerHTML = budgetSummary(snap, d.currentUsage);
      }
      _budgetReadings.set(snap.provider, { snap, d });
      drawBudget(snap, d);
    }
  } catch (e) {
    if (gen !== _wbGeneration) return;
    for (const snap of wanted) {
      const forecast = document.getElementById(`wb-forecast-${snap.provider}`);
      if (forecast) forecast.textContent = 'Could not load forecast. Refresh to try again.';
    }
    console.error('windowBudget:get failed', e);
  }
}

function windowBadgeHtml(cf) {
  if (!cf?.windowLabel) return '';
  const all = cf.calculationMode === 'actual-span';
  const days = cf.windowLabel === '7d' ? 7 : 30;
  const text = all ? `${cf.windowDays ?? '?'}d (all)` : `Rolling ${days} days`;
  const tip = all ? 'All available provider logs. Quick stats also includes archived usage.'
    : `Last ${days * 24} hours of provider logs. Quick stats uses local calendar days including today.`;
  return `<span class="b-window" tabindex="0" data-tip="${tip}">${QB.esc(text)}</span>`;
}

function costBadgeHtml(cf) {
  if (!cf) return '';
  if (cf.missingPricingModels?.length) {
    const label = cf.apiCostUSD > 0 ? `$${cf.apiCostUSD.toFixed(2)} · Partial pricing` : 'Pricing unavailable';
    const hint = 'Prices are missing for ' + cf.missingPricingModels.join(', ') +
      '. Token totals include these models. The subscription comparison is unavailable.';
    return `<span class="qb-tag b-cost" tabindex="0" data-tip="${QB.esc(hint)}">${label}</span>`;
  }
  if (cf.apiCostUSD === 0 && cf.tokenUsage?.totalTokens > 0) return '<span class="qb-tag b-cost">$0.00</span>';
  if (cf.factor === null) return `<span class="qb-tag b-cost">${QB.esc(cf.label || 'No logs')}</span>`;
  const cost = cf.apiCostUSD >= .005 ? `<span class="qb-tag b-cost">$${cf.apiCostUSD.toFixed(2)}</span>` : '';
  const tip = `API cost ÷ proportional subscription price for ${cf.windowLabel || 'this window'} (${cf.windowDays ?? '?'}d). 1× = subscription equivalent.`;
  return `${cost}<span class="qb-tag b-roi" tabindex="0" data-tip="${QB.esc(tip)}">${cf.isEstimate ? '~' : ''}${cf.factor.toFixed(2)}× ROI</span>`;
}

function meterHtml(win) {
  const pct = win?.usedPercent;
  const expected = win?.name === 'weekly' ? win.pace?.expectedUsedPercent ?? timeProgressPct(win) : timeProgressPct(win);
  return `<div class="bar-track">
    <div class="bar-fill" style="--pct:${Number.isFinite(pct) ? clamp(pct, 0, 100) : 0}%"></div>
    ${timeMarkerHtml(pct, expected)}
  </div>`;
}

function quotaHtml(snap, win) {
  if (!win) return '';
  const isWeek = win.name === 'weekly';
  const id = `cd-${QB.esc(snap.provider)}-${isWeek ? 'wk' : '5h'}`;
  const pct = win.usedPercent;
  const color = Number.isFinite(pct) ? QB.usageColor(pct) : 'gray';
  let reset = '';
  if (win.resetsAt) {
    _countdowns.push({ id, resetsAt: win.resetsAt, provider: providerName(snap.provider) });
    const date = new Date(win.resetsAt);
    reset = `<span class="bar-cd" tabindex="0" data-tip="Reset · ${QB.esc(date.toLocaleString())}">
      <i class="clock-icon"></i><span id="${id}">${countdown(win.resetsAt)}</span> to reset</span>`;
  }
  return `<div class="bar-group" data-limit="${isWeek ? 'weekly' : 'fiveHour'}">
    <div class="bar-meta">
      <strong class="c-${color}">${Number.isFinite(pct) ? Math.round(pct) + '%' : '—'}</strong>
      <b>${isWeek ? 'Weekly' : '5-hour'}</b>${reset}
    </div>
    ${meterHtml(win)}
    ${isWeek ? budgetSummary(snap) : windowInsightHtml(win, snap)}
  </div>`;
}

function headerHtml(snap, name, acctIdx, status) {
  const plan = snap.planType?.replace(/^default_claude_/, '').replace(/_/g, ' ');
  const account = (snap.liveAccount || snap.identity?.email) && (QB.settings?.anonymizeAccounts !== false
    ? `Account ${acctIdx}` : snap.liveAccount?.alias || snap.identity?.email || `Account ${acctIdx}`);
  const editor = QB.accountEditor?.accountButton(snap.liveAccount, account, name + ' · Primary CLI', 'prov-account', snap.identity?.email);
  const label = status ? '' : budgetTitle(snap);
  return `<div class="card-head">
    <i class="drag-dots" aria-hidden="true" data-tip="Drag to reorder, or focus the card and use Alt + arrow keys."></i>
    ${providerIconHtml(snap.provider)}<h2 class="prov-name">${QB.esc(name)}</h2>
    ${plan ? `<span class="qb-tag prov-plan" data-tip="${QB.esc(snap.planType)}">${QB.esc(plan)}</span>` : ''}
    ${editor || (account ? `<span class="prov-account" tabindex="0" data-tip="${QB.esc(account)}">${QB.esc(account)}</span>` : '')}
    ${snap.status === 'stale' ? staleLabel(snap) : ''}
    ${status || `<button data-wb-toggle="wbc-${QB.esc(snap.provider)}" class="card-detail" aria-label="${QB.esc(name)} · ${label}" data-tip="${label}"><i class="qb-chevron"></i></button>`}
  </div>`;
}

function costInfoHtml(cost) {
  if (!cost) return '';
  const token = cost.tokenUsage;
  const lines = [];
  if (token) {
    for (const [label, value] of [
      ['Input', token.inputTokens], ['Output', token.outputTokens],
      ['Cache read', token.cacheReadTokens], ['Cache write', token.cacheCreationTokens],
      ['Total', token.totalTokens],
    ]) {
      if (Number.isFinite(value)) lines.push(`${label} · ${value.toLocaleString('en-US')}`);
    }
    if (lines.length) lines.push('');
  }
  lines.push('Provider costs use rolling time. Quick stats include local calendar days and archived usage.');
  return `<i tabindex="0" class="info-icon b-token-info" aria-label="Token breakdown and cost window" data-tip="${QB.esc(lines.join('\n'))}">i</i>`;
}

function renderStandard(snap, name, delay, acctIdx) {
  const fiveH = snap.windows.find(w => w.name === 'fiveHour');
  const weekly = snap.windows.find(w => w.name === 'weekly');
  const effective = effectiveUsageWindow(fiveH, weekly);
  const other = snap.windows.filter(w => w !== fiveH && w !== weekly && !(w.name === 'credits' && snap.amounts?.length));
  const pace = snap.status === 'ok' ? weekly?.pace : null;
  const extra = other.map(w => `<div class="qb-row bar-sub-row"><span>${QB.esc(w.label || w.name)}</span><b>${Number.isFinite(w.usedPercent) ? Math.round(w.usedPercent) + '%' : '—'}</b></div>`).join('');
  const cost = snap.costFactor;
  const paceHtml = pace ? `<span class="weekly-stage ${paceClass(pace.stage)}" tabindex="0" data-tip="Weekly pace · ${QB.esc(paceLabel(pace.stage))}">${QB.esc(paceLabel(pace.stage))}</span>` : '';
  return `<article class="provider-card" ${providerCardAttrs(snap.provider)} style="${delay}">
    <div class="card-body">
      ${headerHtml(snap, name, acctIdx)}
      <span class="sr-only">Highest usage · ${effectiveUsageLabel(effective)}</span>
      ${quotaHtml(snap, fiveH)}${quotaHtml(snap, weekly)}${extra}
      ${QB.liveDetails?.summary(snap) ?? ''}
      ${!snap.windows.length && !snap.scopedLimits?.length && !snap.amounts?.length ? '<div class="no-reading">No quota readings available</div>' : ''}
      ${QB.liveDetails?.serviceSlot(snap.provider) ?? ''}
    </div>
    ${budgetDetailHtml(snap, weekly)}
    ${cost || pace || snap.status === 'error' ? `<div class="badges">
      ${costBadgeHtml(cost)}${windowBadgeHtml(cost)}${paceHtml}
      ${snap.status === 'error' ? '<span class="qb-tag warn">Refresh failed</span>' : ''}
      ${costInfoHtml(cost)}
    </div>` : ''}
    ${noticeHtml(snap)}
  </article>`;
}

function renderCard(snap, idx, acctIdx) {
  const name = providerName(snap.provider);
  const auth = snap.status === 'not_authenticated';
  if (!auth && (snap.status !== 'error' || snap.windows.length)) return renderStandard(snap, name, '', acctIdx);
  const reason = auth ? (/expired/i.test(snap.errorMessage || '') ? 'Token expired' : 'Not authenticated') : 'Connection failed';
  const tip = auth ? (snap.provider === 'claude' ? 'Open the tray menu and choose the Claude login option.' : 'Sign in through the Codex app or CLI.') + ' Local history remains available.'
    : 'Check the network and proxy settings, then refresh both providers.';
  return `<article class="provider-card card-status-row" ${providerCardAttrs(snap.provider)}>
    ${headerHtml(snap, name, acctIdx, `<span class="qb-tag warn">${reason}</span>`)}
    <strong>${auth ? 'Sign in to restore live limits' : 'No quota readings available'}</strong>
    <p>${tip}</p>
    ${!auth && snap.errorMessage ? `<p class="b-warn">${QB.esc(snap.errorMessage.slice(0, 160))}</p>` : ''}
    ${QB.liveDetails?.source(snap) ?? ''}
    ${QB.liveDetails?.serviceSlot(snap.provider) ?? ''}
    <button class="qb-link" data-live-action="${auth ? 'roots' : 'settings'}">${auth ? 'Review data roots' : 'Network settings'}<i class="qb-chevron"></i></button>
  </article>`;
}

function noticeHtml(snap) {
  const name = QB.esc(providerName(snap.provider));
  if (snap.status === 'stale') {
    const measured = Date.parse(snap.measuredAt);
    const time = Number.isFinite(measured)
      ? new Date(measured).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : 'unknown';
    return `<div class="reading-note qb-row">
      <span class="muted" tabindex="0" data-tip="Quota values may have changed.">Last reading ${QB.esc(time)}${QB.liveDetails?.failure(snap) ?? ''}</span>
      <button class="qb-btn" data-live-action="refresh" aria-label="Refresh now · ${name} and other providers">Refresh now</button></div>`;
  }
  const warning = quotaWarning(snap.windows.find(w => w.name === 'fiveHour'));
  return warning ? `<div class="reading-note">
    <p class="${warning.critical ? 'b-bad' : 'b-warn'}">${QB.esc(warning.message)}</p>
    <button class="qb-link" data-live-action="alerts">Alert rules<i class="qb-chevron"></i></button></div>` : '';
}

function showDetail(provider, focus = false) {
  const dashboard = document.getElementById('view-dashboard');
  const head = document.getElementById('live-head');
  const eligible = _snapshots.filter(s => s.status !== 'not_authenticated' && (s.status !== 'error' || s.windows.length));
  const snap = eligible.find(s => s.provider === provider);
  _detail = snap?.provider ?? null;
  const detailChanged = dashboard.classList.contains('details-open') !== !!snap;
  dashboard.classList.toggle('details-open', !!snap);
  if (detailChanged) {
    QB.refreshAccounts?.();
    QB.refreshAgents?.();
  }
  for (const card of dashboard.querySelectorAll('[data-provider-card]')) {
    const selected = !!snap && card.dataset.provider === provider;
    card.hidden = !!snap && !selected;
    const pane = card.querySelector('[data-budget-detail]');
    if (pane) pane.hidden = !selected;
    for (const btn of card.querySelectorAll('[data-wb-toggle]')) {
      btn.setAttribute('aria-controls', btn.dataset.wbToggle);
      btn.setAttribute('aria-expanded', String(selected));
    }
  }
  if (snap) {
    head.innerHTML = `<h1>${budgetTitle(snap)}</h1>
      <button class="qb-btn" data-live-action="back"><i class="qb-chevron back"></i>Usage limits</button>
      <div class="qb-segment">${eligible.map(s =>
        `<button data-wb-toggle="wbc-${QB.esc(s.provider)}" aria-pressed="${s === snap}" class="${s === snap ? 'active' : ''}">${QB.esc(providerName(s.provider))}</button>`
      ).join('')}</div>`;
    _wbCharts[provider]?.resize?.();
    if (focus && (!snap.windowBudget || snap.windowBudget.learning) && !_budgetReadings.has(provider)) {
      _wbDataPromise = null;
      QB.clearPortableDataRetry('window-budget');
      void hydrateWindowBudgets(_snapshots, ++_wbGeneration);
    }
  } else {
    const health = eligible.length !== _snapshots.length
      ? '<div class="qb-row"><button class="qb-link" data-live-action="history">View history</button><button class="qb-btn" data-live-action="refresh">Refresh now</button></div>'
      : eligible.some(s => s.status === 'stale') ? ''
      : '<div class="qb-row muted"><span class="marker-key">Elapsed time</span><span id="next-reset"></span></div>';
    head.innerHTML = '<h1>Usage limits</h1>' + health;
    tick();
  }
  if (focus) {
    dashboard.scrollTop = 0;
    (snap ? head.querySelector('button') : dashboard.querySelector('[data-provider-card]'))?.focus();
    try {
      localStorage.setItem('windowBudgetOpen', snap ? '1' : '0');
      if (snap) localStorage.setItem('windowBudgetProvider', provider);
    } catch { /* Storage can be disabled. */ }
  }
}

QB.toggleWindowBudget = function toggleWindowBudget(id) {
  const provider = id.replace(/^wbc-/, '');
  showDetail(_detail === provider ? null : provider, true);
};

let _liveDelegatesBound = false;
function bindLiveDelegates() {
  if (_liveDelegatesBound) return;
  _liveDelegatesBound = true;
  const dashboard = document.getElementById('view-dashboard');
  dashboard.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.budgetMode) {
      const { budgetFor: id, budgetMode: mode } = button.dataset;
      _budgetMode.set(id, mode);
      for (const option of button.parentElement.querySelectorAll('[data-budget-mode]')) {
        option.setAttribute('aria-pressed', String(option === button));
        option.classList.toggle('active', option === button);
      }
      const budget = _budgetReadings.get(id);
      if (budget) drawBudget(budget.snap, budget.d);
      return;
    }
    if (button.dataset.service) {
      const url = button.dataset.service === 'claude' ? 'https://status.claude.com/' : 'https://status.openai.com/';
      void QB.ipc.invoke('shell:open-url', url);
      return;
    }
    if (button.dataset.wbToggle) {
      const provider = button.dataset.wbToggle.replace(/^wbc-/, '');
      if (provider !== _detail) showDetail(provider, true);
      return;
    }
    switch (button.dataset.liveAction) {
      case 'back': showDetail(null, true); break;
      case 'refresh': document.getElementById('btn-refresh').click(); break;
      case 'settings': document.getElementById('btn-settings').click(); break;
      case 'service-settings': {
        document.getElementById('btn-settings').click();
        const toggle = document.getElementById('tog-service-status');
        toggle.scrollIntoView({ block: 'center' });
        toggle.focus({ preventScroll: true });
        break;
      }
      case 'roots': QB.openTab('system', 'roots'); break;
      case 'alerts': QB.openTab('notifications', 'rules'); break;
      case 'history': QB.openTab('history'); break;
    }
  });
  dashboard.addEventListener('keydown', event => {
    if (_detail && event.key === 'Escape') { event.preventDefault(); showDetail(null, true); }
  });
}

// The cards are replaced on every reading. Match visible meters by provider and limit.
function visibleMeters(container) {
  const meters = new Map();
  if (!QB.liveLayout?.active() || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return meters;
  for (const group of container.querySelectorAll('[data-limit]')) {
    const key = group.closest('[data-provider]').dataset.provider + ':' + group.dataset.limit;
    meters.set(key, { bar: group.querySelector('.bar-fill'), value: group.querySelector('strong') });
  }
  return meters;
}

function animateReadings(container, previous) {
  if (!previous.size) return;
  for (const [key, { bar, value }] of visibleMeters(container)) {
    const old = previous.get(key);
    if (!old || [old.value, value].some(el => el.textContent === '—')) continue;
    const from = old.bar.style.getPropertyValue('--pct');
    const to = bar.style.getPropertyValue('--pct');
    if (from !== to) bar.animate([{ '--pct': from }, { '--pct': to }], { duration: 200, easing: 'ease-out' });
    if (old.value.textContent !== value.textContent) {
      value.animate([{ backgroundColor: 'color-mix(in srgb, var(--prov) 20%, transparent)',
        color: 'color-mix(in srgb, var(--prov) 35%, white)' }, {}], { duration: 220, easing: 'ease-out' });
    }
  }
}

QB.renderLive = function renderLive(snapshots) {
  const el = document.getElementById('content');
  bindLiveDelegates();
  for (const provider of Object.keys(_wbCharts)) {
    _wbCharts[provider].destroy();
    delete _wbCharts[provider];
  }
  QB.portalTip?.hide();
  const wbGen = ++_wbGeneration;
  _budgetReadings.clear();
  QB.clearPortableDataRetry('window-budget');
  _wbDataPromise = null;
  if (_detachProviderDrag) { _detachProviderDrag(); _detachProviderDrag = null; }
  stopCd();
  _countdowns = [];
  _snapshots = snapshots || [];
  if (!_snapshots.length) showDetail(null);
  if (snapshots === null) {
    el.innerHTML = '<div class="empty"><div class="spinner"></div></div>';
    return;
  }
  if (!snapshots || snapshots.length === 0) {
    el.innerHTML = '<div class="empty"><span>No provider data</span></div>';
    return;
  }
  const orderedSnapshots = orderSnapshots(snapshots);
  const providerSeq = {};
  const cards    = orderedSnapshots.map((snap, i) => {
    providerSeq[snap.provider] = (providerSeq[snap.provider] || 0) + 1;
    return renderCard(snap, i + 1, providerSeq[snap.provider]);
  }).join('');
  const previous = visibleMeters(el);
  el.innerHTML = cards;
  animateReadings(el, previous);
  _snapshots = orderedSnapshots;
  if (!_restored) {
    _restored = true;
    try {
      if (localStorage.getItem('windowBudgetOpen') === '1') {
        _detail = localStorage.getItem('windowBudgetProvider') || orderedSnapshots.find(s => s.windowBudget)?.provider;
      }
    } catch { /* Storage can be disabled. */ }
  }
  showDetail(_detail);
  QB.liveDetails?.refreshStatus();
  if (QB.providerOrderDrag?.attach) {
    _detachProviderDrag = QB.providerOrderDrag.attach(el, {
      onCommit: async (nextOrder) => {
        const saved = await QB.ipc.invoke('settings:save', { providerOrder: nextOrder });
        const providerOrder = Array.isArray(saved?.providerOrder) ? saved.providerOrder : nextOrder;
        QB.settings = { ...(QB.settings || {}), providerOrder };
        return { providerOrder };
      },
    });
  }
  void hydrateWindowBudgets(orderedSnapshots, wbGen);
  _cdTimer = setInterval(tick, 1000);
};

QB.__liveTest = {
  effectiveUsageWindow,
  effectiveUsageLabel,
  orderSnapshots,
  renderStandard,
};

})();
