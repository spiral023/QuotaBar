/* global QB */
'use strict';

(function () {
  let request = 0;
  let timer;
  const messages = {
    unavailable: 'Reading unavailable',
    expired: 'Sign in again in the CLI',
    missing: 'API key missing from app environment',
    limited: 'Rate limited · retrying later',
  };

  QB.refreshAccounts = async function refreshAccounts() {
    clearTimeout(timer);
    const id = ++request;
    const panel = document.getElementById('linked-accounts');
    const list = document.getElementById('linked-readings');
    const s = QB.settings;
    const enabled = s?.additionalAccounts || s?.openRouterEnabled || s?.deepSeekEnabled;
    panel.hidden = !enabled || document.hidden || document.getElementById('view-dashboard').hidden;
    if (panel.hidden) {
      list.textContent = '';
      return;
    }
    if (!list.textContent) list.textContent = 'Checking accounts…';
    try {
      const rows = await QB.ipc.invoke('accounts:get');
      if (id !== request) return;
      const lines = rows.map(row => {
        const text = row.status === 'ok' ? row.metrics.join(' · ') : messages[row.status] || messages.unavailable;
        return `<div class="qb-row"><strong>${QB.esc(row.label)}</strong><span class="${row.status === 'ok' ? 'linked-ok' : 'muted'}">${QB.esc(text)}</span></div>`;
      });
      if (s.additionalAccounts && !rows.some(row => ['codex', 'claude'].includes(row.provider))) {
        lines.unshift('<p class="muted">No additional Claude or Codex logins found. Check your data roots.</p>');
      }
      list.innerHTML = lines.join('');
    } catch {
      if (id !== request) return;
      list.textContent = 'Could not load additional accounts.';
    }
    timer = setTimeout(refreshAccounts, Math.max(60, s.pollIntervalSeconds || 120) * 1000);
  };

  document.addEventListener('visibilitychange', QB.refreshAccounts);
  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('linked-roots').onclick = () => QB.openTab('system', 'roots');
  });
})();
