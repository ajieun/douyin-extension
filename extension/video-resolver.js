(() => {
  "use strict";

  const videos = new Map();
  const loadOrder = [];

  function remember(item) {
    const id = item?.aweme_id || item?.awemeId;
    if (!id || !item.video || item.images?.length) return;
    const video = item.video;
    const bitRates = [
      ...(video.bit_rate || []),
      ...(video.bitRateList || []),
    ];
    const streams = [];
    for (const bitRate of bitRates) {
      if (bitRate.is_h265 || bitRate.isH265 || bitRate.videoFormat === "dash" ||
          bitRate.play_addr_265 || bitRate.play_addr_bytevc1) {
        continue;
      }
      const address = bitRate.play_addr || bitRate.play_addr_h264;
      const urls = address?.url_list || address?.urlList ||
        bitRate.playAddr?.map((entry) => entry.src || entry) ||
        bitRate.playApi && [bitRate.playApi] || [];
      if (urls.length) {
        streams.push({
          urls,
          bitRate: bitRate.bit_rate || bitRate.bitrate || 0,
          width: address?.width || bitRate.width || 0,
          height: address?.height || bitRate.height || 0,
        });
      }
    }

    const combined = video.play_addr_h264 || video.play_addr;
    if (video.playApi) {
      streams.unshift({
        urls: [video.playApi],
        bitRate: Number.MAX_SAFE_INTEGER,
        width: video.width || 0,
        height: video.height || 0,
      });
    } else if (combined?.url_list?.length) {
      streams.push({
        urls: combined.url_list,
        bitRate: Number.MAX_SAFE_INTEGER,
        width: combined.width || video.width || 0,
        height: combined.height || video.height || 0,
      });
    }
    if (!streams.length) return;

    streams.sort((left, right) =>
      right.width * right.height - left.width * left.height ||
      right.bitRate - left.bitRate
    );
    videos.set(String(id), {
      id: String(id),
      title: item.desc || "抖音视频",
      author: item.author?.nickname || item.authorInfo?.nickname || "",
      streams: streams.slice(0, 6),
    });
    loadOrder.push(String(id));
    while (loadOrder.length > 80) {
      videos.delete(loadOrder.shift());
    }
    if (videos.size > 80) videos.delete(videos.keys().next().value);
  }

  function latestVideo() {
    for (let index = loadOrder.length - 1; index >= 0; index -= 1) {
      const found = videos.get(loadOrder[index]);
      if (found) return found;
    }
    return null;
  }

  function scan(value, depth = 0) {
    if (!value || typeof value !== "object" || depth > 7) return;
    if (value.aweme_id && value.video) remember(value);
    if (Array.isArray(value)) {
      for (const item of value) scan(item, depth + 1);
      return;
    }
    for (const item of Object.values(value)) scan(item, depth + 1);
  }

  function findItem(value, depth = 0, seen = new WeakSet()) {
    if (!value || typeof value !== "object" || depth > 7 || seen.has(value)) {
      return null;
    }
    seen.add(value);
    if ((value.aweme_id || value.awemeId) && value.video) return value;
    const candidates = [
      value.item,
      value.slideData,
      value.aweme,
      value.awemeInfo,
      value.aweme_info,
      value.awemeDetail,
      value.aweme_detail,
      value.data,
      value.videoData,
      value.itemInfo,
    ];
    for (const candidate of candidates) {
      const result = findItem(candidate, depth + 1, seen);
      if (result) return result;
    }
    return null;
  }

  function resolveElement(element) {
    let current = element;
    for (let level = 0; current && level < 25; level += 1, current = current.parentElement) {
      const id = current.getAttribute?.("data-e2e-vid") ||
        current.getAttribute?.("data-aweme-id") ||
        current.className?.match?.(/video_(\d{15,25})/)?.[1];
      if (id && videos.has(id)) return videos.get(id);

      for (const key of Object.keys(current)) {
        if (!key.startsWith("__reactFiber$") && !key.startsWith("__reactInternalInstance$")) {
          continue;
        }
        let fiber = current[key];
        for (let count = 0; fiber && count < 50; count += 1, fiber = fiber.return) {
          const item = findItem(fiber.memoizedProps) || findItem(fiber.memoizedState);
          if (item) {
            remember(item);
            const result = videos.get(String(item.aweme_id || item.awemeId));
            if (result) return result;
          }
        }
      }
    }
    return null;
  }

  const originalParse = JSON.parse;
  JSON.parse = function (...args) {
    const result = originalParse.apply(this, args);
    try {
      scan(result);
    } catch {
      // A malformed or unrelated response must not affect page playback.
    }
    return result;
  };

  // The feed also loads works through fetch/Response.json(), which never
  // reaches JSON.parse, so those responses are inspected as well.
  if (typeof window.fetch === "function") {
    const originalFetch = window.fetch;
    window.fetch = async function (...args) {
      const response = await originalFetch.apply(this, args);
      try {
        const url = typeof args[0] === "string" ? args[0] : args[0]?.url || "";
        if (/aweme|feed|detail|post/i.test(url)) {
          const clone = response.clone();
          clone
            .json()
            .then((data) => scan(data))
            .catch(() => {});
        }
      } catch {
        // Reading the body must never break the page request.
      }
      return response;
    };
  }

  if (typeof window.Response === "function" && window.Response.prototype) {
    const originalJson = window.Response.prototype.json;
    window.Response.prototype.json = async function (...args) {
      const data = await originalJson.apply(this, args);
      try {
        scan(data);
      } catch {
        // A malformed or unrelated response must not affect page playback.
      }
      return data;
    };
  }

  if (typeof window.XMLHttpRequest === "function") {
    const originalOpen = window.XMLHttpRequest.prototype.open;
    const originalSend = window.XMLHttpRequest.prototype.send;
    window.XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__douyinCleanUrl = String(url || "");
      return originalOpen.call(this, method, url, ...rest);
    };
    window.XMLHttpRequest.prototype.send = function (...args) {
      this.addEventListener("load", () => {
        try {
          if (!/aweme|feed|detail|post/i.test(this.__douyinCleanUrl || "")) return;
          if (this.responseType && this.responseType !== "text") return;
          scan(JSON.parse(this.responseText));
        } catch {
          // Ignore responses that are not JSON.
        }
      });
      return originalSend.apply(this, args);
    };
  }

  window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== "douyin-clean-content") return;
    const { requestId, elementId, videoId } = event.data;
    const element = [...document.querySelectorAll("[data-douyin-clean-video-key]")].find(
      (candidate) => candidate.dataset.douyinCleanVideoKey === String(elementId)
    );
    let result = (element && resolveElement(element)) || null;
    if (!result && videoId) result = videos.get(videoId) || null;
    if (!result) result = latestVideo();
    window.postMessage({
      source: "douyin-clean-resolver",
      requestId,
      result,
    }, "*");
  });

  document.addEventListener("play", (event) => {
    const result = resolveElement(event.target);
    if (result) {
      window.postMessage({ source: "douyin-clean-resolver", result }, "*");
    }
  }, true);
})();
