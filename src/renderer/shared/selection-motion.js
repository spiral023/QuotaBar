'use strict';

// Capture the previous indicator before the tab's own click handler updates the selection.
document.addEventListener('click', event => {
  const group = event.target.closest('.tab-nav, .qb-sections, .qb-segment');
  if (!group || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const selected = ':scope > :is(.active, [aria-pressed="true"], label:has(input:checked))';
  const previous = group.querySelector(selected);
  if (!previous || previous.contains(event.target)) return;
  const from = previous.getBoundingClientRect();
  const segment = group.classList.contains('qb-segment');
  requestAnimationFrame(() => {
    // Some reports rebuild the toolbar when applying a filter.
    const host = group.isConnected ? group : group.id && document.getElementById(group.id);
    if (!host) return;
    const current = host.querySelector(selected);
    if (!current || current === previous) return;
    const to = current.getBoundingClientRect();
    if (!from.width || !to.width || Math.abs(from.top - to.top) > 4) return;
    const dx = from.left - to.left + (from.width - to.width) / 2;
    current.animate([
      { transform: `translateX(${dx}px) scaleX(${from.width / to.width})` },
      { transform: 'none' },
    ], {
      pseudoElement: segment ? '::before' : '::after',
      duration: segment ? 160 : 180,
      easing: 'cubic-bezier(.2,0,0,1)',
    });
  });
}, true);
