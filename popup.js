// Toolbar popup: three buttons, one status line. It does no capturing itself; it just asks the
// background to do it and closes when the job is done (or shows the error if it is not).
(() => {
  'use strict';

  const api = typeof browser !== 'undefined' ? browser : chrome;

  // Looks up a translated string; falls back to the key so a gap shows up instead of a blank.
  function t(key, ...values) {
    return api.i18n.getMessage(key, values.map(String)) || key;
  }

  // Fills the static markup: data-i18n -> text.
  function applyStaticTexts() {
    document.documentElement.lang = api.i18n.getUILanguage();
    for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = t(el.dataset.i18n);
  }
  const statusBox = document.getElementById('statusBox');
  const btnFull = document.getElementById('btnFull');
  const btnLoaded = document.getElementById('btnLoaded');
  const btnVisible = document.getElementById('btnVisible');
  const btnRegion = document.getElementById('btnRegion');
  const buttons = [btnFull, btnLoaded, btnVisible, btnRegion];

  // Shows a message in the status box (blue for progress, red for trouble); empty text hides it.
  function setStatus(text, isError = false) {
    if (!text) {
      statusBox.textContent = '';
      statusBox.className = 'status-box';
      return;
    }
    statusBox.textContent = text;
    statusBox.className = isError ? 'status-box error visible' : 'status-box visible';
  }

  // Disables the buttons while a capture runs, so impatient double clicks do not start two.
  function setBusy(busy) {
    for (const b of buttons) {
      b.disabled = busy;
    }
  }

  // Promise wrapper for runtime.sendMessage (callbacks in Chrome, promises in Firefox).
  function sendRuntimeMessage(msg) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.runtime.sendMessage(msg, (reply) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(reply);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  // The tab the user is looking at, which is the one they want captured.
  function getActiveTab() {
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(tabs && tabs[0] ? tabs[0] : null);
        });
        if (res && typeof res.then === 'function') {
          res.then((tabs) => resolve(tabs && tabs[0] ? tabs[0] : null), reject);
        }
      } catch (err) {
        reject(err);
      }
    });
  }

  // Runs one capture mode ('full', 'visible' or 'region') and reports how it went.
  async function triggerCapture(mode) {
    setStatus('');
    setBusy(true);

    try {
      const tab = await getActiveTab();
      if (!tab || !tab.id) {
        throw new Error(t('fpc_errNoActiveTab'));
      }

      if (mode === 'full') {
        setStatus(t('fpc_popStatusFull'));
      } else if (mode === 'loaded') {
        setStatus(t('fpc_popStatusLoaded'));
      } else if (mode === 'visible') {
        setStatus(t('fpc_popStatusVisible'));
      } else if (mode === 'region') {
        setStatus(t('fpc_popStatusRegion'));
      }

      const resp = await sendRuntimeMessage({
        type: 'SAUDALABS_FPC_CAPTURE',
        mode,
        tabId: tab.id,
      });

      if (!resp || !resp.ok) {
        throw new Error((resp && resp.error) || t('fpc_errCaptureFailed'));
      }

      window.close();
    } catch (err) {
      setBusy(false);
      setStatus(err && err.message ? err.message : String(err), true);
    }
  }

  applyStaticTexts();

  // Prints each keyboard shortcut on its button, so nobody needs a manual to learn it.
  if (api.commands && api.commands.getAll) {
    api.commands.getAll((list) => {
      for (const { name, shortcut } of list || []) {
        const btn = { 'capture-full': btnFull, 'capture-loaded': btnLoaded, 'capture-visible': btnVisible, 'capture-region': btnRegion }[name];
        if (!btn || !shortcut) continue;
        const key = document.createElement('span');
        key.className = 'key';
        key.textContent = shortcut;
        btn.querySelector('.btn-title').append(key);
      }
    });
  }

  btnFull.addEventListener('click', () => triggerCapture('full'));
  btnLoaded.addEventListener('click', () => triggerCapture('loaded'));
  btnVisible.addEventListener('click', () => triggerCapture('visible'));
  btnRegion.addEventListener('click', () => triggerCapture('region'));

  // You made it to the end of the popup. Your reward: three buttons and our gratitude.
})();
