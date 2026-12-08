(() => {
  "use strict";

  const BUTTON_ID = "douyin-clean-video-download";
  const FEED_SELECTOR = '#slidelist, [data-e2e="slideList"]';
  const LOGIN_PANEL_SELECTOR = [
    "#login-panel-new",
    "#douyin-login-new-id",
    "[id^='login-full-panel-']",
    "[data-e2e='login-panel']",
    "[data-e2e='login-modal']",
  ].join(", ");
  const FEED_PATHS = new Set(["/", "/recommend"]);
  const VIDEO_PATH_PATTERN = /^\/(discover|channel\/[^/]+|video\/\d+|note\/\d+)\/?$/;
  let button;
  let status;
  let observer;
  let video = null;
  let downloadUrl = "";
  let downloading = false;
  let initialized = false;
  let feedbackTimer = 0;
  let refreshFrame = 0;
  let refreshTimer = 0;
  let displayVideo = null;
  let displayVideoId = "";
  let resolvedVideoFor = null;
  let downloadToken = 0;
  let previousSrc = "";
  let nextRequestId = 1;
  let nextVideoKey = 1;
  let resolving = null;
  let resolvedVideo = null;
  const videoKeys = new WeakMap();
  const pendingRequests = new Map();

  function isVisible(element) {
    if (!element?.isConnected) return false;
    const rect = element.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 80) return false;
    if (typeof element.checkVisibility === "function") {
      return element.checkVisibility({
        checkOpacity: true,
        checkVisibilityCSS: true,
      });
    }
    const style = getComputedStyle(element);
    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.opacity !== "0"
    );
  }

  function getVideoUrl(candidate) {
    const candidates = [
      candidate?.currentSrc,
      candidate?.src,
      ...[...(candidate?.querySelectorAll?.("source[src]") || [])].map(
        (source) => source.src
      ),
    ];

    return candidates.find((url) => /^https:\/\//i.test(url || "")) || "";
  }

  function getDirectVideoUrl(candidate) {
    const url = getVideoUrl(candidate);
    return /^https:\/\//i.test(url) ? url : "";
  }

  function findVideo() {
    const activeVideo = document.querySelector(
      '[data-e2e="feed-active-video"] video, [data-e2e="feed-active-video"] source'
    )?.closest("video");
    if (isVisible(activeVideo)) return activeVideo;

    const centerX = window.innerWidth / 2;
    const centerY = window.innerHeight / 2;
    const candidates = [...document.querySelectorAll(`${FEED_SELECTOR} video`)]
      .filter(isVisible)
      .map((candidate) => {
        const rect = candidate.getBoundingClientRect();
        return {
          candidate,
          distance:
            (rect.left + rect.width / 2 - centerX) ** 2 +
            (rect.top + rect.height / 2 - centerY) ** 2,
        };
      })
      .sort((left, right) => left.distance - right.distance);

    return candidates[0]?.candidate || null;
  }

  function findVisibleVideo() {
    const feedVideo = findVideo();
    if (feedVideo) return feedVideo;
    return [...document.querySelectorAll("video")].find(isVisible) || null;
  }

  function getVideoId() {
    const url = new URL(location.href);
    const pathId = url.pathname.match(/\/(?:video|note)\/(\d+)/)?.[1];
    if (pathId) return pathId;
    const modalId = url.searchParams.get("modal_id");
    if (modalId) return modalId;
    let current = video;
    for (let level = 0; current && level < 12; level += 1, current = current.parentElement) {
      const id = current.getAttribute("data-e2e-vid") ||
        current.getAttribute("data-aweme-id") ||
        current.className?.match?.(/video_(\d{15,25})/)?.[1];
      if (id) return id;
      const link = current.querySelector?.('a[href*="/video/"]')?.href;
      const linkedId = link?.match(/\/video\/(\d+)/)?.[1];
      if (linkedId) return linkedId;
    }
    return "";
  }

  function requestResolvedVideo(force = false) {
    if (!video) return Promise.resolve(null);
    if (resolving && !force) return resolving;
    let key = videoKeys.get(video);
    if (!key) {
      key = String(nextVideoKey++);
      videoKeys.set(video, key);
    }
    video.dataset.douyinCleanVideoKey = key;
    const requestId = String(nextRequestId++);
    resolving = new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        pendingRequests.delete(requestId);
        resolving = null;
        resolve(null);
      }, 2500);
      pendingRequests.set(requestId, { resolve, timer });
      window.postMessage({
        source: "douyin-clean-content",
        requestId,
        elementId: key,
        videoId: getVideoId(),
      }, "*");
    });
    return resolving;
  }

  async function resolveWithRetry(attempts = 3) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const result = await requestResolvedVideo(true);
      if (result?.streams?.length) return result;
      if (attempt < attempts - 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 900));
      }
    }
    return null;
  }

  function shouldShowButton() {
    const loginOpen = [...document.querySelectorAll(LOGIN_PANEL_SELECTOR)].some(
      (panel) => isVisible(panel)
    );
    return (
      (FEED_PATHS.has(location.pathname) || VIDEO_PATH_PATTERN.test(location.pathname)) &&
      !loginOpen &&
      Boolean(video)
    );
  }

  function setFeedback(text, tone, duration = 0) {
    window.clearTimeout(feedbackTimer);
    if (status.textContent !== text) status.textContent = text;
    if (button.dataset.state !== tone) button.dataset.state = tone;
    if (button.title !== text) button.title = text;
    if (button.getAttribute("aria-label") !== text) {
      button.setAttribute("aria-label", text);
    }
    if (duration) {
      feedbackTimer = window.setTimeout(() => {
        setFeedback("下载视频", "idle");
      }, duration);
    }
  }

  function resetFeedback() {
    window.clearTimeout(feedbackTimer);
    if (status.textContent !== "下载视频") status.textContent = "下载视频";
    if (button.dataset.state !== "idle") button.dataset.state = "idle";
    if (button.title !== "下载当前视频") button.title = "下载当前视频";
    if (button.getAttribute("aria-label") !== "下载当前视频") {
      button.setAttribute("aria-label", "下载当前视频");
    }
  }

  function currentVideoId() {
    try {
      const url = new URL(location.href);
      const pathId = url.pathname.match(/\/(?:video|note)\/(\d+)/)?.[1];
      if (pathId) return pathId;
      const modalId = url.searchParams.get("modal_id");
      if (modalId) return modalId;
    } catch {
      // Fall through to the element based id below.
    }
    let current = video;
    for (let level = 0; current && level < 12; level += 1, current = current.parentElement) {
      const id = current.getAttribute?.("data-e2e-vid") ||
        current.getAttribute?.("data-aweme-id") ||
        current.className?.match?.(/video_(\d{15,25})/)?.[1];
      if (id) return id;
    }
    return "";
  }

  function keepFeedback() {
    // Hold the current message until the video changes or the timer ends.
    displayVideo = video;
  }

  function refresh() {
    refreshFrame = 0;
    window.clearTimeout(refreshTimer);
    refreshTimer = 0;
    if (!downloading || !video?.isConnected) video = findVisibleVideo();
    const currentSrc = getVideoUrl(video);
    const currentId = currentVideoId();
    // The feed keeps several <video> elements around, so the element identity
    // changes even when the same work is still playing.
    if (resolvedVideoFor && currentId && resolvedVideoFor !== currentId) {
      resolvedVideo = null;
      resolvedVideoFor = null;
    }
    if (!downloading) {
      downloadUrl = currentSrc;
      if (video?.src?.startsWith("blob:")) downloadUrl = "";
    }
    const visible = shouldShowButton();
    if (button.hidden !== !visible) button.hidden = !visible;
    if (button.disabled !== (downloading || !visible)) {
      button.disabled = downloading || !visible;
    }
    if (!downloading && displayVideoId && currentId && displayVideoId !== currentId) {
      resetFeedback();
    }
    displayVideoId = currentId;
    displayVideo = video;
    previousSrc = currentSrc;
  }

  function scheduleRefresh() {
    if (refreshFrame || refreshTimer) return;
    refreshTimer = window.setTimeout(() => {
      refreshTimer = 0;
      refresh();
    }, 180);
    refreshFrame = window.requestAnimationFrame(refresh);
  }

  async function downloadVideo() {
    if (downloading) return;
    refresh();
    const requestedVideo = video;
    const requestedVideoId = currentVideoId();
    displayVideo = requestedVideo;
    // CDN links carry a short-lived signature, so every download resolves a
    // fresh address instead of reusing an earlier one.
    if (!downloadUrl || !resolvedVideo || resolvedVideoFor !== requestedVideoId) {
      setFeedback("正在解析视频…", "loading");
      button.disabled = true;
      resolvedVideo = await resolveWithRetry();
      // Douyin reuses the same <video> element, so the element identity is not
      // a reliable switch signal; the resolved work id is.
      const activeVideoId = currentVideoId();
      const switched =
        Boolean(requestedVideoId) &&
        Boolean(activeVideoId) &&
        requestedVideoId !== activeVideoId;
      if (switched) {
        setFeedback("视频已切换，请重新点击下载", "error", 3000);
        button.disabled = false;
        return;
      }
      const resolvedUrl = resolvedVideo?.streams?.[0]?.urls?.[0] || "";
      if (!resolvedUrl) {
        resolvedVideo = null;
        resolvedVideoFor = null;
        setFeedback("视频下载失败：暂未解析到视频，请播放后重试", "error", 4000);
        button.disabled = false;
        return;
      }
      downloadUrl = resolvedUrl;
      resolvedVideoFor = resolvedVideo.id || requestedVideoId;
    }
    if (!downloadUrl) {
      setFeedback("视频下载失败：暂未解析到视频，请播放后重试", "error", 4000);
      button.disabled = false;
      return;
    }

    downloading = true;
    button.disabled = true;
    setFeedback("下载中…", "loading");
    const token = ++downloadToken;

    try {
      const response = await chrome.runtime.sendMessage({
        type: "DY_DOWNLOAD_VIDEO",
        url: downloadUrl,
        urls: resolvedVideo?.streams?.flatMap((stream) => stream.urls) || [],
        videoId: resolvedVideo?.id || getVideoId(),
        pageUrl: location.href,
        requestId: String(token),
      });
      if (!response?.ok) {
        throw new Error(response?.error || "下载未开始，请稍后重试");
      }
      // A finished download can be reported before this response arrives.
      if (token === downloadToken && button.dataset.state === "loading") {
        setFeedback("下载中，请在浏览器查看进度", "loading");
      }
    } catch (error) {
      if (token === downloadToken) {
        setFeedback(error.message || "视频下载失败，请刷新页面后重试", "error", 4500);
      }
    } finally {
      downloading = false;
      const currentVideo = video;
      const currentUrl = downloadUrl;
      refresh();
      video = currentVideo;
      downloadUrl = currentUrl;
      button.disabled = !shouldShowButton();
    }
  }

  function createButton() {
    button = document.createElement("button");
    button.id = BUTTON_ID;
    button.type = "button";
    button.hidden = true;
    button.dataset.state = "idle";
    button.title = "下载当前视频";
    button.setAttribute("aria-label", "下载当前视频");
    button.innerHTML = `
      <span class="douyin-clean-download-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" focusable="false">
          <path d="M12 3v11m0 0 4-4m-4 4-4-4M5 16v4h14v-4" />
        </svg>
      </span>
      <span class="douyin-clean-download-status"></span>
    `;
    status = button.querySelector(".douyin-clean-download-status");
    status.textContent = "下载视频";
    button.addEventListener("click", downloadVideo);
    document.documentElement.appendChild(button);
  }

  function start() {
    if (initialized || !document.documentElement) return;
    initialized = true;
    createButton();
    refresh();
    observer = new MutationObserver(() => {
      if (!button.isConnected) document.documentElement.appendChild(button);
      scheduleRefresh();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "style", "class", "hidden", "aria-hidden"],
    });
    window.addEventListener("message", (event) => {
      if (event.source !== window || event.data?.source !== "douyin-clean-resolver") return;
      const pending = pendingRequests.get(event.data.requestId);
      if (!pending) return;
      pendingRequests.delete(event.data.requestId);
      window.clearTimeout(pending.timer);
      resolving = null;
      pending.resolve(event.data.result);
    });
    window.addEventListener("popstate", scheduleRefresh);
    window.addEventListener("hashchange", scheduleRefresh);
    window.addEventListener("pageshow", scheduleRefresh);
    try {
      window.navigation?.addEventListener("currententrychange", scheduleRefresh);
    } catch {
      // Browser navigation events above still update the current video.
    }
    try {
      chrome.runtime.onMessage.addListener((message) => {
        if (message?.type !== "DY_DOWNLOAD_STATE") return;
        if (message.requestId && message.requestId !== String(downloadToken)) return;
        keepFeedback();
        if (message.state === "complete") {
          setFeedback("下载完成", "success", 4000);
        } else if (message.state === "error") {
          setFeedback(
            message.reason === "save"
              ? "视频下载失败：浏览器保存失败，请检查下载位置后重试"
              : "视频下载失败：保存时出错，请重试",
            "error",
            5000
          );
        }
      });
    } catch {
      // The browser download list remains available if messaging is invalidated.
    }
  }

  start();
  document.addEventListener("DOMContentLoaded", start, { once: true });
})();
