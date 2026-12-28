/* global QB */
'use strict';

(function () {
  const format = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  function date(value) {
    const time = typeof value === 'number' ? value : Date.parse(value);
    return Number.isFinite(time) && Math.abs(time) <= 8.64e15 ? format.format(time) : '';
  }
  function failure(snap) {
    const reason = snap.retryAt ? 'Rate limited' : snap.errorKind === 'dns' ? 'DNS failure'
      : ['TIMEOUT', 'ETIMEDOUT'].includes(snap.errorCode) ? 'Request timed out'
      : snap.errorKind === 'network' ? 'Network error' : '';
    return QB.esc([reason, snap.retryAt > Date.now() ? 'Retry after ' + date(snap.retryAt) : ''].filter(Boolean).map(s => ' · ' + s).join(''));
  }
  function source(snap) {
    const success = date(snap.status === 'ok' ? snap.updatedAt : snap.measuredAt);
    const cached = snap.status === 'stale' && snap.errorMessage === 'Showing cached data while refreshing';
    const origin = snap.provider === 'claude' ? 'Claude Code CLI login' : 'Codex CLI login';
    const last = success ? 'Last success ' + success : 'No successful reading';
    return `<div class="live-source muted">${origin}${cached ? ' · Cached' : ''} · ${QB.esc(last)}${failure(snap)}</div>`;
  }

  function summary(snap) {
    const limits = snap.scopedLimits ?? [];
    const amounts = snap.amounts ?? [];
    if (!limits.length && !amounts.length) return '';
    const primary = limits[0];
    const label = primary ? `${primary.label} ${primary.percent} used` : '';
    const more = limits.length > 1 ? ' · +' + (limits.length - 1) : '';
    const severity = primary?.usedPercent >= 95 ? 'b-bad' : primary?.usedPercent >= 80 ? 'b-warn' : '';
    const items = amounts.map(a => '<span>' + QB.esc(a.text) + '</span>').join('');
    return `<button type="button" class="live-summary" data-wb-toggle="wbc-${QB.esc(snap.provider)}" data-tip="View specific limits, balances and reset times">
      ${primary ? `<strong class="${severity}">${QB.esc(label)} <span class="muted">· ${QB.esc(primary.period + more)}</span></strong>` : ''}
      ${items}<i class="qb-chevron"></i></button>`;
  }

  const slot = provider => `<div class="live-service" data-service-for="${QB.esc(provider)}" hidden></div>`;
  function details(snap) {
    const limits = (snap.scopedLimits ?? []).map(item => {
      const cls = item.usedPercent >= 95 ? 'b-bad' : item.usedPercent >= 80 ? 'b-warn' : '';
      const reset = date(item.resetsAt);
      return `<div class="specific-limit"><span>${QB.esc(item.label)} · ${QB.esc(item.period)}</span>
        <b class="${cls}">${QB.esc(item.percent)} used</b>
        <span class="muted">${reset ? 'Resets ' + QB.esc(reset) : 'Reset unknown'}</span></div>`;
    });
    const amounts = (snap.amounts ?? []).map(item => {
      const expiry = date(item.expiresAt);
      const reset = date(item.resetsAt);
      const when = expiry ? 'Expires ' + expiry : reset ? 'Resets ' + reset : '';
      return `<div class="live-balance"><b>${QB.esc(item.text)}</b><span class="muted">${QB.esc(when)}</span></div>`;
    });
    return `<section class="qb-panel live-details">
      <h2>${limits.length ? 'Specific limits' : amounts.length ? 'Balance' : 'Data source'}</h2>
      ${limits.join('')}${amounts.join('')}
      ${source(snap)}${slot(snap.provider)}
      ${snap.windows.some(win => win.name === 'weekly') ? '<div class="live-source muted">Weekly charts and forecasts use local provider history across sign-ins.</div>' : ''}
      ${QB.accountEditor?.accountButton(snap.liveAccount, QB.settings?.anonymizeAccounts === false && snap.liveAccount?.alias || 'Account options',
        (snap.provider === 'codex' ? 'Codex' : 'Claude') + ' · Primary CLI', 'qb-link', snap.identity?.email) || ''}
      ${QB.settings?.serviceStatusEnabled ? '' : '<button class="qb-link" data-live-action="service-settings">Set up public service status<i class="qb-chevron"></i></button>'}
    </section>`;
  }

  const labels = {
    operational: 'Operational', incident: 'Incident', maintenance: 'Maintenance',
    other: 'Provider notice · impact unconfirmed', unknown: 'Status unavailable',
  };
  function statusHtml(provider, status) {
    const type = status ? labels[status.state] ?? labels.unknown : 'Checking…';
    const alert = status && ['incident', 'maintenance'].includes(status.state);
    const time = status?.reportedAt ? 'Updated ' + date(status.reportedAt) : status ? 'Checked ' + date(status.checkedAt) : '';
    const tip = 'Open the official ' + (provider === 'codex' ? 'OpenAI' : 'Anthropic') + ' status page. Public status is independent of this login.'
      + (status?.reportedAt ? '\nChecked ' + date(status.checkedAt) : '');
    const scope = [status?.component, status?.title].filter(Boolean).join(' · ');
    const tone = alert ? 'b-warn' : status?.state === 'operational' ? '' : 'unconfirmed';
    return `<button type="button" data-service="${QB.esc(provider)}" class="qb-link ${tone}" data-tip="${QB.esc(tip)}">Service · ${QB.esc(type)} ↗</button>
      <span class="muted">${QB.esc(time)}</span>${scope ? `<span class="service-info">${QB.esc(scope)}</span>` : ''}`;
  }

  let rows = null;
  let generation = 0;
  let next = 0;
  let timer;
  let pending = false;
  function paint() {
    document.querySelectorAll('[data-service-for]').forEach(node => {
      const name = node.dataset.serviceFor;
      node.hidden = !QB.settings?.serviceStatusEnabled;
      if (node.hidden) { node.textContent = ''; return; }
      const row = rows?.find(item => item.provider === name);
      const focused = node.contains(document.activeElement);
      node.innerHTML = statusHtml(name, row);
      if (focused) node.querySelector('button').focus({ preventScroll: true });
    });
  }
  async function refreshStatus() {
    clearTimeout(timer);
    if (!QB.settings?.serviceStatusEnabled) {
      generation++;
      rows = null;
      pending = false;
      next = 0;
      paint();
      return;
    }
    const dashboard = document.getElementById('view-dashboard');
    if (!dashboard || dashboard.hidden || document.hidden || QB.windowVisible === false) return;
    if (next <= Date.now()) rows = null;
    paint();
    if (pending) return;
    if (next > Date.now()) {
      timer = setTimeout(refreshStatus, next - Date.now());
      return;
    }
    const ticket = ++generation;
    pending = true;
    const result = await QB.ipc.invoke('service:get').catch(() => []);
    if (ticket !== generation) return;
    pending = false;
    rows = result?.length ? result : ['codex', 'claude'].map(provider => ({ provider, state: 'unknown', checkedAt: Date.now() }));
    paint();
    // Reopening Live can return a cached result. Use its original check time.
    const now = Date.now();
    const checked = Math.max(...rows.map(row => Number.isFinite(row.checkedAt) ? row.checkedAt : now));
    next = Math.max(now + 1000, Math.min(checked, now) + 300000);
    timer = setTimeout(refreshStatus, next - now);
  }
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', refreshStatus);
  QB.liveDetails = { details, summary, source, failure, serviceSlot: slot, refreshStatus, statusHtml };
})();
