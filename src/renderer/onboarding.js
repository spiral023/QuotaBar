'use strict';
const STATUS_BADGES = {
  connected: { cls: 'good', label: 'Connected' },
  detected:  { cls: 'warn',  label: 'Detected — not signed in' },
  not_found: { cls: '',   label: 'Not found' },
};

function esc(s) {
  return String(s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

async function loadAgents() {
  const list = document.getElementById('agents-list');
  try {
    const { agents, version } = await QB.ipc.invoke('onboarding:agents');
    document.getElementById('version').textContent = 'QuotaBar ' + version;
    const detected = agents.some(a => a.status !== 'not_found');
    document.querySelector('.footer-status').hidden = !detected;
    document.getElementById('agent-hint').hidden = detected;
    if (detected) {
      document.getElementById('agent-status').textContent = 'Local agents detected';
      document.querySelector('.status-dot').style.background = 'var(--green)';
    }

    list.innerHTML = agents.map(a => {
      const badge = STATUS_BADGES[a.status] ?? STATUS_BADGES.not_found;
      const muted = a.status === 'not_found' ? ' is-muted' : '';
      return `<div class="qb-panel qb-row agent-card${muted}">
        <img src="${esc(a.logo)}" alt="" draggable="false">
        <div class="agent-info">
          <b>${esc(a.name)}</b>
          <div class="muted">${esc(a.vendor)}</div>
        </div>
        <span class="qb-tag ${badge.cls}">${badge.label}</span>
      </div>`;
    }).join('');
  } catch (e) {
    document.getElementById('agent-status').textContent = 'Detection unavailable';
    list.innerHTML = '<div class="agents-loading">Could not detect agents.</div>';
  }
}

function complete() {
  QB.ipc.send('onboarding:complete', {
    autostart: document.getElementById('tog-autostart').checked,
  });
}

document.getElementById('btn-start').addEventListener('click', complete);
document.getElementById('btn-close').addEventListener('click', () => window.close());

void loadAgents();
