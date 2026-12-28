/* global QB */
'use strict';

(function () {
  const byId = id => document.getElementById(id);
  const esc = QB.esc;
  let revision = 0;

  async function showPin() {
    const tag = ++revision;
    if (QB.settings?.anonymizeAccounts !== false) byId('tray-account-name').textContent = '';
    const pin = await QB.ipc.invoke('accounts:pin').catch(() => null);
    if (tag !== revision) return;
    byId('tray-account').hidden = !pin;
    byId('tray-account-name').textContent = pin ? [pin.label, pin.source, pin.status].filter(Boolean).join(' · ') : '';
  }

  function accountButton(account, label, source, css = 'qb-link', login) {
    if (!account) return '';
    const alias = QB.settings?.anonymizeAccounts === false && account.alias || '';
    const text = (account.pinned ? 'Pinned · ' : '') + label;
    const identity = QB.settings?.anonymizeAccounts === false && login || label;
    const hint = [text, identity !== label && identity, source, 'Edit name or pin in tray'].filter(Boolean).join(' · ');
    return `<button type="button" class="${css} account-edit" data-edit-account="${esc(account.handle)}"
      data-alias="${esc(alias)}" data-pinned="${account.pinned}" data-source="${esc(source)}" data-label="${esc(identity)}"
      aria-haspopup="dialog" aria-label="${esc(hint)}" data-tip="${esc(hint)}">${esc(text)}</button>`;
  }
  QB.accountEditor = { accountButton, showPin };

  document.addEventListener('DOMContentLoaded', () => {
    const dialog = byId('account-editor');
    const alias = byId('account-alias');
    const checkbox = byId('account-pin');
    const save = byId('account-apply');
    const error = byId('account-error');
    let current;
    byId('view-dashboard').addEventListener('click', event => {
      const button = event.target.closest('button[data-edit-account]');
      if (!button || dialog.open) return;
      QB.portalTip.hide();
      current = button.dataset.editAccount;
      byId('account-name').textContent = button.dataset.label;
      byId('account-source').textContent = button.dataset.source;
      const hidden = QB.settings?.anonymizeAccounts !== false;
      alias.value = hidden ? '' : button.dataset.alias;
      alias.disabled = hidden;
      byId('alias-hidden').hidden = !hidden;
      checkbox.checked = button.dataset.pinned === 'true';
      error.hidden = true;
      save.disabled = false;
      dialog.showModal();
      (hidden ? checkbox : alias).focus();
    });
    byId('account-close').onclick = byId('account-cancel').onclick = () => dialog.close();
    dialog.addEventListener('close', () => {
      alias.value = '';
      byId('account-name').textContent = '';
      const button = document.querySelector('[data-edit-account="' + CSS.escape(current) + '"]');
      button?.focus({ preventScroll: true });
      current = null;
    });
    alias.addEventListener('keydown', event => {
      if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); save.click(); }
    });
    save.onclick = async () => {
      const handle = current;
      if (!handle || save.disabled) return;
      const edit = { handle, pinned: checkbox.checked };
      if (!alias.disabled) edit.alias = alias.value.trim();
      save.disabled = true;
      const ok = await QB.ipc.invoke('accounts:edit', edit).catch(() => false);
      if (current !== handle) return;
      save.disabled = false;
      if (!ok) { error.hidden = false; return; }
      dialog.close();
      void QB.refreshAccounts();
    };
    byId('tray-unpin').onclick = async () => {
      const ok = await QB.ipc.invoke('accounts:edit', { clearPin: true }).catch(() => false);
      if (ok) void showPin();
      else byId('tray-account-name').textContent = 'Could not remove pin. Try again.';
    };
  });
})();
