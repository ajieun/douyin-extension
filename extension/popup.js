(() => {
  "use strict";

  const FEED_URL = "https://www.douyin.com/?recommend=1&from_nav=1";
  const LOGIN_URL =
    "https://www.douyin.com/?recommend=1&from_nav=1&openLogin=1";
  const toggle = document.querySelector("#toggle");
  const stateLabel = document.querySelector("#stateLabel");
  const statusText = document.querySelector("#statusText");
  const statusDot = document.querySelector("#statusDot");
  const openFeed = document.querySelector("#openFeed");
  const openLogin = document.querySelector("#openLogin");
  const tip = document.querySelector("#tip");

  let activeTab = null;
  let activeTabIsDouyin = false;
  let pageState = null;
  let enabledForUi = true;
  let storageReady = false;
  let openingFeed = false;
  let openingLogin = false;
  let toggleRevision = 0;
  let storageRevision = 0;

  function setControlsReady(ready) {
    toggle.disabled = !ready;
  }

  function setQuickActionsReady(ready) {
    openFeed.disabled = !ready;
    openLogin.disabled = !ready;
  }

  function setStatus(text) {
    statusText.textContent = text;
  }

  function setTip(text) {
    tip.textContent = text;
  }

  function setStatusTone(tone) {
    statusDot.classList.toggle("on", tone === "ok");
    statusDot.classList.toggle("warn", tone === "warn");
  }

  function updateStatusTone() {
    if (!storageReady) {
      setStatusTone("warn");
      return;
    }

    if (!enabledForUi) {
      setStatusTone("off");
      return;
    }

    if (!activeTabIsDouyin) {
      setStatusTone("idle");
      return;
    }

    if (!pageState?.savedStateApplied) {
      setStatusTone("warn");
      return;
    }

    if (
      pageState.loginPromptOpen ||
      pageState.loginFlowActive ||
      pageState.loginFailed
    ) {
      setStatusTone("warn");
      return;
    }

    setStatusTone(pageState.active ? "ok" : "idle");
  }

  function renderEnabled(enabled) {
    enabledForUi = Boolean(enabled);
    toggle.checked = enabledForUi;
    stateLabel.textContent = enabledForUi ? "已开启" : "已关闭";
    updateStatusTone();
  }

  function renderIdleStatus() {
    setStatus(
      enabledForUi
        ? "当前不是抖音页面，一键刷视频会打开新标签页"
        : "纯净模式已关闭，一键刷视频会先开启并打开新标签页"
    );
    updateStatusTone();
  }

  function renderPageState(state) {
    pageState = state;
    updateStatusTone();

    if (!state?.savedStateApplied) {
      setStatus("正在等待页面初始化…");
      return;
    }

    if (!state.enabled) {
      setStatus("纯净模式已关闭");
      return;
    }

    if (state.loginPromptOpen) {
      setStatus("请使用抖音 App 扫码登录");
      return;
    }

    if (state.loginFlowActive) {
      setStatus("正在打开官方扫码登录…");
      return;
    }

    if (state.loginFailed) {
      setStatus("自动弹出登录失败，可点击「扫码登录抖音」重试");
      return;
    }

    if (state.active) {
      setStatus("纯净推荐流运行中");
      return;
    }

    if (state.hasFeed) {
      setStatus("推荐流已加载，正在应用纯净模式…");
      return;
    }

    setStatus("等待推荐视频加载");
  }

  function isDouyinUrl(url) {
    try {
      const parsed = new URL(url);
      return (
        parsed.protocol === "https:" &&
        (parsed.hostname === "douyin.com" ||
          parsed.hostname === "www.douyin.com")
      );
    } catch {
      return false;
    }
  }

  function sendToActiveTab(message) {
    if (activeTab?.id == null || !activeTabIsDouyin) {
      return Promise.reject(new Error("当前页面不是抖音"));
    }

    return chrome.tabs.sendMessage(activeTab.id, message);
  }

  async function inspectPage() {
    if (!activeTabIsDouyin) {
      pageState = null;
      renderIdleStatus();
      return;
    }

    try {
      const state = await sendToActiveTab({ type: "DY_CLEAN_GET_STATE" });
      if (state && typeof state === "object") {
        renderPageState(state);
      } else {
        setStatus("刷新抖音页面后即可生效");
        updateStatusTone();
      }
    } catch {
      pageState = null;
      setStatus("刷新抖音页面后即可生效");
      setStatusTone("warn");
    }
  }

  async function enableCleanMode() {
    if (enabledForUi) return true;

    try {
      await chrome.storage.local.set({ enabled: true });
      renderEnabled(true);
      storageReady = true;
      setControlsReady(true);
      return true;
    } catch {
      setStatus("无法开启纯净模式，请重试");
      setTip("如果问题持续，请在扩展管理页重新加载扩展。");
      setStatusTone("warn");
      return false;
    }
  }

  async function findExistingLoginTab() {
    try {
      const tabs = await chrome.tabs.query({});
      const candidates = tabs.filter(
        (tab) =>
          tab.id != null && tab.id !== activeTab?.id && isDouyinUrl(tab.url)
      );

      for (const tab of candidates) {
        try {
          if (new URL(tab.url).searchParams.get("openLogin") === "1") {
            return tab;
          }
        } catch {
          continue;
        }

        try {
          const state = await chrome.tabs.sendMessage(tab.id, {
            type: "DY_CLEAN_GET_STATE",
          });
          if (
            state &&
            typeof state === "object" &&
            (state.loginPromptOpen || state.loginFlowActive)
          ) {
            return tab;
          }
        } catch {
          // A tab without the content script is not a reusable login page.
        }
      }
    } catch {
      return null;
    }

    return null;
  }

  async function init() {
    setControlsReady(false);
    setQuickActionsReady(false);
    updateStatusTone();
    const revisionAtStart = storageRevision;

    const [storageResult, tabsResult] = await Promise.allSettled([
      chrome.storage.local.get({ enabled: true }),
      chrome.tabs.query({ active: true, currentWindow: true }),
    ]);

    if (storageResult.status === "fulfilled") {
      storageReady = true;
      if (storageRevision === revisionAtStart) {
        renderEnabled(Boolean(storageResult.value.enabled));
      }
      setControlsReady(true);
    } else {
      storageReady = false;
      stateLabel.textContent = "状态未知";
      setStatus("扩展设置读取失败，请重新打开面板。");
      setStatusTone("warn");
    }

    if (tabsResult.status === "fulfilled") {
      activeTab = tabsResult.value[0] ?? null;
      activeTabIsDouyin = isDouyinUrl(activeTab?.url ?? "");
      if (storageReady) await inspectPage();
    } else {
      setStatus("无法读取当前页面，请重新打开面板。");
      setStatusTone("warn");
    }

    setQuickActionsReady(true);
  }

  toggle.addEventListener("change", async () => {
    const revision = ++toggleRevision;
    const nextEnabled = toggle.checked;
    renderEnabled(nextEnabled);

    try {
      await chrome.storage.local.set({ enabled: nextEnabled });
    } catch {
      if (revision !== toggleRevision) return;
      renderEnabled(!nextEnabled);
      setStatus("保存失败，请重试");
      setTip("如果问题持续，请在扩展管理页重新加载扩展。");
      setStatusTone("warn");
      return;
    }

    if (revision !== toggleRevision) return;

    try {
      const state = await sendToActiveTab({
        type: "DY_CLEAN_SET_ENABLED",
        enabled: nextEnabled,
      });

      if (revision !== toggleRevision) return;
      if (state && typeof state === "object") {
        renderPageState(state);
      } else {
        setStatus(nextEnabled ? "已开启，等待页面同步" : "已恢复原页面");
        updateStatusTone();
      }
    } catch {
      if (revision !== toggleRevision) return;
      setStatus("已保存；刷新抖音页面后生效");
      updateStatusTone();
    }
  });

  openFeed.addEventListener("click", async () => {
    if (openingFeed) return;
    openingFeed = true;
    openFeed.disabled = true;

    if (!(await enableCleanMode())) {
      openingFeed = false;
      openFeed.disabled = false;
      return;
    }

    try {
      if (
        activeTabIsDouyin &&
        activeTab?.id != null &&
        pageState?.active &&
        pageState?.hasFeed &&
        !pageState.loginPromptOpen
      ) {
        window.close();
        return;
      }

      if (activeTabIsDouyin && activeTab?.id != null) {
        await chrome.tabs.update(activeTab.id, { url: FEED_URL });
      } else {
        await chrome.tabs.create({ url: FEED_URL });
      }
      window.close();
    } catch {
      openingFeed = false;
      openFeed.disabled = false;
      setStatus("无法打开推荐页，请稍后重试");
      setTip("如果问题持续，请在扩展管理页重新加载扩展。");
      setStatusTone("warn");
    }
  });

  openLogin.addEventListener("click", async () => {
    if (openingLogin) return;
    openingLogin = true;
    openLogin.disabled = true;

    if (
      activeTabIsDouyin &&
      (pageState?.loginPromptOpen || pageState?.loginFlowActive)
    ) {
      window.close();
      return;
    }

    try {
      const existingLoginTab = await findExistingLoginTab();
      if (existingLoginTab?.id != null) {
        await chrome.tabs.update(existingLoginTab.id, { active: true });
        if (existingLoginTab.windowId != null) {
          try {
            await chrome.windows.update(existingLoginTab.windowId, {
              focused: true,
            });
          } catch {
            // The tab is still usable if focusing its window is unavailable.
          }
        }
      } else {
        await chrome.tabs.create({ url: LOGIN_URL });
      }
      window.close();
    } catch {
      openingLogin = false;
      openLogin.disabled = false;
      setStatus("无法打开登录页，请稍后重试");
      setTip("抖音登录由官方页面完成，不会经过本扩展。");
      setStatusTone("warn");
    }
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (
      areaName !== "local" ||
      !Object.hasOwn(changes, "enabled") ||
      typeof changes.enabled.newValue !== "boolean"
    ) {
      return;
    }

    storageRevision += 1;
    storageReady = true;
    setControlsReady(true);
    renderEnabled(changes.enabled.newValue);
  });

  chrome.runtime.onMessage.addListener((message, sender) => {
    if (
      message?.type !== "DY_CLEAN_STATE_CHANGED" ||
      activeTab?.id == null ||
      sender.tab?.id !== activeTab.id
    ) {
      return;
    }

    if (message.state && typeof message.state === "object") {
      renderPageState(message.state);
    }
  });

  init().catch(() => {
    setControlsReady(false);
    setQuickActionsReady(false);
    setStatus("扩展状态读取失败，请重新打开面板。");
    setTip("如果问题持续，请在扩展管理页重新加载。");
    setStatusTone("warn");
  });
})();
