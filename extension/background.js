"use strict";

const ALLOWED_VIDEO_HOSTS = [
  "douyin.com",
  "douyinvod.com",
  "douyincdn.com",
  "bytecdn.cn",
  "snssdk.com",
  "amemv.com",
];
const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024;
const PENDING_TTL_MS = 120000;

// downloadId -> { tabId, requestIds }
const downloadOrigins = new Map();
// downloadId -> Set<requestId>
const downloadRequests = new Map();

function isAllowedHost(hostname, domain) {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function getDownloadUrl(value) {
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      !ALLOWED_VIDEO_HOSTS.some((domain) => isAllowedHost(url.hostname, domain))
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function getFilename(videoId) {
  const id = /^\d{5,30}$/.test(videoId || "") ? videoId : Date.now();
  return `抖音视频-${id}.mp4`;
}

function sanitizeVideoFilename(filename, videoId) {
  const safeName = (filename || getFilename(videoId)).replace(/\.[^.\\/]+$/, "");
  return `${safeName || `抖音视频-${videoId || Date.now()}`}.mp4`;
}

function storageKey(downloadId) {
  return `dyDownload:${downloadId}`;
}

async function rememberDownload(downloadId, record) {
  downloadOrigins.set(downloadId, record);
  try {
    await chrome.storage.session.set({ [storageKey(downloadId)]: record });
  } catch {
    // The in-memory map still serves the current worker lifetime.
  }
}

async function loadDownload(downloadId) {
  const cached = downloadOrigins.get(downloadId);
  if (cached) return cached;
  try {
    const stored = await chrome.storage.session.get(storageKey(downloadId));
    const record = stored?.[storageKey(downloadId)];
    if (record) downloadOrigins.set(downloadId, record);
    return record || null;
  } catch {
    return null;
  }
}

async function forgetDownload(downloadId) {
  downloadOrigins.delete(downloadId);
  try {
    await chrome.storage.session.remove(storageKey(downloadId));
  } catch {
    // Nothing else depends on the stored record.
  }
}

function notifyState(record, state, reason) {
  const tabId = record?.tabId;
  if (!tabId) return;
  const requestIds = [...(record?.requestIds || [])];
  try {
    chrome.tabs.sendMessage(tabId, {
      type: "DY_DOWNLOAD_STATE",
      state,
      reason: reason || "",
      requestId: requestIds[0] || "",
    }).catch(() => {});
  } catch {
    // The tab may have been closed before the state could be delivered.
  }
}

async function blobToDataUrl(blob) {
  const buffer = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < buffer.length; index += chunkSize) {
    binary += String.fromCharCode.apply(
      null,
      buffer.subarray(index, index + chunkSize)
    );
  }
  return `data:${blob.type || "video/mp4"};base64,${btoa(binary)}`;
}

async function fetchVideo(url) {
  const response = await fetch(url, {
    method: "GET",
    headers: {
      Range: "bytes=0-",
      Accept: "video/mp4,video/*;q=0.9,*/*;q=0.8",
    },
    credentials: "omit",
    redirect: "follow",
  });
  if (!response.ok) {
    const error = new Error(
      response.status === 403 || response.status === 401
        ? "视频服务器拒绝访问该地址"
        : `视频服务器返回 ${response.status}`
    );
    error.reason = "server";
    throw error;
  }

  const contentType = response.headers.get("content-type") || "";
  const range = response.headers.get("content-range") || "";
  const totalBytes = Number(
    range.match(/\/(\d+)$/)?.[1] || response.headers.get("content-length")
  );
  if (totalBytes > MAX_VIDEO_BYTES) {
    const error = new Error("视频超过 2 GB，暂不支持直接保存");
    error.reason = "server";
    throw error;
  }
  if (!/^video\//i.test(contentType)) {
    const error = new Error("服务器未返回视频文件");
    error.reason = "server";
    throw error;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  let validHeader = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
    if (!validHeader && size >= 12) {
      const header = new Uint8Array(
        chunks[0].buffer,
        chunks[0].byteOffset,
        Math.min(chunks[0].byteLength, 16)
      );
      validHeader = String.fromCharCode(...header.slice(4, 8)) === "ftyp";
      if (!validHeader) {
        await reader.cancel();
        const error = new Error("服务器返回的不是 MP4 视频");
        error.reason = "server";
        throw error;
      }
    }
    if (size > MAX_VIDEO_BYTES) {
      await reader.cancel();
      const error = new Error("视频超过 2 GB，暂不支持直接保存");
      error.reason = "server";
      throw error;
    }
  }
  if (!size || !validHeader) {
    const error = new Error("服务器未返回有效的 MP4 视频");
    error.reason = "server";
    throw error;
  }
  return new Blob(chunks, { type: "video/mp4" });
}

async function startBrowserDownload(blob, filename, tabId, requestId) {
  // MV3 service workers do not expose URL.createObjectURL, so the video is
  // handed to the browser as a data URL instead.
  const dataUrl = await blobToDataUrl(blob);

  let downloadId;
  try {
    downloadId = await chrome.downloads.download({
      url: dataUrl,
      filename,
      conflictAction: "uniquify",
      saveAs: false,
    });
  } catch {
    const failure = new Error("浏览器拒绝保存该文件，请检查下载权限与下载位置");
    failure.reason = "save";
    throw failure;
  }

  const requestIds = new Set(requestId ? [requestId] : []);
  downloadRequests.set(downloadId, requestIds);
  await rememberDownload(downloadId, { tabId, requestIds: [...requestIds] });

  // A small Blob can finish before the download event is delivered, so the
  // current state is checked here to avoid losing the completion notice.
  scheduleStatusWatch(downloadId);

  return downloadId;
}

async function completeDownload(downloadId) {
  const record = await loadDownload(downloadId);
  await forgetDownload(downloadId);
  downloadRequests.delete(downloadId);
  clearStatusWatch(downloadId);
  notifyState(record, "complete");
}

async function interruptDownload(downloadId) {
  const record = await loadDownload(downloadId);
  await forgetDownload(downloadId);
  downloadRequests.delete(downloadId);
  clearStatusWatch(downloadId);
  notifyState(record, "error", "save");
}

async function clearStatusWatch(downloadId) {
  const pending = await loadPendingDownloads();
  pending.delete(String(downloadId));
  await savePendingDownloads(pending);
  try {
    await chrome.alarms.clear(`dyDownload:${downloadId}`);
  } catch {
    // The alarm may already be gone.
  }
}

// The service worker is suspended during long downloads, so the final state is
// polled with alarms, which keep running while the worker is idle.
async function checkDownloadState(downloadId) {
  let item;
  try {
    [item] = await chrome.downloads.search({ id: downloadId });
  } catch {
    return false;
  }
  if (!item) return false;
  if (item.state === "complete") {
    await completeDownload(downloadId);
    return true;
  }
  if (item.state === "interrupted") {
    await interruptDownload(downloadId);
    return true;
  }
  return false;
}

async function scheduleStatusWatch(downloadId) {
  const pending = await loadPendingDownloads();
  pending.set(String(downloadId), Date.now());
  await savePendingDownloads(pending);
  try {
    await chrome.alarms.create(`dyDownload:${downloadId}`, {
      delayInMinutes: 0.02,
      periodInMinutes: 0.02,
    });
  } catch {
    // The alarms permission may be unavailable; the download events still fire.
  }
}

async function savePendingDownloads(pending) {
  try {
    await chrome.storage.session.set({ dyPendingDownloads: [...pending.entries()] });
  } catch {
    // The in-memory copy still works within this worker lifetime.
  }
}

async function loadPendingDownloads() {
  try {
    const stored = await chrome.storage.session.get("dyPendingDownloads");
    const entries = stored?.dyPendingDownloads || [];
    return new Map(entries);
  } catch {
    return new Map();
  }
}

async function handleStatusAlarm(alarm) {
  if (!alarm.name?.startsWith("dyDownload:")) return;
  const downloadId = Number(alarm.name.slice("dyDownload:".length));
  const finished = await checkDownloadState(downloadId);
  if (finished) {
    const pending = await loadPendingDownloads();
    pending.delete(String(downloadId));
    await savePendingDownloads(pending);
    await chrome.alarms.clear(alarm.name).catch(() => {});
    return;
  }
  const pending = await loadPendingDownloads();
  const startedAt = pending.get(String(downloadId)) || Date.now();
  if (Date.now() - startedAt > 30 * 60 * 1000) {
    pending.delete(String(downloadId));
    await savePendingDownloads(pending);
    await chrome.alarms.clear(alarm.name).catch(() => {});
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  handleStatusAlarm(alarm).catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  restoreStatusWatches().catch(() => {});
});

chrome.runtime.onInstalled.addListener(() => {
  restoreStatusWatches().catch(() => {});
});

async function restoreStatusWatches() {
  const pending = await loadPendingDownloads();
  for (const [downloadId, startedAt] of pending) {
    if (Date.now() - startedAt > 30 * 60 * 1000) {
      pending.delete(downloadId);
      continue;
    }
    await chrome.alarms
      .create(`dyDownload:${downloadId}`, {
        delayInMinutes: 0.02,
        periodInMinutes: 0.02,
      })
      .catch(() => {});
  }
  await savePendingDownloads(pending);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type !== "DY_DOWNLOAD_VIDEO") return;

  const urls = [...new Set([message.url, ...(message.urls || [])])]
    .map(getDownloadUrl)
    .filter(Boolean);
  let senderUrl;
  try {
    senderUrl = new URL(sender.url || sender.tab?.url || "");
  } catch {
    senderUrl = null;
  }

  if (
    sender.id !== chrome.runtime.id ||
    !sender.tab?.id ||
    senderUrl?.protocol !== "https:" ||
    !isAllowedHost(senderUrl.hostname, "douyin.com") ||
    !urls.length
  ) {
    sendResponse({
      ok: false,
      error: "当前视频不支持下载，请刷新页面后重试",
      reason: "server",
    });
    return;
  }

  (async () => {
    let lastReason = "server";
    for (const url of urls) {
      try {
        const video = await fetchVideo(url);
        const downloadId = await startBrowserDownload(
          video,
          sanitizeVideoFilename("", message.videoId),
          sender.tab.id,
          message.requestId
        );
        sendResponse({
          ok: true,
          completed: false,
          downloadId,
          size: video.size,
        });
        return;
      } catch (error) {
        lastReason = error?.reason === "save" ? "save" : "server";
        if (lastReason === "save") break;
        // Try the next mirror belonging to the same video.
      }
    }
    sendResponse({
      ok: false,
      error:
        lastReason === "save"
          ? "浏览器拒绝保存该文件，请检查下载权限与下载位置"
          : "视频服务器拒绝访问该视频，请稍后重试或换一条视频",
      reason: lastReason,
    });
  })().catch((error) =>
    sendResponse({
      ok: false,
      error: error?.message || "下载失败，请稍后重试",
      reason: "server",
    })
  );

  return true;
});

chrome.downloads.onChanged.addListener((change) => {
  if (change.state?.current === "complete") {
    completeDownload(change.id).catch(() => {});
  } else if (change.state?.current === "interrupted") {
    interruptDownload(change.id).catch(() => {});
  }
});
