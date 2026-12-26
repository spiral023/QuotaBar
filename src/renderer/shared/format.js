'use strict';

window.QB = window.QB || {};

QB.esc = function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
};

// Fail closed if an old or malformed response bypasses main-process aliases.
QB.projectLabel = function projectLabel(name) {
  if (!name || name === '.') return 'Unknown project';
  if (QB.settings?.anonymizeAccounts === false || /^Project [1-9]\d*$/.test(name)) return name;
  return 'Unknown project';
};

QB.fmtTokens = function fmtTokens(n) {
  if (!n) return '0';
  if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(2) + 'B';
  if (n >= 1_000_000)     return (n / 1_000_000).toFixed(1) + 'M';
  if (n >= 1_000)         return (n / 1_000).toFixed(1) + 'K';
  return String(n);
};

QB.formatCountdown = function formatCountdown(isoStr) {
  const ms = new Date(isoStr).getTime() - Date.now();
  if (!isFinite(ms) || ms <= 0) return 'now';
  const s  = Math.floor(ms / 1000);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  const p  = n => String(n).padStart(2, '0');
  return hh > 0 ? `${p(hh)}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
};

QB.fmtDate = function fmtDate(isoStr) {
  if (!isoStr) return '—';
  const d = new Date(isoStr);
  return d.toLocaleDateString('en-US', { day: '2-digit', month: 'short' });
};

QB.fmtUSD = function fmtUSD(n) {
  if (typeof n !== 'number') return '—';
  return '$' + n.toFixed(2);
};

// Use readable names in the dashboard. Keep exact identifiers for tooltips,
// model keys and callers that need a compact identifier rather than a label.
QB.shortModelName = function shortModelName(model, format = 'id') {
  const name = String(model).replace(/^claude-/, '');
  if (format !== 'display') return name;
  const claude = /^(haiku|sonnet|opus)-(\d)(?:-(\d{1,2}))?$/.exec(name);
  if (claude) {
    const [, family, major, minor] = claude;
    return family[0].toUpperCase() + family.slice(1) + ' ' + major + (minor ? '.' + minor : '');
  }
  const gpt = /^gpt-(\d+(?:\.\d+)?)(?:-(codex|astra|sol|mini|nano|pro))?$/.exec(name);
  if (gpt) {
    const [, version, variant] = gpt;
    return 'GPT-' + version + (variant ? ' ' + variant[0].toUpperCase() + variant.slice(1) : '');
  }
  return name;
};
