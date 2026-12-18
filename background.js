(() => {
  'use strict';

  const api = typeof browser !== 'undefined' ? browser : chrome;
  const actionApi = api.browserAction || api.action;

  // Looks up a translated string; falls back to the key so a gap shows up instead of a blank.
  function t(key, ...values) {
    return api.i18n.getMessage(key, values.map(String)) || key;
  }

  const MAX_CANVAS_SIDE_PX = 32000;
  const MAX_CANVAS_AREA_PX = 100000000;
  const STORAGE_PAYLOAD_MAX_BYTES = 4 * 1024 * 1024;
  const CAPTURE_MIN_INTERVAL_MS = 560;
  const CAPTURE_TTL_MS = 15 * 60 * 1000;

  const pendingCaptures = new Map();
  let lastCaptureTs = 0;

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isRestrictedUrl(url) {
    if (!url || typeof url !== 'string') return true;
    const lower = url.toLowerCase();
    return (
      lower.startsWith('about:') ||
      lower.startsWith('chrome:') ||
      lower.startsWith('chrome-extension:') ||
      lower.startsWith('moz-extension:') ||
      lower.startsWith('edge:') ||
      lower.startsWith('view-source:') ||
      lower.startsWith('https://addons.mozilla.org') ||
      lower.startsWith('https://chromewebstore.google.com')
    );
  }

  function setBadge(text) {
    if (!actionApi || !actionApi.setBadgeText) return;
    try {
      actionApi.setBadgeText({ text: text || '' });
      if (text && actionApi.setBadgeBackgroundColor) {
        actionApi.setBadgeBackgroundColor({ color: '#0284c7' });
      }
    } catch (_) {}
  }

  function callTabsQuery(queryInfo) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.query(queryInfo, (tabs) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(tabs);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  function callTabsGet(tabId) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.get(tabId, (tab) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(tab);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  function callTabsSendMessage(tabId, message) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.sendMessage(tabId, message, (reply) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(reply);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  function callTabsCreate(createProperties) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.create(createProperties, (tab) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(tab);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  function injectHelperScript(tabId) {
    if (api.scripting && api.scripting.executeScript) {
      return api.scripting.executeScript({
        target: { tabId },
        files: ['capture-helper.js'],
      });
    }
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.executeScript(tabId, { file: 'capture-helper.js' }, (out) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(out);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  async function ensureHelperInjected(tabId) {
    try {
      const ping = await callTabsSendMessage(tabId, { type: 'SAUDALABS_FPC_PING' });
      if (ping && ping.ok) return;
    } catch (_) {}
    await injectHelperScript(tabId);
  }

  function captureVisibleRaw(windowId) {
    return new Promise((resolve, reject) => {
      try {
        const res = api.tabs.captureVisibleTab(windowId, { format: 'png' }, (dataUrl) => {
          if (api.runtime.lastError) reject(new Error(api.runtime.lastError.message));
          else resolve(dataUrl);
        });
        if (res && typeof res.then === 'function') res.then(resolve, reject);
      } catch (err) {
        reject(err);
      }
    });
  }

  async function captureVisiblePaced(windowId) {
    const elapsed = Date.now() - lastCaptureTs;
    if (elapsed < CAPTURE_MIN_INTERVAL_MS) {
      await sleep(CAPTURE_MIN_INTERVAL_MS - elapsed);
    }

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const dataUrl = await captureVisibleRaw(windowId);
        lastCaptureTs = Date.now();
        return dataUrl;
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        if (attempt < 2 && /quota|MAX_CAPTURE_VISIBLE_TAB/i.test(msg)) {
          await sleep(680);
          continue;
        }
        throw err;
      }
    }
    throw new Error(t('fpc_errCaptureTab'));
  }

  // Tallest canvas (in device pixels) we are willing to build for a page this wide.
  function computeMaxCanvasHeightPx(viewportW, dpr) {
    const widthPx = Math.max(1, Math.round(viewportW * dpr));
    return Math.min(MAX_CANVAS_SIDE_PX, Math.floor(MAX_CANVAS_AREA_PX / widthPx));
  }

  // Sums the data-URL lengths instead of stringifying tens of MB just to measure them.
  function estimatePayloadBytes(payload) {
    let total = 0;
    for (const frame of payload.frames || []) {
      total += frame && frame.dataUrl ? frame.dataUrl.length : 0;
    }
    return total;
  }

  // Drops stored capture copies that outlived their TTL so they cannot fill the quota.
  async function purgeStoredCaptures() {
    if (!api.storage || !api.storage.local) return;
    try {
      const all = await api.storage.local.get(null);
      const now = Date.now();
      const stale = Object.keys(all || {}).filter((key) => {
        if (!key.startsWith('fpc_cap_')) return false;
        const item = all[key];
        return !item || typeof item.createdAt !== 'number' || now - item.createdAt > CAPTURE_TTL_MS;
      });
      if (stale.length > 0) await api.storage.local.remove(stale);
    } catch (_) {}
  }

  function storePayload(payload) {
    const now = Date.now();
    for (const [key, item] of pendingCaptures.entries()) {
      if (now - item.createdAt > CAPTURE_TTL_MS) {
        pendingCaptures.delete(key);
      }
    }
    while (pendingCaptures.size >= 5) {
      const firstKey = pendingCaptures.keys().next().value;
      pendingCaptures.delete(firstKey);
    }
    pendingCaptures.set(payload.id, payload);
    setTimeout(() => pendingCaptures.delete(payload.id), CAPTURE_TTL_MS);
  }

  async function openEditorWithPayload(payload) {
    storePayload(payload);
    if (api.storage && api.storage.local) {
      try {
        await purgeStoredCaptures();
        if (estimatePayloadBytes(payload) < STORAGE_PAYLOAD_MAX_BYTES) {
          await api.storage.local.set({ [`fpc_cap_${payload.id}`]: payload });
        }
      } catch (_) {}
    }
    const url = `${api.runtime.getURL('editor.html')}?id=${encodeURIComponent(payload.id)}`;
    await callTabsCreate({ url });
  }

  async function resolveTargetTab(tabId) {
    if (tabId) return await callTabsGet(tabId);
    const tabs = await callTabsQuery({ active: true, currentWindow: true });
    if (!tabs || !tabs[0]) throw new Error(t('fpc_errNoActiveTab'));
    return tabs[0];
  }

  async function captureVisibleArea(tab) {
    const dataUrl = await captureVisiblePaced(tab.windowId);
    const id = `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await openEditorWithPayload({
      id,
      mode: 'visible',
      title: tab.title || 'visible-capture',
      url: tab.url || '',
      frames: [{ dataUrl, actualX: 0, actualY: 0 }],
      meta: { truncated: false, dpr: 1 },
      createdAt: Date.now(),
    });
    return { ok: true };
  }

  async function captureFullPage(tab) {
    if (isRestrictedUrl(tab.url)) {
      throw new Error(t('fpc_errRestrictedFull'));
    }

    await ensureHelperInjected(tab.id);
    const metricsRes = await callTabsSendMessage(tab.id, { type: 'SAUDALABS_FPC_GET_METRICS' });
    if (!metricsRes || !metricsRes.ok || !metricsRes.metrics) {
      throw new Error(t('fpc_errMetrics'));
    }

    const m = metricsRes.metrics;
    const dpr = m.dpr || 1;
    // Visible content height per frame (excludes horizontal scrollbar).
    const stepH = Math.max(1, m.clientH || m.viewportH);
    const maxCanvasHeightPx = computeMaxCanvasHeightPx(m.viewportW, dpr);
    const maxCssHeight = Math.max(m.viewportH, Math.floor(maxCanvasHeightPx / dpr));
    const effectiveHeight = Math.min(m.scrollHeight, maxCssHeight);
    const truncated = m.scrollHeight > maxCssHeight;
    const estimatedSteps = Math.max(1, Math.ceil(effectiveHeight / stepH));

    const frames = [];
    let prevActualY = -1;
    let y = 0;

    try {
      for (let step = 0; step < 80; step += 1) {
        const maxValidScrollY = Math.max(0, m.scrollHeight - stepH);
        const targetY = Math.min(y, maxValidScrollY);

        setBadge(`${Math.min(step + 1, estimatedSteps)}/${estimatedSteps}`);

        const scrollRes = await callTabsSendMessage(tab.id, {
          type: 'SAUDALABS_FPC_SCROLL_TO',
          x: 0,
          y: targetY,
          hideFixed: step > 0,
          hideBottomFixed: step === 0 && estimatedSteps > 1,
        });

        const actualY = scrollRes && typeof scrollRes.actualY === 'number' ? scrollRes.actualY : targetY;
        const actualX = scrollRes && typeof scrollRes.actualX === 'number' ? scrollRes.actualX : 0;

        if (step > 0 && actualY <= prevActualY) {
          break;
        }
        prevActualY = actualY;

        const dataUrl = await captureVisiblePaced(tab.windowId);
        frames.push({ dataUrl, actualX, actualY });

        if (actualY + stepH >= effectiveHeight) {
          break;
        }
        y = actualY + stepH;
      }
    } finally {
      setBadge('');
      try {
        await callTabsSendMessage(tab.id, {
          type: 'SAUDALABS_FPC_RESTORE',
          origX: m.origX,
          origY: m.origY,
        });
      } catch (_) {}
    }

    const lastFrame = frames[frames.length - 1];
    const finalCssHeight = Math.min(
      effectiveHeight,
      lastFrame ? lastFrame.actualY + stepH : effectiveHeight
    );

    const id = `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await openEditorWithPayload({
      id,
      mode: 'full',
      title: m.title || tab.title || 'full-page-capture',
      url: m.url || tab.url || '',
      frames,
      meta: {
        scrollWidth: m.viewportW,
        scrollHeight: finalCssHeight,
        viewportW: m.viewportW,
        viewportH: m.viewportH,
        dpr,
        truncated,
        maxCanvasHeightPx,
      },
      createdAt: Date.now(),
    });

    return { ok: true };
  }

  async function startRegionCapture(tab) {
    if (isRestrictedUrl(tab.url)) {
      throw new Error(t('fpc_errRestrictedRegion'));
    }
    await ensureHelperInjected(tab.id);
    await callTabsSendMessage(tab.id, { type: 'SAUDALABS_FPC_START_REGION' });
    return { ok: true };
  }

  async function handleRegionSelected(rect, senderTab) {
    const tab = senderTab || (await resolveTargetTab(null));
    const dataUrl = await captureVisiblePaced(tab.windowId);
    const id = `cap_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await openEditorWithPayload({
      id,
      mode: 'region',
      title: rect.title || tab.title || 'region-capture',
      url: rect.url || tab.url || '',
      frames: [{ dataUrl, actualX: 0, actualY: 0 }],
      crop: rect,
      meta: {
        dpr: rect.dpr || 1,
        truncated: false,
      },
      createdAt: Date.now(),
    });
  }

  api.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return undefined;

    if (msg.type === 'SAUDALABS_FPC_CAPTURE') {
      (async () => {
        const tab = await resolveTargetTab(msg.tabId);
        if (msg.mode === 'visible') return await captureVisibleArea(tab);
        if (msg.mode === 'region') return await startRegionCapture(tab);
        if (msg.mode === 'full') return await captureFullPage(tab);
        throw new Error(t('fpc_errUnknownMode', msg.mode));
      })()
        .then((res) => sendResponse(res))
        .catch((err) => sendResponse({ ok: false, error: err && err.message ? err.message : String(err) }));
      return true;
    }

    if (msg.type === 'SAUDALABS_FPC_REGION_SELECTED') {
      handleRegionSelected(msg.rect, sender && sender.tab ? sender.tab : null)
        .then(() => sendResponse({ ok: true }))
        .catch((err) => sendResponse({ ok: false, error: String(err) }));
      return true;
    }

    if (msg.type === 'SAUDALABS_FPC_GET_CAPTURE') {
      const payload = pendingCaptures.get(msg.id);
      if (!payload) {
        sendResponse({ ok: false, error: t('fpc_errExpired') });
        return false;
      }
      // Frames travel one by one (GET_FRAME): a whole capture can exceed the 64 MiB message limit.
      const frames = payload.frames.map(({ actualX, actualY }) => ({ actualX, actualY }));
      sendResponse({ ok: true, payload: { ...payload, frames }, frameCount: frames.length });
      return false;
    }

    if (msg.type === 'SAUDALABS_FPC_GET_FRAME') {
      const payload = pendingCaptures.get(msg.id);
      const frame = payload && payload.frames[msg.index];
      if (!frame) {
        sendResponse({ ok: false, error: t('fpc_errExpired') });
        return false;
      }
      sendResponse({ ok: true, dataUrl: frame.dataUrl });
      return false;
    }

    return undefined;
  });
})();
