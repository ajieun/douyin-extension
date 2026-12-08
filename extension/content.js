(() => {
  "use strict";

  const ACTIVE_ATTRIBUTE = "data-douyin-clean-active";
  const ACTIVE_VALUE = "on";
  const FEED_SELECTOR = '#slidelist, [data-e2e="slideList"]';
  const LOGIN_PANEL_SELECTOR = [
    "#login-panel-new",
    "#douyin-login-new-id",
    "[id^='login-full-panel-']",
    "[data-e2e='login-panel']",
    "[data-e2e='login-modal']",
  ].join(", ");
  const LOGIN_QR_SELECTOR = "#douyin_login_comp_scan_code_qrcode";
  const LOGIN_BUTTON_SCOPES = [
    "#douyin-header",
    "[data-e2e='douyin-header']",
    "header",
  ];
  const LOGIN_BUTTON_SELECTOR = [
    "button",
    "[role='button']",
    "a",
    "[data-e2e*='login']",
  ].join(", ");
  const LOGIN_TEXT = new Set(["登录", "登录 / 注册", "登录/注册"]);
  const LOGIN_TRIGGER_TIMEOUT_MS = 15000;
  const LOGIN_CLICK_RETRY_MS = 3500;
  const LOGIN_FIND_RETRY_MS = 600;
  const LOGIN_MAX_CLICKS = 2;
  const LOGIN_PANEL_CLOSE_GRACE_MS = 600;
  const REFRESH_DEBOUNCE_MS = 80;

  const ELEMENT_SELECTOR = [
    FEED_SELECTOR,
    LOGIN_PANEL_SELECTOR,
    LOGIN_QR_SELECTOR,
    "#root",
    "#dark",
    "#douyin-header",
    "[data-e2e='douyin-header']",
    "header",
  ].join(", ");
  const ATTRIBUTE_SELECTOR = [
    ELEMENT_SELECTOR,
    "#douyin-right-container",
    "body",
  ].join(", ");

  let root = null;
  let active = false;
  let enabled = true;
  let savedStateApplied = false;
  let stateRevision = 0;
  let refreshTimer = 0;
  let loginWakeTimer = 0;
  let loginWakeAt = 0;
  let broadcastTimer = 0;
  let loginParamNeedsCleanup = false;
  let mutationObserver = null;
  let resizeObserver = null;
  let bootObserver = null;
  let initialized = false;
  const resizeTargets = new Set();
  let attributeWatchTargets = new Set();

  const loginFlow = {
    active: false,
    failed: false,
    startedAt: 0,
    lastClickAt: 0,
    clickAttempts: 0,
    panelWasOpen: false,
    lastPanelSeenAt: 0,
  };

  const emptySnapshot = Object.freeze({
    enabled: true,
    savedStateApplied: false,
    hasFeed: false,
    loginFlowActive: false,
    loginPromptOpen: false,
    loginFailed: false,
    active: false,
  });
  let lastSnapshot = emptySnapshot;
  let lastSnapshotKey = JSON.stringify(emptySnapshot);

  function findFeedCandidates() {
    return [...document.querySelectorAll(FEED_SELECTOR)];
  }

  function safeMatches(element, selector) {
    try {
      return Boolean(element?.matches?.(selector));
    } catch {
      return false;
    }
  }

  function isVisible(element, minWidth, minHeight) {
    if (!element?.isConnected) return false;

    let visible = true;
    if (typeof element.checkVisibility === "function") {
      visible = element.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
      });
    } else {
      const style = getComputedStyle(element);
      visible =
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        style.opacity !== "0";
    }

    if (!visible) return false;

    const rect = element.getBoundingClientRect();
    return rect.width >= minWidth && rect.height >= minHeight;
  }

  function hasVisibleFeed(feedCandidates) {
    if (location.pathname !== "/") return false;
    return feedCandidates.some((element) => isVisible(element, 81, 81));
  }

  function isLoginPanelOpen(panels, qrCode) {
    for (const panel of panels) {
      if (isVisible(panel, 180, 120)) return true;
    }

    return isVisible(qrCode, 80, 80);
  }

  function normalizedText(element) {
    return (element?.textContent || "").replace(/\s+/g, " ").trim();
  }

  function inLoginPanel(element) {
    if (!element) return false;
    try {
      return Boolean(
        element.closest(
          "#login-panel-new, #douyin-login-new-id, [id^='login-full-panel-'], [data-e2e='login-panel'], [data-e2e='login-modal']"
        )
      );
    } catch {
      return false;
    }
  }

  function isLoginLabel(element) {
    const text = normalizedText(element);
    if (LOGIN_TEXT.has(text)) return true;
    return (
      normalizedText(element?.getAttribute?.("aria-label")) === "登录" ||
      normalizedText(element?.getAttribute?.("title")) === "登录"
    );
  }

  function findLoginButton() {
    const scopes = [];
    const seenScopes = new Set();

    for (const selector of LOGIN_BUTTON_SCOPES) {
      for (const scope of document.querySelectorAll(selector)) {
        if (!seenScopes.has(scope)) {
          seenScopes.add(scope);
          scopes.push(scope);
        }
      }
    }

    for (const scope of scopes) {
      for (const candidate of scope.querySelectorAll(LOGIN_BUTTON_SELECTOR)) {
        if (
          !inLoginPanel(candidate) &&
          isLoginLabel(candidate) &&
          isVisible(candidate, 16, 14)
        ) {
          return candidate;
        }
      }
    }

    for (const scope of scopes) {
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      let textNode = walker.nextNode();

      while (textNode) {
        if (normalizedText(textNode) === "登录") {
          const parent = textNode.parentElement;
          const candidate =
            parent?.closest(
              "button, [role='button'], a, [data-e2e*='login']"
            ) || parent;

          if (
            candidate &&
            !inLoginPanel(candidate) &&
            isVisible(candidate, 16, 14)
          ) {
            return candidate;
          }
        }
        textNode = walker.nextNode();
      }
    }

    return null;
  }

  function stripLoginParam() {
    if (!loginParamNeedsCleanup) return;

    let url;
    try {
      url = new URL(location.href);
    } catch {
      return;
    }

    if (url.searchParams.get("openLogin") !== "1") {
      loginParamNeedsCleanup = false;
      return;
    }

    url.searchParams.delete("openLogin");
    try {
      history.replaceState(history.state, "", url.toString());
      loginParamNeedsCleanup = false;
    } catch {
      loginParamNeedsCleanup = true;
    }
  }

  function consumeLoginRequest() {
    let url;
    try {
      url = new URL(location.href);
    } catch {
      return;
    }

    if (url.searchParams.get("openLogin") !== "1") return;

    loginFlow.active = true;
    loginFlow.failed = false;
    loginFlow.startedAt = Date.now();
    loginFlow.lastClickAt = 0;
    loginFlow.clickAttempts = 0;
    loginFlow.panelWasOpen = false;
    loginFlow.lastPanelSeenAt = 0;
    loginParamNeedsCleanup = true;
  }

  function clearLoginWake() {
    if (!loginWakeTimer) return;
    clearTimeout(loginWakeTimer);
    loginWakeTimer = 0;
    loginWakeAt = 0;
  }

  function armLoginWake(delay) {
    if (!loginFlow.active) return;

    const dueAt = Date.now() + Math.max(50, delay);
    if (loginWakeTimer) {
      if (loginWakeAt <= dueAt) return;
      clearLoginWake();
    }

    loginWakeAt = dueAt;
    loginWakeTimer = window.setTimeout(() => {
      loginWakeTimer = 0;
      loginWakeAt = 0;
      refresh("login-wake");
    }, Math.max(50, dueAt - Date.now()));
  }

  function finishLoginFlow(reason) {
    stripLoginParam();
    clearLoginWake();
    loginFlow.active = false;
    loginFlow.failed = reason === "timeout";
    loginFlow.panelWasOpen = false;
    loginFlow.lastPanelSeenAt = 0;
  }

  function advanceLoginFlow(now, loginPromptOpen) {
    if (!loginFlow.active) return;

    if (loginPromptOpen) {
      if (!loginFlow.panelWasOpen) stripLoginParam();
      loginFlow.panelWasOpen = true;
      loginFlow.lastPanelSeenAt = now;
      loginFlow.failed = false;
      clearLoginWake();
      return;
    }

    if (loginFlow.panelWasOpen) {
      const elapsed = now - loginFlow.lastPanelSeenAt;
      if (elapsed >= LOGIN_PANEL_CLOSE_GRACE_MS) {
        finishLoginFlow("closed");
        return;
      }

      armLoginWake(LOGIN_PANEL_CLOSE_GRACE_MS - elapsed + 40);
      return;
    }

    const remaining = loginFlow.startedAt + LOGIN_TRIGGER_TIMEOUT_MS - now;
    if (remaining <= 0) {
      finishLoginFlow("timeout");
      return;
    }

    if (loginFlow.clickAttempts >= LOGIN_MAX_CLICKS) {
      armLoginWake(remaining);
      return;
    }

    if (
      loginFlow.lastClickAt > 0 &&
      now - loginFlow.lastClickAt < LOGIN_CLICK_RETRY_MS
    ) {
      armLoginWake(
        Math.min(
          remaining,
          LOGIN_CLICK_RETRY_MS - (now - loginFlow.lastClickAt)
        )
      );
      return;
    }

    const loginButton = findLoginButton();
    if (
      loginButton &&
      (loginFlow.lastClickAt === 0 ||
        now - loginFlow.lastClickAt >= LOGIN_CLICK_RETRY_MS)
    ) {
      loginFlow.lastClickAt = now;
      loginFlow.clickAttempts += 1;
      try {
        loginButton.click();
      } catch {
        // The timeout below still provides a deterministic failure state.
      }
    }

    if (!loginButton) {
      armLoginWake(Math.min(remaining, LOGIN_FIND_RETRY_MS));
    } else {
      armLoginWake(
        Math.min(
          remaining,
          Math.max(120, LOGIN_CLICK_RETRY_MS - (now - loginFlow.lastClickAt))
        )
      );
    }
  }

  function setActive(nextActive) {
    const shouldBeActive = Boolean(nextActive);
    if (active === shouldBeActive && root) {
      const hasAttribute = root.hasAttribute(ACTIVE_ATTRIBUTE);
      if (hasAttribute === shouldBeActive) return;
    }

    active = shouldBeActive;
    if (!root) return;

    if (active) {
      root.setAttribute(ACTIVE_ATTRIBUTE, ACTIVE_VALUE);
    } else {
      root.removeAttribute(ACTIVE_ATTRIBUTE);
    }
  }

  function pruneResizeTargets(nextTargets) {
    for (const target of resizeTargets) {
      if (!target.isConnected || !nextTargets.has(target)) {
        resizeObserver?.unobserve(target);
        resizeTargets.delete(target);
      }
    }
  }

  function observeResizeTargets(targets) {
    if (!resizeObserver) return;
    const nextTargets = new Set(targets.filter(Boolean));
    pruneResizeTargets(nextTargets);

    for (const target of nextTargets) {
      if (resizeTargets.has(target)) continue;
      resizeTargets.add(target);
      resizeObserver.observe(target, { box: "border-box" });
    }
  }

  function updateAttributeWatchTargets(elements) {
    const nextTargets = new Set([
      document.documentElement,
      document.body,
      root,
    ]);

    for (const element of elements) {
      let current = element;
      while (current) {
        nextTargets.add(current);
        current = current.parentElement;
      }
    }

    nextTargets.delete(null);
    attributeWatchTargets = nextTargets;
  }

  function snapshotFromState(hasFeed, loginPromptOpen) {
    return {
      enabled,
      savedStateApplied,
      hasFeed,
      loginFlowActive: loginFlow.active,
      loginPromptOpen,
      loginFailed: loginFlow.failed,
      active,
    };
  }

  function scheduleStateBroadcast() {
    if (broadcastTimer) return;
    broadcastTimer = window.setTimeout(() => {
      broadcastTimer = 0;
      try {
        chrome.runtime.sendMessage(
          { type: "DY_CLEAN_STATE_CHANGED", state: lastSnapshot },
          () => {
            void chrome.runtime.lastError;
          }
        );
      } catch {
        // The extension may have been reloaded or removed.
      }
    }, REFRESH_DEBOUNCE_MS);
  }

  function publishSnapshot(hasFeed, loginPromptOpen) {
    const snapshot = snapshotFromState(hasFeed, loginPromptOpen);
    const key = JSON.stringify(snapshot);
    if (key === lastSnapshotKey) return;
    lastSnapshot = snapshot;
    lastSnapshotKey = key;
    scheduleStateBroadcast();
  }

  function refresh(reason = "refresh") {
    if (!root || !initialized) return;

    const now = Date.now();
    let feedCandidates = [];
    let panels = [];
    let qrCode = null;
    let feedVisible = false;
    let loginPromptOpen = false;

    if (enabled || loginFlow.active) {
      feedCandidates = findFeedCandidates();
      panels = [...document.querySelectorAll(LOGIN_PANEL_SELECTOR)];
      qrCode = document.querySelector(LOGIN_QR_SELECTOR);
      observeResizeTargets([...feedCandidates, qrCode, ...panels]);
      updateAttributeWatchTargets([...feedCandidates, qrCode, ...panels]);

      loginPromptOpen = isLoginPanelOpen(panels, qrCode);
      if (loginFlow.active) {
        advanceLoginFlow(now, loginPromptOpen);
      } else if (loginPromptOpen) {
        loginFlow.failed = false;
      }

      feedVisible = hasVisibleFeed(feedCandidates);
    }

    const canActivate =
      savedStateApplied &&
      enabled &&
      !loginFlow.active &&
      !loginPromptOpen &&
      feedVisible;

    setActive(canActivate);
    publishSnapshot(feedVisible, loginPromptOpen);
  }

  function scheduleRefresh(delay = REFRESH_DEBOUNCE_MS, reason = "scheduled") {
    if (refreshTimer) return;
    refreshTimer = window.setTimeout(() => {
      refreshTimer = 0;
      refresh(reason);
    }, Math.max(0, delay));
  }

  function mutationMayAffectState(record) {
    if (record.type === "attributes") {
      return (
        attributeWatchTargets.has(record.target) ||
        safeMatches(record.target, ATTRIBUTE_SELECTOR) ||
        safeMatches(record.target, "html")
      );
    }

    if (record.type !== "childList") return false;

    const changedNodes = [...record.addedNodes, ...record.removedNodes];
    for (const node of changedNodes) {
      if (!(node instanceof Element)) continue;
      if (
        node.matches(ELEMENT_SELECTOR) ||
        node.querySelector(ELEMENT_SELECTOR)
      ) {
        return true;
      }

      for (const target of resizeTargets) {
        if (node === target || node.contains(target)) return true;
      }
    }

    return false;
  }

  function installObservers() {
    mutationObserver = new MutationObserver((records) => {
      if (records.some(mutationMayAffectState)) {
        scheduleRefresh();
      }
    });
    mutationObserver.observe(root, {
      attributes: true,
      attributeFilter: ["class", "style", "hidden", "aria-hidden", "open"],
      childList: true,
      subtree: true,
    });

    resizeObserver = new ResizeObserver(() => scheduleRefresh());

    const onNavigation = () => scheduleRefresh(0, "navigation");
    window.addEventListener("popstate", onNavigation);
    window.addEventListener("hashchange", onNavigation);
    window.addEventListener("pageshow", onNavigation);
    window.addEventListener("resize", onNavigation);
    window.addEventListener("fullscreenchange", onNavigation);
    try {
      window.navigation?.addEventListener("currententrychange", onNavigation);
    } catch {
      // Older browsers fall back to the route events above.
    }
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) scheduleRefresh(0, "visible");
    });
    document.addEventListener("DOMContentLoaded", onNavigation, { once: true });
  }

  function applyStoredEnabled(stored) {
    savedStateApplied = true;
    if (stateRevision === 0) {
      enabled = Boolean(stored?.enabled ?? true);
    }
    scheduleRefresh(0, "storage-ready");
  }

  function readStoredState() {
    try {
      chrome.storage.local.get({ enabled: true }, (stored) => {
        if (chrome.runtime.lastError) {
          applyStoredEnabled({ enabled: true });
          return;
        }
        applyStoredEnabled(stored);
      });
    } catch {
      applyStoredEnabled({ enabled: true });
    }
  }

  function setStoredEnabled(nextEnabled) {
    try {
      chrome.storage.local.set({ enabled: nextEnabled }, () => {
        void chrome.runtime.lastError;
      });
    } catch {
      // The popup already persisted the value; this is a best-effort sync.
    }
  }

  function onRuntimeMessage(message, _sender, sendResponse) {
    if (message?.type === "DY_CLEAN_GET_STATE") {
      refresh("state-query");
      sendResponse(lastSnapshot);
      return;
    }

    if (
      message?.type === "DY_CLEAN_SET_ENABLED" &&
      typeof message.enabled === "boolean"
    ) {
      stateRevision += 1;
      enabled = message.enabled;
      loginFlow.failed = false;
      setStoredEnabled(enabled);
      refresh("state-change");
      sendResponse(lastSnapshot);
    }
  }

  function start() {
    if (initialized) return;
    root = document.documentElement;
    if (!root) return;

    initialized = true;
    bootObserver?.disconnect();
    bootObserver = null;

    installObservers();

    try {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (
          areaName !== "local" ||
          !Object.hasOwn(changes, "enabled") ||
          typeof changes.enabled.newValue !== "boolean"
        ) {
          return;
        }

        stateRevision += 1;
        enabled = changes.enabled.newValue;
        loginFlow.failed = false;
        scheduleRefresh(0, "storage-change");
      });
    } catch {
      // Storage events are optional after extension invalidation.
    }

    try {
      chrome.runtime.onMessage.addListener(onRuntimeMessage);
    } catch {
      // The page can remain usable even if messaging is unavailable.
    }

    consumeLoginRequest();
    readStoredState();
    scheduleRefresh(0, "start");
  }

  function boot() {
    if (initialized) return;
    if (document.documentElement) {
      start();
      return;
    }

    if (bootObserver) return;
    bootObserver = new MutationObserver(() => {
      if (document.documentElement) start();
    });
    bootObserver.observe(document, { childList: true, subtree: true });
  }

  boot();
  document.addEventListener("readystatechange", boot);
})();
