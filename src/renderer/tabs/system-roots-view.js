/* global QB */
'use strict';
window.QB = window.QB || {};

QB.createSystemRootsView = function createSystemRootsView(getState) {
  const { refreshIcon, folderIcon } = QB.systemView;
  function rootsPanel(id, settings, report) {
    const claude = id === 'claude';
    const name = claude ? 'Claude' : 'Codex';
    const variable = claude ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME';
    const content = claude ? 'projects' : 'sessions';
    const agent = report.agents.find(agent => agent.id === id);
    const paths = agent?.paths ?? [];
    const active = paths.filter(item => item.id.startsWith(`${id}-${content}-`) && item.exists).length;
    const defaults = paths.filter(p => p.source === 'default' && p.category === 'credentials');
    const custom = settings?.[claude ? 'claudeRoots' : 'codexHomes'];
    const state = getState();
    const draft = state.drafts[id];
    const roots = draft?.roots ?? (Array.isArray(custom) ? custom : []);
    const suggestions = claude ? state.claudeSuggestions : state.codexSuggestions;
    const note = `Roots are merged with ${variable}. The first root with ${claude ? '.credentials.json' : 'auth.json'} is used for live quota. Usage from all roots is combined for history and cost analytics.`;
    return `<section class="qb-panel sys-root-panel" id="sys-${id}-root-panel">
      <div class="qb-row sys-path-head">
        <img class="sys-agent-logo" alt="" src="../../logos/${id}.png">
        <h2>${name} data roots</h2>
        <span class="info-icon" tabindex="0" data-tip="${note}" aria-label="${note}">i</span>
      </div>
      <div class="qb-row muted">Default folders <span>${active} active ${claude ? 'project' : 'session'} paths</span></div>
      ${defaults.map(item => {
        const path = item.path.replace(/[\\/][^\\/]+$/, '');
        const open = paths.find(p => p.openPath && p.openPath.toLowerCase() === path.toLowerCase());
        return `<div class="qb-row sys-root-row qb-field"><span tabindex="0" data-tip="${QB.esc(path)}">${QB.esc(QB.systemView.displayPath(path, 'default'))}</span>
          <button class="sys-open-btn" aria-label="Open folder" ${open ? `data-open-path="${QB.esc(open.openPath)}"` : 'disabled'}>${folderIcon()}</button></div>`;
      }).join('') || `<div class="sys-root-empty muted">Using ${variable} and default Windows folders.</div>`}
      <div class="muted sys-root-add-label">Additional roots</div>
      ${roots.map((root, index) => `<div class="qb-row sys-root-row">
        <input class="qb-field sys-root-input sys-${id}-root-input" type="text" value="${QB.esc(root)}" spellcheck="false" aria-label="${name} data root ${index+1}">
        <button class="sys-open-btn sys-${id}-root-remove" data-index="${index}" data-tip="Remove data root" aria-label="Remove ${name} data root">×</button>
      </div>`).join('')}
      <div class="qb-row sys-root-row">
        <input class="qb-field sys-root-input" id="sys-${id}-root-new" type="text" spellcheck="false"
          value="${QB.esc(draft?.next ?? '')}" aria-label="New ${name} data root" placeholder="C:\\Agents\\.${id} or WSL path">
        <button class="qb-btn" id="sys-${id}-root-add">+ Add folder</button>
      </div>
      <div class="qb-row sys-root-detect"><b>WSL suggestions</b>
        <button class="qb-btn" id="sys-${id}-wsl-detect">${refreshIcon()} Detect WSL</button>
      </div>
      ${suggestions ? suggestionsHtml(id, name, suggestions, roots) : ''}
      <div class="qb-row sys-root-actions">
        <div class="sys-del-result muted" role="status" id="sys-${id}-roots-result">${draft ? 'Unsaved changes' : ''}</div>
        <button class="qb-btn primary" id="sys-${id}-roots-save">Save roots</button>
      </div>
    </section>`;
  }

  function suggestionsHtml(id, name, suggestions, roots) {
    if (!suggestions.length) return `<div class="sys-root-empty muted">No WSL ${name} folders found.</div>`;
    const saved = new Set(roots.map(root => root.toLowerCase()));
    return suggestions.map(item => {
      const added = saved.has(String(item.path).toLowerCase());
      const meta = [item.hasCredentials && 'credentials', item.hasProjects && 'projects', item.hasAuth && 'auth', item.hasSessions && 'sessions'].filter(Boolean).join(' + ');
      return `<div class="qb-row sys-root-suggestion">
        <div><b>${QB.esc(item.label || 'WSL')}</b> <span class="muted">${meta}</span>
          <div class="muted">${QB.esc(item.path)}</div>
        </div>
        <button class="qb-btn sys-${id}-suggestion-add" data-path="${QB.esc(item.path)}" ${added ? 'disabled' : ''}>${added ? 'Added' : 'Add'}</button>
      </div>`;
    }).join('');
  }

  return {
    claudeRootsPanelHtml: (settings, report) => rootsPanel('claude', settings, report),
    codexRootsPanelHtml: (settings, report) => rootsPanel('codex', settings, report),
  };
};
