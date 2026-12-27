/* global QB */
'use strict';

(function () {
  function groupStats(pathIds, appPaths) {
    const paths = appPaths.filter(p => pathIds.includes(p.id));
    const items = paths.filter(p => p.exists);
    const bytes = items.reduce((sum, p) => sum + p.totalBytes, 0);
    const empty = paths.length === pathIds.length && paths.every(p => p.exists === false);
    const label = empty ? 'Nothing to delete' : !items.length ? 'Size unavailable'
      : `${items.length} ${items.length === 1 ? 'item' : 'items'} · ${fmtBytes(bytes)}`;
    return { bytes, empty, label };
  }

  function deleteGroupRow(group, appPaths) {
    const stats = groupStats(group.pathIds, appPaths);
    return `<button type="button" class="sys-delete-row" aria-pressed="false" data-delete-group="${QB.esc(group.id)}">
      <div class="sys-del-check-box">
        <svg class="sys-del-check-mark" width="10" height="10" viewBox="0 0 10 10" fill="none"
          stroke="var(--green)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2 5l2.5 2.5L8 3"/>
        </svg>
      </div>
      <div class="sys-del-info">
        <div class="sys-del-label">${QB.esc(group.label)}</div>
        <div class="sys-del-note">${QB.esc(group.note)}</div>
      </div>
      <div class="sys-del-size">${stats.label}</div>
    </button>`;
  }

  async function openPath(target) {
    try {
      const result = await QB.ipc.invoke('system:open-path', target);
      if (!result?.ok) console.error('system:open-path failed', result?.error);
    } catch (e) {
      console.error('system:open-path failed', e);
    }
  }

  function dsRow(label, info) {
    const s = info?.status ?? null;
    const [text, badge] = !s ? ['Not loaded yet', ''] : s.ok && s.source === 'live'
      ? ['Downloaded', 'good'] : s.source === 'offline' ? ['Offline mode', ''] : ['Fallback', 'warn'];
    const openFile = sourceOpenFile(info);
    const meta = [s?.detail, s?.error].filter(Boolean).join(' · ');
    return `<div class="sys-source">
      <span>${QB.esc(label)}</span>
      <span class="qb-tag ${badge}" ${meta ? `data-tip="${QB.esc(meta)}" tabindex="0"` : ''}>${text}</span>
      <span class="muted">${s?.at ? `${badge === 'good' ? 'Refreshed' : 'Checked'} ${formatDateTime(s.at)}` : '—'}</span>
      <button class="sys-open-btn" ${openFile ? `data-open-path="${QB.esc(openFile.path)}"` : 'disabled'}
              data-tip="${openFile ? `Open ${QB.esc(openFile.label)}` : 'No local file yet'}" aria-label="Open data source file">
        ${folderIcon()}
      </button>
    </div>`;
  }

  function sourceOpenFile(info) {
    if (info?.dataFile?.exists) return { path: info.dataFile.path, label: 'data file' };
    if (info && Object.prototype.hasOwnProperty.call(info, 'dataFile')) return null;
    if (info?.statusFile?.exists) return { path: info.statusFile.path, label: 'status file' };
    return null;
  }

  function dataSourcesPanelHtml(ds) {
    return `<section class="qb-panel sys-sources">
      <h2 tabindex="0" data-tip="Downloaded means the last remote refresh succeeded. Fallback uses cached or built-in prices. Offline mode uses local data.">Pricing &amp; FX data</h2>
      ${dsRow('LiteLLM model prices', ds?.litellm)}
      ${dsRow('FX rates · EUR to USD', ds?.fx)}
    </section>`;
  }

  function kpi(label, value, sub) {
    return `<div class="sys-kpi" tabindex="0" data-tip="${QB.esc(sub)}">
      <div class="muted">${QB.esc(label)}</div>
      <strong>${QB.esc(value)}</strong>
    </div>`;
  }

  function agentCard(agent) {
    return `<div class="qb-row sys-agent-card">
      <img class="sys-agent-logo" src="${QB.esc(agent.logo)}" alt="" draggable="false">
      <div>
        <b tabindex="0" data-tip="${QB.esc(agent.vendor)} · ${QB.esc(statusLabel(agent.status))}">${QB.esc(agent.name)}</b>
        <div class="muted">${fmtCount(agent.totals.fileCount)} files · ${fmtBytes(agent.totals.totalBytes)}</div>
      </div>
      <button class="qb-link" data-paths="${QB.esc(agent.id)}">Paths <i class="qb-chevron"></i></button>
    </div>`;
  }

  function categoryCard(category, peak) {
    return `<div class="sys-cat" tabindex="0" data-tip="${fmtCount(category.fileCount)} files">
      <span>${QB.esc(category.label)}</span>
      <span class="an-track"><i style="width:${100 * category.totalBytes / peak}%"></i></span>
      <span>${fmtBytes(category.totalBytes)}</span>
    </div>`;
  }

  function displayPath(path, source) {
    if (source !== 'default' && source !== 'app') return path;
    const relative = path.replaceAll('\\', '/');
    const start = relative.search(/\/(?:\.claude|\.codex|\.config\/claude|\.quotabar-win)(?:\/|$)/i);
    return start < 0 ? path : '~' + relative.slice(start);
  }

  function pathRow(item, owner) {
    const meta = item.exists ? fmtBytes(item.totalBytes) : 'Not found';
    const title = [item.path, owner, categoryLabel(item.category), item.source, item.active ? 'active' : '', `${fmtCount(item.fileCount)} files`].filter(Boolean).join(' · ');
    const label = /[\\/]archived_sessions$/i.test(item.path) ? 'Archived sessions' : item.label;
    return `<div class="sys-path-row">
      <div class="sys-path-label" tabindex="0" data-tip="${QB.esc(title)}">
        <b>${QB.esc(label)}</b>
        <div class="sys-path-value muted">${QB.esc(displayPath(item.path,owner === 'QuotaBar' ? 'app' : item.source))}</div>
      </div>
      <span class="muted">${QB.esc(meta)}</span>
      <button class="sys-open-btn" ${item.openPath ? `data-open-path="${QB.esc(item.openPath)}"` : 'disabled'}
              data-tip="${item.openPath ? 'Open in Explorer' : 'Path not found'}" aria-label="Open ${QB.esc(label)} in Explorer">
        ${folderIcon()}
      </button>
    </div>`;
  }

  function statusLabel(status) {
    return ({ connected: 'Connected', detected: 'Data', not_found: 'Missing' })[status] ?? status;
  }

  function categoryLabel(category) {
    return ({ logs: 'Logs', credentials: 'Credentials', config: 'Config', cache: 'Cache' })[category] ?? category;
  }

  function fmtCount(n) {
    if (!n) return '0';
    return Number(n).toLocaleString('en-US');
  }

  function fmtBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB'];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit++;
    }
    const digits = unit === 0 ? 0 : value >= 10 ? 1 : 2;
    return `${value.toFixed(digits)} ${units[unit]}`;
  }

  function fmtSeconds(ms) {
    const seconds = Math.max(0, Number(ms) || 0) / 1000;
    return `${seconds < 10 ? seconds.toFixed(2) : seconds.toFixed(1)} s`;
  }

  function fmtOptionalSeconds(ms) {
    return typeof ms === 'number' && Number.isFinite(ms) ? fmtSeconds(ms) : '—';
  }

  function uniqueStrings(values) {
    const seen = new Set();
    const out = [];
    for (const value of values) {
      const trimmed = String(value || '').trim();
      if (!trimmed) continue;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(trimmed);
    }
    return out;
  }

  function newestDate(values) {
    return values.filter(Boolean).sort().pop() ?? null;
  }

  function formatDateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return d.toLocaleString('en-US', {
      day: '2-digit', month: '2-digit', year: '2-digit',
      hour: '2-digit', minute: '2-digit',
    });
  }

  function relativeTime(iso) {
    const ms = Date.now() - new Date(iso).getTime();
    if (!isFinite(ms)) return '—';
    const min = Math.max(0, Math.round(ms / 60000));
    if (min < 1) return 'just now';
    if (min < 60) return `${min} min`;
    const hours = Math.round(min / 60);
    if (hours < 48) return `${hours} h`;
    return `${Math.round(hours / 24)} d`;
  }

  function githubIcon() {
    return `<svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38
        0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13
        -.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66
        .07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15
        -.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82a7.65 7.65 0 0 1 2-.27
        c.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12
        .51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48
        0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/>
    </svg>`;
  }

  function folderIcon() {
    return `<svg width="13" height="13" viewBox="0 0 14 14" fill="none"
      stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M1.5 4.3h4l1.1 1.2h5.9v5.2a1.3 1.3 0 0 1-1.3 1.3H2.8a1.3 1.3 0 0 1-1.3-1.3V4.3Z"/>
      <path d="M1.5 4.4V3.2A1.2 1.2 0 0 1 2.7 2h2.4l1.2 1.2h5a1.2 1.2 0 0 1 1.2 1.2v1.1"/>
    </svg>`;
  }

  function refreshIcon() {
    return `<svg width="13" height="13" viewBox="0 0 14 14" fill="none"
      stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M1.5 7a5.5 5.5 0 0 1 9.9-3.3"/>
      <path d="M11 2.2 13 4l-2 1.8"/>
      <path d="M12.5 7a5.5 5.5 0 0 1-9.9 3.3"/>
      <path d="M3 11.8 1 10l2-1.8"/>
    </svg>`;
  }

  function warnIcon() {
    return `<svg width="13" height="13" viewBox="0 0 14 14" fill="none"
      stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M7 1.5L12.5 11H1.5L7 1.5Z"/>
      <path d="M7 5.5v2.5M7 9.5v.5"/>
    </svg>`;
  }

  function trashIcon() {
    return `<svg width="12" height="12" viewBox="0 0 14 14" fill="none"
      stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M2 4h10M5 4V2.5a.5.5 0 0 1 .5-.5h3a.5.5 0 0 1 .5.5V4M12 4l-.8 7.5a1 1 0 0 1-1 .9H3.8a1 1 0 0 1-1-.9L2 4"/>
    </svg>`;
  }

  function plusIcon() {
    return `<svg width="13" height="13" viewBox="0 0 14 14" fill="none"
      stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
      <path d="M7 2.5v9M2.5 7h9"/>
    </svg>`;
  }

  function saveIcon() {
    return `<svg width="13" height="13" viewBox="0 0 14 14" fill="none"
      stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M2.2 2h8.1l1.5 1.5v8.3H2.2V2Z"/>
      <path d="M4 2v3.2h5.4V2M4.2 11.8V8h5.6v3.8"/>
    </svg>`;
  }

  QB.systemView = { displayPath, statusLabel, kpi, agentCard, fmtCount, fmtBytes, categoryCard, pathRow, openPath, folderIcon, fmtSeconds, fmtOptionalSeconds, uniqueStrings, newestDate, formatDateTime, relativeTime, githubIcon, refreshIcon, warnIcon, trashIcon, plusIcon, saveIcon, deleteGroupRow, groupStats, dataSourcesPanelHtml };
})();
