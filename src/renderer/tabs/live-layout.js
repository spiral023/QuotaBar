/* global QB */
'use strict';

// The same layout is used by both window sizes. Compact Insights keeps its own disclosure.
(function () {
  const byId = id => document.getElementById(id);
  const dashboard = byId('view-dashboard');
  const dialog = byId('live-layout-dialog');
  const monitor = byId('agent-monitor');
  const stats = byId('right-panel');
  const layout = () => QB.settings?.liveLayout;
  const shown = key => !layout()?.hidden.includes(key);
  const expanded = key => shown(key) && !layout()?.collapsed.includes(key);
  const active = () => !!QB.settings && !dashboard.hidden && !document.hidden &&
    !dashboard.classList.contains('details-open') && QB.windowVisible !== false;
  let saved;
  let writes = Promise.resolve();
  let revision = 0;

  function apply() {
    const current = layout();
    dashboard.classList.toggle('no-costs', !current.showCosts);
    monitor.hidden = !shown('agents');
    monitor.open = expanded('agents');
    byId('insights-panel').hidden = !shown('stats');
    stats.hidden = !shown('stats');
    stats.classList.toggle('compact-expanded', current.compactStatsOpen && QB.settings.insightsPanelOpen);
    byId('ins-sparkline').setAttribute('aria-expanded', String(stats.classList.contains('compact-expanded')));
    for (const button of dashboard.querySelectorAll('[data-fold]')) {
      const key = button.dataset.fold;
      const open = expanded(key);
      button.setAttribute('aria-expanded', String(open));
      byId(button.getAttribute('aria-controls')).classList.toggle('folded', !open);
      button.closest('.qb-row').classList.toggle('is-folded', !open);
    }
  }

  function refresh(previous) {
    const changed = key => !previous || previous.hidden.includes(key) !== !shown(key)
      || previous.collapsed.includes(key) !== layout().collapsed.includes(key);
    if (changed('agents') || changed('advisor')) {
      QB.planner.update({});
      void QB.refreshAgents();
    }
    if (changed('accounts')) void QB.refreshAccounts();
    if (changed('stats')) QB.refreshLiveStats?.();
  }

  function persist(next) {
    const previous = layout();
    const id = ++revision;
    QB.settings.liveLayout = next;
    apply();
    refresh(previous);
    byId('layout-error').hidden = true;
    // Keep rapid toggles ordered. Only the most recent request may roll the UI back.
    writes = writes.then(async () => {
      try {
        const result = await QB.ipc.invoke('settings:save', { liveLayout: next });
        saved = result.liveLayout;
      } catch {
        if (revision !== id) return;
        QB.settings.liveLayout = saved;
        apply();
        refresh(next);
        byId('layout-error').hidden = false;
      }
    });
  }

  function toggle(key) {
    const prev = layout();
    if (!prev) return;
    const collapsed = expanded(key) ? [...prev.collapsed, key] : prev.collapsed.filter(k => k !== key);
    persist({ ...prev, collapsed });
  }

  function openDialog() {
    if (!layout()) return;
    for (const box of dialog.querySelectorAll('[data-panel]')) box.checked = shown(box.dataset.panel);
    byId('layout-costs').checked = layout().showCosts;
    dialog.showModal();
  }

  for (const button of dashboard.querySelectorAll('[data-fold]')) {
    button.addEventListener('click', () => toggle(button.dataset.fold));
  }
  monitor.addEventListener('toggle', () => {
    if (layout() && shown('agents') && monitor.open !== expanded('agents')) toggle('agents');
  });
  byId('live-customize').onclick = openDialog;
  byId('layout-dismiss').onclick = () => dialog.close();
  byId('layout-cancel').onclick = () => dialog.close();
  byId('layout-all').onclick = () => {
    for (const box of dialog.querySelectorAll('input')) box.checked = true;
  };
  byId('layout-save').onclick = () => {
    const hidden = Array.from(dialog.querySelectorAll('[data-panel]:not(:checked)'), box => box.dataset.panel);
    dialog.close();
    persist({ ...layout(), hidden, showCosts: byId('layout-costs').checked });
  };

  QB.liveLayout = {
    init() {
      saved = layout();
      if (!saved) return;
      apply();
      byId('live-customize').disabled = false;
    },
    shown, expanded, active, apply,
    compact(open) { persist({ ...layout(), compactStatsOpen: open }); },
  };
  QB.ipc.on('window:visibility', visible => {
    QB.windowVisible = visible;
    QB.refreshAgents();
    QB.refreshAccounts();
  });
})();
