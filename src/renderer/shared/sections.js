'use strict';

window.QB = window.QB || {};

// Keep the selected section when the host re-renders its data or filters.
// One controller belongs to one tab and binds only to its own controls.
window.QB.sections = function sections(label, options, initial = options[0][0]) {
  let selected = initial;
  let host;
  let onChange;
  const bound = new WeakSet();

  function nav() {
    return `<div class="qb-sections" role="group" aria-label="${label}">${options.map(([id, name]) =>
      `<button type="button" data-section="${id}" aria-pressed="${id === selected}">${name}</button>`
    ).join('')}</div>`;
  }

  function sync() {
    if (!host) return;
    for (const button of host.querySelectorAll('[data-section]')) {
      button.setAttribute('aria-pressed', String(button.dataset.section === selected));
    }
    for (const pane of host.querySelectorAll('[data-pane]')) {
      pane.hidden = !pane.dataset.pane.split(' ').includes(selected);
    }
  }

  function select(id) {
    if (!options.some(([key]) => key === id)) return;
    const previous = selected;
    selected = id;
    window.QB.portalTip?.hide();
    sync();
    if (previous !== id) onChange?.(id, previous);
  }

  function bind(root, changed) {
    host = root;
    onChange = changed;
    sync();
    for (const button of root.querySelectorAll('[data-section]')) {
      if (bound.has(button)) continue;
      bound.add(button);
      button.addEventListener('click', () => select(button.dataset.section));
    }
  }

  return { nav, bind, select, sync, get current() { return selected; } };
};
