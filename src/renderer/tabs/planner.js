/* global QB */
'use strict';

// All recommendations are derived locally. Quota and API-equivalent costs
// have different units and must never be converted into each other.
(function () {
  const hour = 3600_000;
  const name = id => id === 'claude' ? 'Claude' : 'Codex';
  const pct = value => value.toFixed(1) + '%';
  const valid = value => Number.isFinite(value) && value >= 0 && value <= 100;
  let lastBudgetHtml = '';
  const state = { snapshots: [], agents: [] };

  function budget(snapshot, weekly, settings, now) {
    const end = Date.parse(weekly?.resetsAt);
    const start = snapshot.dailyBaseline;
    if (!start || !valid(start.usedPercent) || !valid(weekly?.usedPercent)
        || start.usedPercent > weekly.usedPercent || !(end > now && end - now <= 7 * 24 * hour + 60000)
        || new Date(start.at).toDateString() !== new Date(now).toDateString()) return null;

    // Count calendar days in local time. Prorate the reset day by its actual
    // length so the midnight boundary also works across clock changes.
    let day = new Date(now);
    day.setHours(0, 0, 0, 0);
    let today = 0;
    let total = 0;
    for (let i = 0; +day < end; i++) {
      const tomorrow = new Date(day);
      tomorrow.setDate(day.getDate() + 1);
      const weight = [0, 6].includes(day.getDay()) ? (settings.weekendWeightPercent ?? 100) / 100 : 1;
      const share = weight * (Math.min(end, +tomorrow) - day) / (tomorrow - day);
      if (!i) today = share;
      total += share;
      day = tomorrow;
    }
    const available = Math.max(0, 100 - start.usedPercent - (settings.budgetReservePercent ?? 0));
    const target = total ? available * today / total : 0;
    const spent = weekly.usedPercent - start.usedPercent;
    return { target, spent, left: Math.max(0, target - spent), at: start.at };
  }

  function providerState(snapshot, settings, now) {
    const age = now - Date.parse(snapshot.updatedAt);
    if (snapshot.status !== 'ok' || !(age >= 0 && age <= 10 * 60000)) return null;
    const limits = snapshot.windows.filter(w => w.name === 'weekly' || w.name === 'fiveHour');
    const weekly = limits.find(w => w.name === 'weekly');
    const daily = budget(snapshot, weekly, settings, now);
    const usable = w => valid(w.usedPercent) && Date.parse(w.resetsAt) > now;
    const risk = limits.filter(usable).find(w => w.usedPercent >= 100 ||
      (w.pace?.willLastToReset === false && Number.isFinite(w.pace.etaSeconds) && w.pace.etaSeconds >= 0
       && w.pace.etaSeconds * 1000 < Date.parse(w.resetsAt) - Date.parse(snapshot.updatedAt)));
    const spare = daily?.left > 0 && !risk && limits.every(w => usable(w) && w.usedPercent < 80);
    const inventory = settings.trackResetCredits === false ? null : snapshot.resetInventory;
    const expiries = (inventory?.expiries ?? []).filter(date => Date.parse(date) > now);
    const count = inventory ? inventory.count - inventory.expiries.length + expiries.length : null;
    return { id: snapshot.provider, daily, risk, spare, expiries, count };
  }

  function recommendations(providers, agents, now) {
    const advice = [];
    for (const p of providers) {
      const label = name(p.id);
      if (p.risk || p.daily?.left === 0) {
        const alternative = providers.find(other => other !== p && other.spare);
        const reason = p.risk
          ? `${label} ${p.risk.name === 'weekly' ? 'weekly' : '5h'} quota ${p.risk.usedPercent >= 100 ? 'is exhausted' : 'may run out before reset at the current pace'}.`
          : `${label} has no planned allowance left today.`;
        const action = alternative
          ? `Consider ${name(alternative.id)} for compatible tasks (${pct(alternative.daily.left)} of weekly quota left in today’s plan).`
          : 'Consider postponing non-urgent work.';
        advice.push(reason + ' ' + action);
      }
      if (Date.parse(p.expiries[0]) - now <= 72 * hour) {
        advice.push(`${label} has a saved reset expiring within 72 hours. Review it in the provider app.`);
      }
    }
    const busy = agents.find(a => now - a.last < 120000 && a.burnFactor);
    if (busy) {
      advice.push(`${QB.projectLabel(busy.project)} · Session #${busy.session} is using tokens at ${busy.burnFactor.toFixed(1)}× its prior rate. Check for repeated work.`);
    } else {
      const active = new Map();
      for (const a of agents) {
        if (now - a.last >= 120000) continue;
        const project = QB.projectLabel(a.project);
        if (project !== 'Unknown project') active.set(project, (active.get(project) || 0) + 1);
      }
      const busiest = [...active].sort((a,b) => b[1] - a[1])[0];
      if (busiest?.[1] >= 3) advice.push(`${busiest[0]} has ${busiest[1]} recently active sessions. Check for overlapping tasks.`);
    }
    const costs = new Map();
    for (const agent of agents) {
      for (const { model, costUSD } of agent.modelCosts || []) {
        costs.set(model, (costs.get(model) || 0) + costUSD);
      }
    }
    const top = [...costs].sort((a,b) => b[1] - a[1])[0];
    const total = agents.reduce((sum, a) => sum + a.costUSD, 0);
    if (top && top[1] >= 5 && top[1] >= total / 2 && !agents.some(a => a.partialPricing)) {
      advice.push(`${top[0]} accounts for $${top[1].toFixed(2)} of $${total.toFixed(2)} API equivalent in 30 min. Review model choice for routine tasks.`);
    }
    return advice;
  }

  function column(provider) {
    const { daily, count, expiries } = provider;
    const clock = value => new Date(value).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    const dates = expiries.map(value => new Date(value).toLocaleString('en-US', {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    }));
    const saved = count === null ? 'unavailable' : String(count);
    const expiryTip = dates.length ? 'Saved reset expiries\n' + dates.join('\n') : 'Saved resets reported by the provider. Availability may vary.';
    const usage = daily?.target ? 100 * daily.spent / daily.target : 0;
    const over = daily && daily.spent > daily.target;
    const progress = over ? 100 : usage;
    const targetLabel = !daily ? 'Budget unavailable'
      : !daily.target ? (over ? 'Over target · No budget planned' : 'No budget planned')
      : `${Math.round(usage)}% of daily target${over ? ' · Over target' : ''}`;
    return `<div class="planner-item" data-plan-provider="${provider.id}">
      <div class="qb-row"><strong>${name(provider.id)}</strong>
        <span class="${daily && !daily.left ? 'b-warn' : ''}">${targetLabel}</span>
      </div>
      ${daily ? `<div class="plan-track"><i style="width:${progress}%;background:${QB.providerColor(provider.id)}"></i></div>
        <div class="muted" tabindex="0" data-tip="Share of weekly quota measured since ${clock(daily.at)}. The daily target is a guide, not a provider limit.">Weekly quota · ${pct(daily.spent)} used today · ${pct(daily.target)} planned</div>` : ''}
      ${QB.settings?.trackResetCredits === false ? '' : `<div class="muted" tabindex="0" data-tip="${QB.esc(expiryTip)}">Saved resets · ${saved}${dates.length ? ' · Next expiry ' + QB.esc(dates[0]) : ''}</div>`}
    </div>`;
  }

  function update(patch) {
    Object.assign(state, patch);
    const panel = document.getElementById('workload-planner');
    if (!panel) return;
    panel.hidden = !QB.liveLayout.shown('advisor');
    if (!QB.liveLayout.expanded('advisor')) {
      document.getElementById('planner-advice').textContent = '';
      return;
    }
    const now = Date.now();
    const providers = (state.snapshots || []).filter(s => ['claude', 'codex'].includes(s.provider))
      .map(s => providerState(s, QB.settings || {}, now)).filter(Boolean);
    const advice = recommendations(providers, state.agents, now);
    panel.hidden = !providers.length && !advice.length;
    const budgets = document.getElementById('planner-budgets');
    const body = document.getElementById('planner-advice');
    const html = providers.map(column).join('');
    if (html !== lastBudgetHtml) {
      budgets.innerHTML = html;
      lastBudgetHtml = html;
    }
    body.innerHTML = advice.map(message => `<p>${QB.esc(message)}</p>`).join('');
  }

  QB.planner = { update, providerState, recommendations };
})();
