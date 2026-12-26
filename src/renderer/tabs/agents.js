/* global QB */
'use strict';

(function () {
  let timer;
  let generation = 0;

  function row(agent, now) {
    const elapsed = Math.floor((now - agent.last) / 1000);
    const age = elapsed < 60 ? 'Just now' : Math.floor(elapsed / 60) + 'm ago';
    const duration = Math.round((agent.last - agent.first) / 60000);
    const cost = agent.partialPricing && !agent.costUSD ? '—' :
      '$' + agent.costUSD.toFixed(3) + (agent.partialPricing ? '*' : '');
    const warnings = [];
    if (agent.burnFactor) warnings.push(agent.burnFactor.toFixed(1) + '× token rate');
    if (agent.cacheDrop) warnings.push('Cache ' + agent.cacheDrop.before.toFixed(0) + '% → ' + agent.cacheDrop.after.toFixed(0) + '%');
    const provider = agent.provider === 'claude' ? 'Claude' : 'Codex';
    return `<div class="agent-grid">
      <div><strong>${QB.esc(QB.projectLabel(agent.project))}</strong> <span class="muted">· #${agent.session}</span>
        <small><i class="model-dot" style="background:${QB.providerColor(agent.provider)}"></i>${provider} · ${QB.esc(QB.shortModelName(agent.model, 'display'))}</small>
        ${warnings.length ? `<span class="qb-tag warn">${warnings.join(' · ')}</span>` : ''}
      </div>
      <div class="${elapsed < 120 ? 'agent-fresh' : ''}">${age}<small>${duration ? duration + 'm span' : '<1m span'}</small></div>
      <div>${QB.fmtTokens(Math.round(agent.tokensPerMinute))}<small>${QB.fmtTokens(agent.tokens)} total</small></div>
      <div>${cost}</div>
    </div>`;
  }

  QB.refreshAgents = async function refreshAgents() {
    clearTimeout(timer);
    const id = ++generation;
    const monitor = document.getElementById('agent-monitor');
    const summary = document.getElementById('agent-summary');
    const list = document.getElementById('agent-list');
    if (!summary || !list) return;
    if (!QB.liveLayout.active() || (monitor.hidden && !QB.liveLayout.expanded('advisor'))) {
      QB.planner.update({ agents: [] });
      list.textContent = '';
      return;
    }
    try {
      const agents = await QB.ipc.invoke('agents:get');
      if (id !== generation) return;
      if (QB.isPortableDataPreparing(agents)) {
        QB.planner.update({ agents: [] });
        summary.textContent = 'Preparing data…';
        list.textContent = '';
        timer = setTimeout(refreshAgents, 3000);
        return;
      }
      QB.planner.update({ agents });
      const now = Date.now();
      const recent = agents.filter(agent => now - agent.last < 120000).length;
      const warnings = agents.filter(agent => agent.cacheDrop || agent.burnFactor).length;
      summary.classList.toggle('agent-attention', warnings > 0);
      summary.textContent = agents.length
        ? `${recent} in last 2m · ${agents.length} in 30m` + (warnings ? ` · ${warnings} unusual` : '')
        : 'No activity in 30m';
      // Keep the summary and advisor current without parsing hidden session rows.
      if (!QB.liveLayout.expanded('agents')) {
        list.textContent = '';
        timer = setTimeout(refreshAgents, 15000);
        return;
      }
      list.innerHTML = agents.length ? `
        <div class="agent-grid muted"><span>Project / session</span><span>Last seen</span><span>Tokens/min</span><span>API cost</span></div>
        ${agents.map(agent => row(agent, now)).join('')}
        ${agents.some(agent => agent.partialPricing) ? '<p class="muted">* Partial pricing. Only known costs are included.</p>' : ''}`
        : '<p class="muted">Sessions appear here when Claude Code or Codex records usage.</p>';
    } catch {
      if (id !== generation) return;
      QB.planner.update({ agents: [] });
      summary.textContent = 'Activity unavailable';
      list.textContent = '';
    }
    timer = setTimeout(refreshAgents, 15000);
  };

  document.addEventListener('visibilitychange', QB.refreshAgents);
  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('agent-alerts').onclick = () => QB.openTab('notifications', 'activity');
  });
})();
