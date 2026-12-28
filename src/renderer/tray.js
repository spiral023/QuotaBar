/* global QB */
'use strict';

const icons = {
  dashboard: 'M2 2h5v5H2zM10 2h5v5h-5zM2 10h5v5H2zM10 10h5v5h-5z',
  refresh: 'M2 7a6.5 6.5 0 0 1 12-2L15 7m0-5v5h-5M15 10a6.5 6.5 0 0 1-12 2l-1-2m0 5v-5h5',
  startup: 'M1 4h3m4 0h8M1 9h8m4 0h3M1 14h3m4 0h8M4 2h4v4H4zM9 7h4v4H9zM4 12h4v4H4z',
  log: 'M3 1.5h7l4 4v10H3zM10 1.5v4h4M6 9h5m-5 3h4',
  rescan: 'M1.5 6V2h4M11 2h4v4M15 11v4h-4M5.5 15h-4v-4M2 8.5h13',
  config: 'M2 3h5l2 2h6v9H2z',
  install: 'M8 1v10m-4-4 4 4 4-4M2 11v4h12v-4',
  exit: 'M8.5 1v7M4.6 3.5a6.5 6.5 0 1 0 7.8 0',
};

const symbols = {
  clock: 'M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 1 1 0-13ZM8 4.5V8l2.4 1.5',
  warn: 'M7 2.3a1.2 1.2 0 0 1 2 0L15 13a1 1 0 0 1-1 1.5H2A1 1 0 0 1 1 13ZM8 6v3.2M8 11.6v.2',
  ok: 'M2.5 8.5 6 12 13.5 4',
};

function symbol(key) {
  return `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor"
    stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${symbols[key]}"/></svg>`;
}

function limitRow(limit) {
  const hasValue = Number.isFinite(limit.percent);
  const number = hasValue ? `${limit.percent}%` : '—';
  const reset = limit.reset && limit.reset !== 'Resetting'
    ? `${symbol('clock')}<span class="sr-only">Resets in </span>${QB.esc(limit.reset)}`
    : QB.esc(limit.reset);
  const tip = limit.resetTime ? ` tabindex="0" data-tip="${QB.esc(limit.label)} reset · ${QB.esc(limit.resetTime)}"` : '';
  const meter = hasValue ? `<progress aria-hidden="true" max="100" value="${Math.max(0, Math.min(100, limit.percent))}"></progress>` : '<span></span>';
  return `<div class="tray-limit${limit.primary ? ' primary' : ''}">
    <span>${QB.esc(limit.label)}</span>${meter}
    <strong>${number}</strong><span class="tray-reset"${tip}>${reset}</span>
  </div>`;
}

function detail(label, value) {
  return `<div class="tray-detail"><span>${label}</span><span>${QB.esc(value)}</span></div>`;
}

function providerRow(provider) {
  const logo = provider.id === 'claude' ? 'claude' : 'codex';
  const week = provider.weekly;
  const showShort = provider.shortFirst && !provider.status;
  const showWeek = !showShort && !provider.status && week?.forecast;
  const weeklyLabel = provider.limits.length > 1 ? 'Weekly · ' : '';
  const status = provider.status || (showShort ? `5-hour · ${provider.shortForecast}` : showWeek ? weeklyLabel + week.forecast : '');
  const warn = provider.status || showShort || week?.warning;
  const badge = status ? `<span class="tray-status ${warn ? 'warn' : 'good'}">
    ${symbol(warn ? 'warn' : 'ok')}${QB.esc(status)}</span>` : '';
  const hint = provider.hint ? QB.esc(provider.hint) : '';
  const limits = provider.limits.map(limitRow).join('');
  const details = [];
  for (const [index, notice] of (provider.notices ?? []).entries()) {
    const warning = index === 0 && provider.modelWarning;
    details.push(`<div class="tray-notice${warning ? ' ' + QB.esc(warning) : ''}">${QB.esc(notice)}</div>`);
  }
  if (provider.shortForecast && !showShort) details.push(detail('5-hour forecast', provider.shortForecast));
  if (week) {
    const showForecast = !showWeek && week.forecast;
    details.push(detail('Weekly pace', showForecast ? `${week.pace} · ${week.forecast}` : week.pace));
  }
  if (provider.cost) details.push(detail('API equivalent', provider.cost));
  return `<section class="tray-provider qb-panel ${logo}">
    <div class="qb-row">
      <img width="20" height="20" src="../../logos/${logo}.png" alt="">
      <h2>${QB.esc(provider.name)}</h2>${badge}
    </div>
    ${provider.login ? `<button class="qb-link" data-command="login">${hint}</button>` : hint ? `<p>${hint}</p>` : ''}
    ${limits ? `<div class="tray-limits">${limits}</div>` : ''}
    ${details.length ? `<div class="tray-details">${details.join('')}</div>` : ''}
  </section>`;
}

