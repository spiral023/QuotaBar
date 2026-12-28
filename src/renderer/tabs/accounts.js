/* global QB */
'use strict';

(function () {
  // A full refresh starts a new generation. Within it, independent manual
  // responses may arrive in either order and contain stale copies of other rows.
  let generation = 0;
  let accountScope;
  const manual = new Map();
  const pending = new Set();
  let timer;
  const messages = {
    unavailable: 'Reading unavailable',
    expired: 'Sign in again in the CLI',
    missing: 'API key missing from app environment',
    limited: 'Rate limited · retrying later',
  };

  function timestamp(value) {
    return new Date(value).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function accountWarning(rows) {
    const issues = rows.filter(row => row.status !== 'ok');
    if (!issues.length) return '';
    const status = issues.every(row => row.measuredAt) ? 'stale' : 'unavailable';
    return `${issues.length} additional account${issues.length === 1 ? '' : 's'} ${status}`;
  }

  function accountRow(row) {
    const stale = row.status !== 'ok' && row.measuredAt;
    const waiting = row.retryAt > Date.now();
    const status = row.status === 'ok' ? '' : messages[row.status] || messages.unavailable;
    const time = row.measuredAt ? 'Last success ' + timestamp(row.measuredAt) : 'No successful reading yet';
    const note = [stale ? 'Stale' : '', status, waiting ? 'Retry after ' + timestamp(row.retryAt) : '', time].filter(Boolean).join(' · ');
    const busy = pending.has(row.id);
    const metrics = row.metrics.join(' · ');
    const compact = row.metrics.length && row.metrics.every(value => /^(5h|Week) [\d.]+% used$/.test(value))
      ? row.metrics.map(value => value.replace(/^Week /, 'Weekly ').replace(/(\.0)?% used$/, '%')).join(' · ') + ' used'
      : metrics;
    const action = row.id && row.status !== 'missing'
      ? `<button class="qb-link" data-refresh-account="${QB.esc(row.id)}" aria-label="Refresh ${QB.esc(row.label)}" ${waiting ? 'disabled' : ''} aria-busy="${busy}">${busy ? 'Checking…' : 'Refresh'}</button>` : '';
    const alias = QB.settings?.anonymizeAccounts === false && row.liveAccount?.alias;
    const label = alias ? row.label.split(' · ')[0] + ' · ' + alias : row.label;
    const source = ['codex', 'claude'].includes(row.provider) ? 'Additional CLI' : 'API key';
    const editor = QB.accountEditor?.accountButton(row.liveAccount, label, source, 'qb-link', row.label);
    return `<div class="linked-row"><strong>${editor || QB.esc(label)}</strong>
      <span class="linked-metrics ${row.status === 'ok' ? 'linked-ok' : 'muted'}">${QB.esc(metrics)}</span>
      <span class="linked-compact">${QB.esc(compact)}</span>
      ${action}<small class="${stale ? 'b-warn' : 'muted'}">${QB.esc(note)}</small></div>`;
  }

  QB.refreshAccounts = async function refreshAccounts(target) {
    const handle = typeof target === 'string' ? target : null;
    if (!handle) {
      generation++;
      manual.clear();
      pending.clear();
      clearTimeout(timer);
    }
    const id = generation;
    const panel = document.getElementById('linked-accounts');
    const list = document.getElementById('linked-readings');
    const s = QB.settings;
    const enabled = s?.additionalAccounts || s?.openRouterEnabled || s?.deepSeekEnabled;
    const scope = [s?.additionalAccounts, s?.openRouterEnabled, s?.deepSeekEnabled, s?.anonymizeAccounts].join(',');
    if (scope !== accountScope) {
      accountScope = scope;
      list.textContent = '';
      QB.setAccountWarning?.(enabled ? null : '');
    }
    panel.hidden = !enabled || !QB.liveLayout.shown('accounts');
    if (!enabled || !QB.liveLayout.active() || !QB.liveLayout.expanded('accounts')) {
      list.textContent = '';
      return;
    }
    if (!list.textContent) list.textContent = 'Checking accounts…';
    if (handle) {
      if (pending.has(handle)) return;
      pending.add(handle);
    }
    const delay = Math.max(60, s.pollIntervalSeconds || 120) * 1000;
    try {
      const received = handle ? await QB.ipc.invoke('accounts:get', handle) : await QB.ipc.invoke('accounts:get');
      if (id !== generation) return;
      if (handle) {
        pending.delete(handle);
        const updated = received.find(row => row.id === handle);
        if (updated) manual.set(handle, updated);
      }
      const rows = received.map(row => manual.get(row.id) ?? row);
      QB.setAccountWarning?.(accountWarning(rows));
      const lines = rows.map(accountRow);
      if (s.additionalAccounts && !rows.some(row => ['codex', 'claude'].includes(row.provider))) {
        lines.unshift('<p class="muted">No additional Claude or Codex logins found. Check your data roots.</p>');
      }
      const focus = document.activeElement?.dataset.refreshAccount;
      list.innerHTML = lines.join('');
      if (focus) list.querySelector('[data-refresh-account="' + CSS.escape(focus) + '"]')?.focus({ preventScroll: true });
      clearTimeout(timer);
      const retries = rows.filter(r => r.retryAt > Date.now()).map(r => r.retryAt - Date.now() + 100);
      timer = setTimeout(refreshAccounts, Math.min(delay, ...retries));
      return;
    } catch {
      if (id !== generation) return;
      pending.delete(handle);
      clearTimeout(timer);
      QB.setAccountWarning?.('Additional accounts unavailable');
      list.textContent = 'Could not load additional accounts.';
    }
    timer = setTimeout(refreshAccounts, delay);
  };

  document.addEventListener('visibilitychange', QB.refreshAccounts);
  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('linked-readings').onclick = event => {
      const button = event.target.closest('button[data-refresh-account]');
      if (!button || button.getAttribute('aria-busy') === 'true') return;
      button.setAttribute('aria-busy', 'true');
      button.textContent = 'Checking…';
      void QB.refreshAccounts(button.dataset.refreshAccount);
    };
    document.getElementById('linked-roots').onclick = () => QB.openTab('system', 'roots');
  });
})();
