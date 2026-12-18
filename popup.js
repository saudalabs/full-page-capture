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
  const btnVisible = document.getElementById('btnVisible');
  const btnRegion = document.getElementById('btnRegion');
  const buttons = [btnFull, btnVisible, btnRegion];

  function setStatus(text, isError = false) {
    if (!text) {
      statusBox.textContent = '';
      statusBox.className = 'status-box';
      return;
    }
    statusBox.textContent = text;
    statusBox.className = isError ? 'status-box error visible' : 'status-box visible';
  }

  function setBusy(busy) {
    for (const b of buttons) {
      b.disabled = busy;
    }
  }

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

  btnFull.addEventListener('click', () => triggerCapture('full'));
  btnVisible.addEventListener('click', () => triggerCapture('visible'));
  btnRegion.addEventListener('click', () => triggerCapture('region'));
})();