const shortLabels = { rescan: 'Rescan data', config: 'Config folder' };

function actionButton(item) {
  const check = item.id === 'startup';
  return `<button data-command="${item.id}" aria-label="${QB.esc(item.label)}" ${check ? `role="switch" aria-checked="${item.checked}"` : ''}>
    <svg width="16" height="16" viewBox="0 0 17 17" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="${icons[item.id]}"/>
    </svg>
    ${QB.esc(shortLabels[item.id] || item.label)}
    ${check ? '<span class="tgl-track"></span>' : ''}
  </button>`;
}

function actionGroups(buttons) {
  const byId = new Map(buttons.map(b => [b.id, b]));
  const group = (...ids) => ids.filter(id => byId.has(id)).map(id => actionButton(byId.get(id))).join('');
  return `<div class="tray-main">${group('dashboard', 'refresh')}</div>
    <div class="tray-tools">${group('log', 'rescan', 'config')}</div>
    ${group('install')}
    <div class="tray-controls">${group('startup', 'exit')}</div>`;
}

QB.portalTip.bindDataTips(document.getElementById('providers'), '[data-tip]');
document.body.addEventListener('scroll', () => QB.portalTip.hide());

function pinnedRow(pin) {
  if (!pin) return '';
  const timestamp = ms => new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  const last = pin.measuredAt ? 'Last success ' + timestamp(pin.measuredAt) : 'No successful reading';
  const retry = pin.retryAt > Date.now() ? 'Retry after ' + timestamp(pin.retryAt) : '';
  const full = [...pin.metrics, last, retry].filter(Boolean).join('\n');
  const text = pin.metrics.slice(0, 2).join(' · ');
  const note = [pin.source, pin.status].filter(Boolean).join(' · ');
  return `<section class="tray-pin qb-panel" tabindex="0" data-tip="${QB.esc(full)}">
    <div class="qb-row"><strong>Pinned · ${QB.esc(pin.label)}</strong><span>${QB.esc(note)}</span></div>
    ${text ? `<p>${QB.esc(text)}${pin.metrics.length > 2 ? ' · +' + (pin.metrics.length - 2) : ''}</p>` : ''}
  </section>`;
}

QB.ipc.on('tray:state', ({ providers, buttons, updated, opening, revision, pin }) => {
  QB.portalTip.hide();
  if (opening) {
    document.getElementById('tray-actions').classList.remove('keyboard');
    document.body.scrollTop = 0;
  }
  const active = opening ? 'dashboard' : document.activeElement?.dataset.command || 'dashboard';
  document.getElementById('updated').textContent = updated ? `Updated ${updated}` : '';
  document.getElementById('providers').innerHTML = pinnedRow(pin) + providers.map(providerRow).join('');
  document.getElementById('tray-actions').innerHTML = actionGroups(buttons);
  (document.querySelector(`[data-command="${active}"]`) || document.querySelector('[data-command="dashboard"]')).focus({ preventScroll: true });
  // Size the frameless popup after the bundled fonts have their final metrics.
  document.fonts.ready.then(() => {
    const height = Math.ceil(document.querySelector('main').getBoundingClientRect().height);
    QB.ipc.send('tray:ready', { height: Math.min(4096, height), revision });
  });
});

document.addEventListener('click', event => {
  const button = event.target.closest('[data-command]');
  if (button) QB.ipc.send('tray:command', button.dataset.command);
});

document.addEventListener('pointerdown', () => document.getElementById('tray-actions').classList.remove('keyboard'));
document.addEventListener('keydown', event => {
  document.getElementById('tray-actions').classList.add('keyboard');
  if (event.key === 'Escape') { QB.ipc.send('tray:dismiss'); return; }
  const buttons = [...document.querySelectorAll('[data-command]')];
  const index = buttons.indexOf(document.activeElement);
  const target = {
    ArrowUp: index - 1, ArrowDown: index + 1, ArrowLeft: index - 1,
    ArrowRight: index + 1, Home: 0, End: buttons.length - 1,
  }[event.key];
  if (target == null || !buttons.length) return;
  event.preventDefault();
  buttons[(target + buttons.length) % buttons.length].focus();
});
