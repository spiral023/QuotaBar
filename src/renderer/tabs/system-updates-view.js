/* global QB */
'use strict';
window.QB = window.QB || {};

QB.systemUpdatePanelHtml = function systemUpdatePanelHtml(u, variant) {
  const { refreshIcon, formatDateTime } = QB.systemView;
  const build = variant?.label || 'Unknown';
  const status = u?.status;
  const version = u?.newVersion || '';
  const map = {
    disabled: ['Development build', 'Automatic updates require an installed build.'],
    idle: u?.checkedAt ? ['Up to date', 'You are using the latest version.'] : ['Check for updates', 'No check completed yet.'],
    checking: ['Checking for updates…', ''],
    available: [`Update ${version} found`, 'Downloading in the background…'],
    downloading: [`Downloading ${version}…`, `${u?.downloadPercent}%`],
    ready: [`Version ${version} is ready`, 'Restart to apply the downloaded update.'],
    manual: [`Version ${version} is available`, 'Download the latest build to update manually.'],
    error: ['Update error', u?.error || ''],
  };
  const [title, sub] = map[status] || ['Update status unavailable', ''];
  const canCheck = !['disabled','checking','downloading','available'].includes(status);
  // Release notes are remote text. Never insert raw markup or follow links from the feed.
  const text = String(u?.releaseNotes ?? '').slice(0,4096)
    .replace(/<\/(?:li|p|h[1-6])>|<br\s*\/?>/gi,'\n')
    .replace(/<[^>]*>/g,'').trim();
  return `
    <section class="qb-panel">
      <div class="qb-row sys-version-head">
        <div class="titlebar-logo">
          <svg width="22" height="22" viewBox="0 0 22 22" fill="none" aria-hidden="true">
            <path d="M11 2L20 11L11 20L2 11Z" stroke="currentColor" stroke-width="3"/>
            <path d="M11 8L14 11L11 14L8 11Z" fill="currentColor"/>
          </svg>
          <span class="logo-name">QuotaBar</span>
        </div>
        <span class="qb-tag">${QB.esc(build)}</span>
        <span class="qb-tag">${QB.esc(u?.currentVersion || '—')}</span>
        <button class="qb-link" id="sys-github-link">GitHub repository <i class="qb-chevron"></i></button>
      </div>
      <div class="qb-row sys-update-row">
        <div aria-live="polite">
          <h3 class="sys-update-title">${QB.esc(title)}</h3>
          <div class="muted sys-update-sub">${QB.esc(sub)}</div>
        </div>
        ${status === 'ready' ? '<button class="qb-btn primary" id="sys-update-install">Restart now</button>' : ''}
        ${status === 'manual' ? '<button class="qb-btn primary" id="sys-update-download">Download on GitHub</button>' : ''}
      </div>
      <div class="qb-row sys-check-row">
        <span class="muted">${u?.checkedAt ? 'Last check · ' + formatDateTime(u.checkedAt) : ''}</span>
        <button class="qb-btn" id="sys-update-check" ${canCheck ? '' : 'disabled'}>${refreshIcon()} Check for updates</button>
      </div>
    </section>
    <section class="qb-panel sys-release">
      <div class="qb-row">
        <h2>${version ? `What’s new in ${QB.esc(version)}` : 'Release notes'}</h2>
        <button class="qb-link" id="sys-release-link">View release <i class="qb-chevron"></i></button>
      </div>
      ${text ? `<p>${QB.esc(text)}</p>` : ''}
      <p class="muted">${status === 'manual' || ['portable','zip'].includes(variant?.id)
        ? 'Portable builds use manual updates.'
        : status === 'disabled' ? 'Open the latest release on GitHub for the full change log.'
        : 'The installer also applies downloaded updates when QuotaBar closes.'}</p>
    </section>`;
};
