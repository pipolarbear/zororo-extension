const CONCURRENCY = 3;
const STORAGE_KEY = "queue";

let queue = [];
let activeCount = 0;
let processing = false;
let nextId = 1;
let queueReady = null;
const extCache = new Map();
// In-memory tracking only. Pending starts are the items whose
// chrome.downloads.download() call has not resolved yet; handledAttempts
// makes terminal handling idempotent per queue item and attempt.
const pendingStarts = new Set();
const handledAttempts = new WeakMap();
const cleanedAttempts = new WeakMap();
const downloadTraces = new WeakMap();
let pendingKeepaliveTimer = null;
let probeChain = Promise.resolve();

/* @telemetry-start */
if (typeof importScripts === "function") {
  try { importScripts("telemetry.js"); } catch (e) { try { console.warn("[zororo] importScripts(telemetry.js) failed:", e); } catch { } }
}
function telemetry(event, fields) {
  try {
    // emit() only enqueues into durable storage, so it is safe not to await
    // callers that do not care about completion.
    return self.ZororoTelemetry?.emit?.(event, fields);
  } catch (e) {
    try { console.warn("[zororo] telemetry emit failed:", e); } catch { }
    try { chrome.storage.local.set({ telemetryLastSendError: { at: new Date().toISOString(), ctx: "background", event, err: String(e && (e.message || e)) } }); } catch { }
  }
}
(async () => {
  try {
    await self.ZororoTelemetry?.checkPending?.("pending_outbox");
    await self.ZororoTelemetry?.boot?.({
      version: chrome.runtime.getManifest().version,
      online: typeof navigator !== "undefined" ? navigator.onLine : null,
    });
  } catch { }
})();
/* @telemetry-end */

function urlHost(u) {
  try { return new URL(u).host; } catch { return ""; }
}
function rawError(e) {
  return `${(e && e.name) || "Error"}: ${(e && e.message) || String(e || "")}`.slice(0, 8000);
}
function onlineNow() {
  return typeof navigator !== "undefined" ? navigator.onLine : null;
}

// Chromium-only "ask where to save each file" detection. There is no API to
// read the setting, so we infer it from a download staying in_progress with
// zero bytes and no target filename, plus a slow downloads.download call.
function isChromiumBrowser() {
  const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
  return /Chrome\/|Chromium\//.test(ua) && !/Firefox\//.test(ua);
}

async function downloadSettingsUrl() {
  const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
  try {
    if (navigator.brave && await navigator.brave.isBrave()) return "brave://settings/downloads";
  } catch { }
  if (/Edg\//.test(ua)) return "edge://settings/downloads";
  if (/OPR\//.test(ua)) return "opera://settings/downloads";
  if (/Vivaldi\//.test(ua)) return "vivaldi://settings/downloads";
  if (/Chrome\/|Chromium\//.test(ua)) return "chrome://settings/downloads";
  return "";
}

const PROMPT_CLEAR_STREAK = 2;
const CLEAN_STREAK_KEY = "downloadPromptCleanStreak";
let promptHintChain = Promise.resolve();

// Storage is read fresh every time (no cache), and writes are serialized so
// concurrent downloads cannot flip the flag out of order.
function setPromptHint(value) {
  const task = promptHintChain.then(async () => {
    if (!isChromiumBrowser()) return;
    value = value === true;
    try {
      const d = await chrome.storage.local.get({
        downloadPromptHint: false,
        [CLEAN_STREAK_KEY]: 0,
      });
      if ((d.downloadPromptHint === true) === value) {
        if (value && (d[CLEAN_STREAK_KEY] || 0) !== 0) {
          await chrome.storage.local.set({ [CLEAN_STREAK_KEY]: 0 });
        }
        return;
      }
      await chrome.storage.local.set({
        downloadPromptHint: value,
        [CLEAN_STREAK_KEY]: 0,
      });
    } catch { }
  });
  promptHintChain = task.catch(() => { });
  return task;
}

// Any evidence that the browser is waiting on a Save As confirmation.
function notePromptEvidence() {
  return setPromptHint(true);
}

function claimCleanAttempt(item) {
  let seen = cleanedAttempts.get(item);
  if (!seen) {
    seen = new Set();
    cleanedAttempts.set(item, seen);
  }
  const key = String(item.attempt || 1);
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

// Clearing needs a small streak of downloads that reached a normal target or
// completed, so one unusual start cannot clear a real prompt warning. The
// streak is persisted so worker restarts do not lose clean evidence.
async function noteCleanStart(item) {
  if (!isChromiumBrowser()) return;
  if (item && !claimCleanAttempt(item)) return;
  const task = promptHintChain.then(async () => {
    try {
      const d = await chrome.storage.local.get({
        downloadPromptHint: false,
        [CLEAN_STREAK_KEY]: 0,
      });
      if (d.downloadPromptHint !== true) {
        if ((d[CLEAN_STREAK_KEY] || 0) !== 0) {
          await chrome.storage.local.set({ [CLEAN_STREAK_KEY]: 0 });
        }
        return;
      }
      const streak = Number(d[CLEAN_STREAK_KEY] || 0) + 1;
      if (streak >= PROMPT_CLEAR_STREAK) {
        await chrome.storage.local.set({
          downloadPromptHint: false,
          [CLEAN_STREAK_KEY]: 0,
        });
      } else {
        await chrome.storage.local.set({ [CLEAN_STREAK_KEY]: streak });
      }
    } catch { }
  });
  promptHintChain = task.catch(() => { });
  return task;
}

function isCancelPromptEvidence(dl) {
  return !!(dl && (dl.bytesReceived || 0) === 0 && !dl.filename);
}

function probeLog(entry) {
  const task = probeChain.then(async () => {
    try {
      const { debugTelemetry } = await chrome.storage.local.get({ debugTelemetry: false });
      if (!debugTelemetry) return;
      const { downloadProbe = [] } = await chrome.storage.local.get({ downloadProbe: [] });
      downloadProbe.push(entry);
      await chrome.storage.local.set({ downloadProbe: downloadProbe.slice(-20) });
    } catch { }
  });
  probeChain = task.catch(() => { });
  return task;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function watchPromptHint(downloadId, item, callMs = null) {
  if (!isChromiumBrowser()) return;
  const t0 = Date.now();
  let lateEmptySamples = 0;
  for (const target of [500, 1500, 2500, 4000]) {
    const wait = target - (Date.now() - t0);
    if (wait > 0) await sleep(wait);
    let d = null;
    try { d = (await chrome.downloads.search({ id: downloadId }))[0] || null; } catch { return; }
    const elapsed = Date.now() - t0;
    if (d) {
      await probeLog({
        at: new Date().toISOString(), elapsed_ms: elapsed, call_ms: callMs,
        queue_id: item.id, episode: item.episodeNum, state: d.state || "",
        filename: d.filename || "", bytes: d.bytesReceived || 0,
        total: d.totalBytes || 0, paused: !!d.paused,
      });
    }
    if (!d) return;
    if (d.state === "complete") {
      if (d.filename) await noteCleanStart(item);
      return;
    }
    if (d.state !== "in_progress") return;
    if (d.filename) {
      await noteCleanStart(item);
      return;
    }
    if (target >= 2500) {
      lateEmptySamples++;
      if (lateEmptySamples >= 2) {
        await notePromptEvidence();
        return;
      }
    }
  }
}

function isAbandonedReason(text) {
  const s = String(text || "");
  return /\bUSER_SHUTDOWN\b/i.test(s);
}

function isUserCancelReason(text) {
  const s = String(text || "");
  if (isAbandonedReason(s)) return false;
  if (/^(USER_CANCELED|USER_CANCELLED|PENDING_START_LOST)$/i.test(s)) return true;
  return /\b(?:USER_CANCELED|USER_CANCELLED|cancel(?:l)?ed|aborted?)\b/i.test(s);
}

function isCancelReason(text) {
  return isAbandonedReason(text) || isUserCancelReason(text);
}

function outcomeForReason(text) {
  if (isAbandonedReason(text)) return "abandoned";
  if (isUserCancelReason(text)) return "cancelled";
  return "failed";
}

function claimAttempt(item) {
  let seen = handledAttempts.get(item);
  if (!seen) {
    seen = new Set();
    handledAttempts.set(item, seen);
  }
  const key = String(item.attempt || 1);
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
}

// A pending chrome.downloads.download() call can stay open behind a native
// Save As dialog. Keep the MV3 worker alive so its callback (and a cancel
// rejection) is not lost to an idle shutdown.
function updatePendingKeepalive() {
  if (pendingStarts.size > 0) {
    if (!pendingKeepaliveTimer) {
      pendingKeepaliveTimer = setInterval(() => {
        try {
          chrome.runtime.getPlatformInfo(() => { });
        } catch { }
      }, 20000);
    }
  } else if (pendingKeepaliveTimer) {
    clearInterval(pendingKeepaliveTimer);
    pendingKeepaliveTimer = null;
  }
}

function addPendingStart(id) {
  pendingStarts.add(id);
  updatePendingKeepalive();
}

function clearPendingStart(id) {
  if (!pendingStarts.delete(id)) return;
  updatePendingKeepalive();
}

function classifyDownload(dl, fallbackErr) {
  if (dl) {
    if (dl.state === "complete") return { outcome: "completed", reason: "" };
    if (dl.state === "in_progress") return { outcome: "in_progress", reason: "" };
    if (dl.state === "interrupted") {
      const reason = dl.error || fallbackErr || "UNKNOWN";
      return { outcome: outcomeForReason(reason), reason };
    }
  }
  if (fallbackErr) {
    return { outcome: outcomeForReason(fallbackErr), reason: fallbackErr };
  }
  return { outcome: "unknown", reason: "missing" };
}

function downloadStartMs(dl) {
  const t = Date.parse((dl && dl.startTime) || "");
  return Number.isFinite(t) ? t : 0;
}

function downloadMatchesItem(dl, item) {
  if (!dl) return false;
  if (item.downloadUrl && (dl.url === item.downloadUrl || dl.finalUrl === item.downloadUrl)) {
    return true;
  }
  if (item.targetRel && dl.filename) {
    const target = String(item.targetRel).replace(/\\/g, "/").replace(/^\/+/, "");
    const filename = String(dl.filename).replace(/\\/g, "/");
    if (target && (filename === target || filename.endsWith("/" + target))) return true;
  }
  return false;
}

function attachItemForDownload(dl) {
  if (!dl) return null;
  const existing = queue.find((e) => e.downloadId === dl.id);
  if (existing) return existing;
  const candidates = queue.filter((e) =>
    e.downloadId == null &&
    (e.status === "downloading" || e.status === "unknown") &&
    downloadMatchesItem(dl, e)
  );
  if (!candidates.length) return null;
  candidates.sort((a, b) => {
    const sd = (a.status === "downloading" ? 0 : 1) - (b.status === "downloading" ? 0 : 1);
    if (sd !== 0) return sd;
    return (b.id || 0) - (a.id || 0);
  });
  candidates[0].downloadId = dl.id;
  return candidates[0];
}

function findDownloadRecord(downloads, item) {
  if (item.downloadId != null) {
    return downloads.find((d) => d.id === item.downloadId) || null;
  }
  const since = item.startedAt ? item.startedAt - 5000 : 0;
  const matches = downloads.filter((d) => {
    if (!downloadMatchesItem(d, item)) return false;
    const started = downloadStartMs(d);
    if (since && started && started < since) return false;
    return true;
  });
  matches.sort((a, b) => downloadStartMs(b) - downloadStartMs(a));
  return matches[0] || null;
}

// Returns a DownloadItem, null when confirmed absent, or undefined when the
// search itself failed (callers must not treat that as missing).
async function searchDownloadById(id, item) {
  try {
    return (await chrome.downloads.search({ id }))[0] || null;
  } catch (err) {
    if (item) traceSearchError(item, err);
    return undefined;
  }
}

async function locateDownload(item) {
  if (item.downloadId != null) return searchDownloadById(item.downloadId, item);
  try {
    const downloads = await chrome.downloads.search({});
    return findDownloadRecord(downloads, item);
  } catch (err) {
    traceSearchError(item, err);
    return undefined;
  }
}

function downloadDetails(dl) {
  return {
    bytes: dl && dl.bytesReceived != null ? dl.bytesReceived : (dl ? 0 : null),
    total: dl && dl.totalBytes != null ? dl.totalBytes : (dl ? 0 : null),
    state: dl ? dl.state || "" : "",
    error: dl ? dl.error || "" : "",
  };
}

function startDownload(options) {
  return new Promise((resolve) => {
    try {
      chrome.downloads.download(options, (id) => {
        const err = chrome.runtime.lastError;
        resolve({ id, error: err && err.message ? err.message : "" });
      });
    } catch (err) {
      resolve({ id: undefined, error: rawError(err) });
    }
  });
}

async function downloadFile(options) {
  const { id, error } = await startDownload(options);
  if (id == null) throw new Error(error || "DOWNLOAD_NOT_STARTED");
  return id;
}

function traceFor(item) {
  const attempt = item.attempt || 1;
  let tr = downloadTraces.get(item);
  if (!tr || tr.attempt !== attempt) {
    tr = { attempt, observed: null, events: [], searchError: null };
    downloadTraces.set(item, tr);
  }
  return tr;
}

function traceObservation(item, dl, source) {
  if (!dl) return;
  const tr = traceFor(item);
  tr.observed = {
    at: new Date().toISOString(),
    source: source || "",
    id: dl.id,
    state: dl.state || "",
    error: dl.error || "",
    bytes: dl.bytesReceived != null ? dl.bytesReceived : null,
    total: dl.totalBytes != null ? dl.totalBytes : null,
    paused: !!dl.paused,
    has_filename: !!dl.filename,
  };
}

function traceSearchError(item, err) {
  const tr = traceFor(item);
  tr.searchError = {
    at: new Date().toISOString(),
    err: rawError(err).slice(0, 500),
  };
}

function traceDelta(item, delta) {
  const tr = traceFor(item);
  tr.events.push({
    at: new Date().toISOString(),
    state: delta.state?.current || "",
    error: delta.error?.current || "",
    paused: delta.paused?.current ?? null,
    filename_changed: !!delta.filename,
    bytes: delta.bytesReceived?.current ?? null,
  });
  if (tr.events.length > 5) tr.events.shift();
}

function trackingLostProps(item, source) {
  const tr = traceFor(item);
  const obs = tr.observed;
  return {
    host: urlHost(item.downloadUrl), queue_id: item.id, episode: item.episodeNum,
    attempt: item.attempt || 1, download_id: item.downloadId ?? null,
    had_download_id: item.downloadId != null,
    target_known: !!item.targetRel,
    age_ms: item.enqueuedAt ? Date.now() - item.enqueuedAt : null,
    attempt_age_ms: item.startedAt ? Date.now() - item.startedAt : null,
    call_ms: item.callMs != null ? item.callMs : null,
    online: onlineNow(), source: source || "reconcile",
    last_state: obs ? obs.state : "",
    last_error: obs ? obs.error : "",
    last_bytes: obs ? obs.bytes : null,
    last_total: obs ? obs.total : null,
    last_paused: obs ? obs.paused : null,
    last_filename_present: obs ? obs.has_filename : null,
    last_observed_at: obs ? obs.at : "",
    last_observed_source: obs ? obs.source : "",
    last_search_error: tr.searchError ? tr.searchError.err : "",
    last_search_error_at: tr.searchError ? tr.searchError.at : "",
    recent_events: tr.events.slice(-5),
  };
}

async function finishCompleted(item, dl, source) {
  item.status = "completed";
  delete item.error;
  await saveQueue();
  broadcast();
  await noteCleanStart(item);
  const detail = downloadDetails(dl);
  /* @telemetry-start */
  telemetry("download", {
    action: "completed", title: item.showName || "", media_type: "show",
    season: item.season, show_id: item.showId || "", api: "download.video",
    duration_ms: item.startedAt ? Date.now() - item.startedAt : undefined,
    props: {
      host: urlHost(item.downloadUrl), queue_id: item.id, episode: item.episodeNum,
      bytes_received: detail.bytes, total_bytes: detail.total,
      age_ms: item.enqueuedAt ? Date.now() - item.enqueuedAt : null,
      attempt: item.attempt || 1, online: onlineNow(),
      source: source || "reconcile", download_state: detail.state || "complete",
    },
  });
  /* @telemetry-end */
}

async function settleCompleted(item, dl, source) {
  if (!queue.includes(item) || !claimAttempt(item)) return false;
  await finishCompleted(item, dl, source);
  return true;
}

async function finishCancelled(item, reason, source, dl) {
  item.status = "cancelled";
  item.error = reason;
  if (isChromiumBrowser() && dl && isCancelPromptEvidence(dl) && /cancel/i.test(String(reason))) {
    notePromptEvidence();
  }
  await saveQueue();
  broadcast();
  const detail = downloadDetails(dl);
  const normalized = /PENDING_START_LOST/i.test(String(reason || ""))
    ? "PENDING_START_LOST" : "USER_CANCELED";
  /* @telemetry-start */
  telemetry("download", {
    action: "cancelled", title: item.showName || "", media_type: "show",
    season: item.season, show_id: item.showId || "", api: "download.video",
    err: reason, reason: normalized,
    props: {
      host: urlHost(item.downloadUrl), queue_id: item.id, episode: item.episodeNum,
      bytes_received: detail.bytes, total_bytes: detail.total,
      age_ms: item.enqueuedAt ? Date.now() - item.enqueuedAt : null,
      attempt: item.attempt || 1, online: onlineNow(),
      source: source || "reconcile", download_state: detail.state || "interrupted",
      download_error: detail.error || reason,
    },
  });
  /* @telemetry-end */
}

async function settleCancelled(item, reason, source, dl) {
  if (!queue.includes(item) || !claimAttempt(item)) return false;
  await finishCancelled(item, reason, source, dl);
  return true;
}

async function finishAbandoned(item, reason, source, dl) {
  const normalized = "USER_SHUTDOWN";
  item.status = "abandoned";
  item.error = reason || normalized;
  await saveQueue();
  broadcast();
  const detail = downloadDetails(dl);
  /* @telemetry-start */
  telemetry("download", {
    action: "abandoned", title: item.showName || "", media_type: "show",
    season: item.season, show_id: item.showId || "", api: "download.video",
    err: reason || normalized, reason: normalized,
    props: {
      host: urlHost(item.downloadUrl), queue_id: item.id, episode: item.episodeNum,
      bytes_received: detail.bytes, total_bytes: detail.total,
      age_ms: item.enqueuedAt ? Date.now() - item.enqueuedAt : null,
      attempt: item.attempt || 1, online: onlineNow(),
      source: source || "reconcile", download_state: detail.state || "interrupted",
      download_error: detail.error || reason || normalized,
      target_known: !!item.targetRel,
    },
  });
  /* @telemetry-end */
}

async function settleAbandoned(item, reason, source, dl) {
  if (!queue.includes(item) || !claimAttempt(item)) return false;
  await finishAbandoned(item, reason, source, dl);
  return true;
}

async function settleUnknown(item, reason, source) {
  if (!queue.includes(item)) return false;
  item.status = "unknown";
  item.error = reason;
  await saveQueue();
  broadcast();
  const evidence = trackingLostProps(item, source);
  /* @telemetry-start */
  telemetry("download", {
    action: "tracking_lost", title: item.showName || "", media_type: "show",
    season: item.season, show_id: item.showId || "", api: "download.video",
    err: "DOWNLOAD_RECORD_MISSING", reason: "DOWNLOAD_RECORD_MISSING",
    props: evidence,
  });
  /* @telemetry-end */
  await probeLog({
    event: "unknown", at: new Date().toISOString(), queue_id: item.id,
    episode: item.episodeNum, reason: String(reason || ""),
    source: source || "", download_id: item.downloadId ?? null,
    had_download_id: evidence.had_download_id, last_state: evidence.last_state,
    last_error: evidence.last_error, last_observed_at: evidence.last_observed_at,
    last_search_error: evidence.last_search_error,
  });
  return true;
}

async function finishFailed(item, errText, opts) {
  const attempt = opts.attempt || item.attempt || 1;
  const detail = downloadDetails(opts.dl);
  item.status = "failed";
  item.error = errText;
  await saveQueue();
  broadcast();
  /* @telemetry-start */
  telemetry("download", {
    action: "failed", title: item.showName || "", media_type: "show",
    season: item.season, show_id: item.showId || "", api: "download.video",
    err: errText,
    props: {
      stack: String(opts.stack || "").slice(0, 16000),
      host: urlHost(item.downloadUrl), queue_id: item.id, episode: item.episodeNum,
      age_ms: item.enqueuedAt ? Date.now() - item.enqueuedAt : null,
      bytes_received: opts.bytes != null ? opts.bytes : detail.bytes,
      total_bytes: opts.total != null ? opts.total : detail.total,
      attempt, call_ms: opts.callMs != null ? opts.callMs : null,
      online: onlineNow(), source: opts.source || "unknown",
      download_state: opts.downloadState != null ? opts.downloadState : detail.state,
      download_error: detail.error || errText,
    },
  });
  /* @telemetry-end */
}

async function handleMediaFailure(item, errText, opts = {}) {
  if (!queue.includes(item)) return false;
  if (item.cancelRequested) {
    return settleCancelled(item, "USER_CANCELED", opts.source || "rejected", opts.dl || null);
  }
  const initialOutcome = outcomeForReason(errText);
  if (initialOutcome === "abandoned") {
    return settleAbandoned(item, errText, opts.source || "rejected", opts.dl || null);
  }
  if (initialOutcome === "cancelled") {
    return settleCancelled(item, errText, opts.source || "rejected", opts.dl || null);
  }
  const attempt = item.attempt || 1;
  const callMs = opts.callMs != null ? opts.callMs : (item.callMs != null ? item.callMs : null);
  let claimed = false;
  if (!opts.noRetry && attempt < 2 && item.episodeId && isRetryableError(errText)) {
    if (!claimAttempt(item)) return false;
    claimed = true;
    try {
      const fresh = await fetchFreshEpisode(item.episodeId);
      if (!queue.includes(item)) return false;
      if (item.cancelRequested) {
        await finishCancelled(item, "USER_CANCELED", opts.source || "rejected", opts.dl || null);
        return true;
      }
      const prevErr = errText;
      item.downloadUrl = fresh.downloadUrl;
      item.subtitles = fresh.subtitles;
      item.attempt = attempt + 1;
      item.status = "queued";
      delete item.error;
      delete item.downloadId;
      delete item.startedAt;
      delete item.callMs;
      await saveQueue();
      broadcast();
      /* @telemetry-start */
      telemetry("download", {
        action: "retry", title: item.showName || "", media_type: "show",
        season: item.season, show_id: item.showId || "", api: "download.video",
        err: prevErr,
        props: {
          queue_id: item.id, episode: item.episodeNum, host: urlHost(item.downloadUrl),
          attempt: item.attempt, call_ms: callMs, online: onlineNow(),
          source: opts.source || "unknown",
        },
      });
      /* @telemetry-end */
      if (!opts.fromRecovery) processNext();
      return true;
    } catch (refreshErr) {
      errText = errText + " | refresh: " + rawError(refreshErr);
    }
  }
  if (!claimed && !claimAttempt(item)) return false;
  if (!queue.includes(item)) return false;
  if (item.cancelRequested) {
    await finishCancelled(item, "USER_CANCELED", opts.source || "rejected", opts.dl || null);
    return true;
  }
  await finishFailed(item, errText, { ...opts, attempt, callMs });
  return true;
}

async function reconcileItem(item, opts = {}) {
  if (!queue.includes(item)) return "removed";
  let dl = opts.dl || null;
  if (!dl && (item.downloadId != null || opts.searchUrl)) {
    const found = await locateDownload(item);
    if (found === undefined) {
      if (!opts.fallbackErr) return "search_failed";
      dl = null;
    } else {
      dl = found;
    }
  }
  if (dl && item.downloadId !== dl.id) {
    item.downloadId = dl.id;
    await saveQueue();
  }
  if (dl) traceObservation(item, dl, opts.source || "reconcile");
  const fallbackErr = opts.fallbackErr || "";
  const cls = classifyDownload(dl, fallbackErr);
  const source = opts.source || "reconcile";

  if (cls.outcome === "in_progress") return "in_progress";
  if (cls.outcome === "completed") {
    await settleCompleted(item, dl, source);
    return "completed";
  }
  if (cls.outcome === "cancelled") {
    await settleCancelled(item, cls.reason, source, dl);
    return "cancelled";
  }
  if (cls.outcome === "abandoned") {
    await settleAbandoned(item, cls.reason, source, dl);
    return "abandoned";
  }
  if (cls.outcome === "failed") {
    const handled = await handleMediaFailure(item, cls.reason, {
      ...opts, dl, source,
    });
    return handled ? "failed" : "ignored";
  }
  if (opts.unknownOnMissing) {
    if (item.downloadId == null) {
      const handled = await settleCancelled(item, "PENDING_START_LOST", source, null);
      return handled ? "cancelled" : "ignored";
    }
    const handled = await settleUnknown(item, opts.missingReason || cls.reason || "missing", source);
    return handled ? "unknown" : "ignored";
  }
  return "missing";
}

async function loadQueue() {
  const data = await chrome.storage.local.get(STORAGE_KEY);
  queue = data[STORAGE_KEY] || [];
  nextId = queue.reduce((max, e) => Math.max(max, (e.id || 0) + 1), 1);

  let migrated = false;
  for (const item of queue) {
    if (item.downloadId == null &&
        ((item.status === "unknown" && (item.error === "lost" || item.error === "missing" || item.error === "abandoned")) ||
         (item.status === "abandoned" && (item.error === "PENDING_START_LOST" || item.error === "abandoned")))) {
      item.status = "cancelled";
      item.error = "PENDING_START_LOST";
      migrated = true;
    }
  }
  if (migrated) {
    await saveQueue();
    broadcast();
  }
  const stalled = queue.filter((e) => e.status === "downloading");
  let stalledChanged = false;
  for (const item of stalled) {
    if (!queue.includes(item)) continue;
    const beforeStatus = item.status;
    const beforeDownloadId = item.downloadId;
    await reconcileItem(item, {
      source: "recovery", searchUrl: true, unknownOnMissing: true,
      missingReason: "lost", fromRecovery: true,
    });
    if (item.status !== beforeStatus || item.downloadId !== beforeDownloadId) {
      stalledChanged = true;
    }
  }
  if (stalledChanged) await saveQueue();
  if (queue.some((e) => e.status === "queued")) {
    setTimeout(() => { processNext().catch(() => { }); }, 0);
  }
}

async function reconcileQueue() {
  const targets = queue.filter((e) => e.status === "downloading");
  for (const item of targets) {
    if (!queue.includes(item) || pendingStarts.has(item.id)) continue;
    await reconcileItem(item, {
      source: "watch", searchUrl: true, unknownOnMissing: true,
      missingReason: "lost", fromRecovery: true,
    });
  }
}

function ensureQueue() {
  if (!queueReady) queueReady = loadQueue();
  return queueReady;
}

function trimQueue() {
  if (queue.length > 100) {
    queue = [...queue].sort((a, b) => b.id - a.id).slice(0, 100);
  }
}

async function saveQueue() {
  trimQueue();
  await chrome.storage.local.set({ [STORAGE_KEY]: queue });
}

function broadcast() {
  chrome.runtime.sendMessage({ type: "queue-update", queue }).catch(() => {});
}

async function getConfig() {
  const defaults = { rootDir: "OroroTV", subtitleLangs: ["en"], defaultSubLang: "en" };
  const data = await chrome.storage.sync.get(Object.keys(defaults));
  return { ...defaults, ...data };
}

function safePath(str) {
  return str.replace(/[<>:"/\\|?*]+/g, "").trim();
}

const CATALOG_KEY = "ororoCatalogV2";
const CATALOG_TTL = 12 * 60 * 60 * 1000;
const REQUESTS_KEY = "contentRequests";
const WATCHED_KEY = "watched";

function normalizeImdbId(id) {
  if (!id) return null;
  const m = String(id).match(/(\d+)/);
  return m ? String(parseInt(m[1], 10)) : null;
}

function rawImdbId(imdbId) {
  return /^tt\d+$/i.test(String(imdbId)) ? String(imdbId) : "tt" + (normalizeImdbId(imdbId) || "");
}

async function recordRequest(title, imdbId) {
  const id = normalizeImdbId(imdbId);
  if (!id) return;
  const data = await chrome.storage.local.get(REQUESTS_KEY);
  const map = data[REQUESTS_KEY] || {};
  map[id] = { imdbId: rawImdbId(imdbId), title: title || "", requestedAt: Date.now() };
  await chrome.storage.local.set({ [REQUESTS_KEY]: map });
}

async function clearRequest(imdbId) {
  const id = normalizeImdbId(imdbId);
  if (!id) return;
  const data = await chrome.storage.local.get(REQUESTS_KEY);
  const map = data[REQUESTS_KEY] || {};
  if (map[id]) {
    delete map[id];
    await chrome.storage.local.set({ [REQUESTS_KEY]: map });
  }
}

async function fetchOroroCatalog() {
  const [showsRes, moviesRes] = await Promise.all([
    fetch("https://ororo.tv/api/v2/shows", { credentials: "include" }),
    fetch("https://ororo.tv/api/v2/movies", { credentials: "include" }),
  ]);
  if (showsRes.status === 401 || moviesRes.status === 401) return { loggedIn: false };
  const shows = showsRes.ok ? (await showsRes.json()).shows || [] : [];
  const movies = moviesRes.ok ? (await moviesRes.json()).movies || [] : [];
  const map = {};
  for (const s of shows) {
    const k = normalizeImdbId(s.imdb_id);
    if (k) map[k] = { type: "show", slug: s.slug, name: s.name, id: s.id };
  }
  for (const m of movies) {
    const k = normalizeImdbId(m.imdb_id);
    if (k) map[k] = { type: "movie", slug: m.slug || slugify(m.name), name: m.name, id: m.id };
  }
  return { loggedIn: true, map, fetchedAt: Date.now() };
}

async function getOroroCatalog() {
  const data = await chrome.storage.local.get(CATALOG_KEY);
  const cached = data[CATALOG_KEY];
  if (cached && cached.fetchedAt && Date.now() - cached.fetchedAt < CATALOG_TTL) return cached;
  const fresh = await fetchOroroCatalog();
  if (fresh.loggedIn) await chrome.storage.local.set({ [CATALOG_KEY]: fresh });
  return fresh;
}

async function getWatchedRating(hit) {
  if (!hit) return 0;
  const data = await chrome.storage.local.get(WATCHED_KEY);
  const watched = data[WATCHED_KEY] || [];
  const prefix = hit.type === "movie" ? "movie_" : "show_";
  const entry = watched.find(
    (w) => w && w.type === hit.type && (w.id === prefix + hit.id || (hit.slug && w.slug === hit.slug))
  );
  const rating = entry ? Number(entry.rating) : 0;
  return rating > 0 ? rating : 0;
}

async function checkOroro(imdbId) {
  const id = normalizeImdbId(imdbId);
  if (!id) return { loggedIn: true, found: false };
  const catalog = await getOroroCatalog();
  if (!catalog.loggedIn) return { loggedIn: false };
  const hit = catalog.map[id];
  if (hit) {
    await clearRequest(imdbId);
    return { loggedIn: true, found: true, ...hit, rating: await getWatchedRating(hit) };
  }
  const data = await chrome.storage.local.get(REQUESTS_KEY);
  const rec = (data[REQUESTS_KEY] || {})[id];
  return { loggedIn: true, found: false, requested: !!rec, requestedAt: rec ? rec.requestedAt : null };
}

async function requestContent(title, imdbId, mediaType) {
  const raw = /^tt\d+$/i.test(String(imdbId)) ? String(imdbId) : "tt" + (normalizeImdbId(imdbId) || "");
  const modalResp = await fetch("https://ororo.tv/en/modals/contentRequest", { credentials: "include" });
  if (modalResp.status === 401) return { ok: false, loggedIn: false };
  const html = await modalResp.text();
  const m = html.match(/name="authenticity_token"[^>]*value="([^"]+)"/);
  const body = new URLSearchParams();
  if (m) body.set("authenticity_token", m[1]);
  body.set("content_request[title]", title || "");
  body.set("content_request[link]", raw);
  const resp = await fetch("https://ororo.tv/en/content_requests", {
    method: "POST",
    credentials: "include",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest",
      "Accept": "application/json, text/javascript, */*; q=0.01",
    },
    body: body.toString(),
  });
  if (resp.status === 403) {
    const payload = encodeURIComponent(JSON.stringify({ title: title || "", imdbId: raw }));
    chrome.tabs.create({ url: "https://ororo.tv/en#zororo-request=" + payload });
    await recordRequest(title, imdbId);
    /* @telemetry-start */
    telemetry("request", { action: "fallback", title: title || "", imdb_id: raw, media_type: mediaType || "" });
    /* @telemetry-end */
    return { ok: true, viaTab: true };
  }
  if (!resp.ok) return { ok: false, error: "http-" + resp.status };
  await recordRequest(title, imdbId);
  /* @telemetry-start */
  telemetry("request", { action: "direct", title: title || "", imdb_id: raw, media_type: mediaType || "" });
  /* @telemetry-end */
  return { ok: true };
}

async function processNext() {
  await ensureQueue();
  if (processing) return;
  processing = true;

  while (activeCount < CONCURRENCY) {
    const item = queue.find((e) => e.status === "queued");
    if (!item) break;

    activeCount++;
    item.status = "downloading";
    item.startedAt = Date.now();
    addPendingStart(item.id);
    await saveQueue();
    broadcast();

    processItem(item).finally(() => {
      clearPendingStart(item.id);
      activeCount--;
      const match = queue.find((e) => e.id === item.id);
      if (match && match === item) {
        match.downloadId = item.downloadId;
        match.status = item.status;
        match.error = item.error;
      }
      saveQueue().then(() => {
        broadcast();
        processNext();
      });
    });
  }

  processing = false;
}

async function processItem(item) {
  let callStart = 0;
  let callAttempted = false;
  try {
    const config = await getConfig();
    const base = `${config.rootDir}/${safePath(item.showName)}/s${String(item.season).padStart(2, "0")}`;
    const epFile = `${base}/${String(item.episodeNum).padStart(2, "0")}.${safePath(item.episodeName || "Episode")}`;
    const targetRel = `${epFile}.mp4`;
    if (item.targetRel !== targetRel) {
      item.targetRel = targetRel;
      await saveQueue();
    }

    callStart = Date.now();
    item.startedAt = callStart;
    callAttempted = true;
    const started = await startDownload({
      url: item.downloadUrl,
      filename: targetRel,
      conflictAction: "uniquify",
      saveAs: false,
    });
    const callMs = Date.now() - callStart;
    if (started.id == null) {
      throw new Error(started.error || "DOWNLOAD_NOT_STARTED");
    }
    const downloadId = started.id;
    // Update identity/state synchronously before any further await. Early
    // onCreated/onChanged events may already have attached this ID and settled
    // the attempt; never overwrite a terminal status back to downloading.
    item.downloadId = downloadId;
    item.callMs = callMs;
    if (!["completed", "cancelled", "failed", "abandoned", "unknown"].includes(item.status)) {
      item.status = "downloading";
    }
    clearPendingStart(item.id);
    await saveQueue();
    if (callMs > 2000) {
      await probeLog({
        event: "slow_call", at: new Date().toISOString(), call_ms: callMs,
        queue_id: item.id, episode: item.episodeNum,
      });
    }

    const created = await reconcileItem(item, { source: "created" });
    if (created === "in_progress" || created === "missing") {
      watchPromptHint(downloadId, item, callMs);
    }
    if (item.status !== "downloading" && item.status !== "completed") return;

    const wantedLangs = config.subtitleLangs || ["en"];
    const defaultLang = config.defaultSubLang || wantedLangs[0];
    for (const sub of (item.subtitles || []).filter((s) => wantedLangs.includes(s.lang))) {
      if (!queue.includes(item)) break;
      try {
        const suffix = sub.lang === defaultLang ? "" : "." + sub.lang;
        await downloadFile({
          url: sub.url,
          filename: `${epFile}${suffix}.srt`,
          conflictAction: "uniquify",
          saveAs: false,
        });
      } catch (err) {
        if (!queue.includes(item)) break;
        const errText = rawError(err);
        if (isCancelReason(errText)) {
          if (isChromiumBrowser()) {
            await probeLog({
              event: "subtitle_cancelled", at: new Date().toISOString(),
              queue_id: item.id, episode: item.episodeNum, lang: sub.lang,
              err: errText,
            });
          }
          continue;
        }
        // subtitle failure is non-fatal, but still record the raw error
        /* @telemetry-start */
        telemetry("download", {
          action: "failed", title: item.showName || "", media_type: "show",
          season: item.season, show_id: item.showId || "", api: "download.subtitle",
          err: errText,
          props: {
            host: urlHost(sub.url), lang: sub.lang, queue_id: item.id,
            episode: item.episodeNum, online: onlineNow(),
            source: "subtitle", download_error: errText,
          },
        });
        /* @telemetry-end */
      }
    }
  } catch (err) {
    const callMs = callStart ? Date.now() - callStart : null;
    const errText = rawError(err);
    if (isChromiumBrowser()) {
      await probeLog({
        event: "rejected", at: new Date().toISOString(), call_ms: callMs,
        queue_id: item.id, episode: item.episodeNum, err: errText,
      });
      if (/cancel/i.test(String((err && err.message) || ""))) notePromptEvidence();
    }
    try {
      if (callAttempted) {
        const dl = await locateDownload(item);
        if (dl) {
          item.downloadId = dl.id;
          const outcome = await reconcileItem(item, {
            source: "rejected_record", dl, fallbackErr: errText,
            stack: String((err && err.stack) || ""), callMs,
          });
          if (outcome === "in_progress") {
            watchPromptHint(dl.id, item, callMs);
          }
        } else {
          await reconcileItem(item, {
            source: "rejected", fallbackErr: errText,
            stack: String((err && err.stack) || ""), callMs,
          });
        }
      } else {
        await handleMediaFailure(item, errText, {
          source: "setup", stack: String((err && err.stack) || ""), callMs,
        });
      }
    } finally {
      clearPendingStart(item.id);
    }
  }
}

function isRetryableError(text) {
  const s = String(text || "").toUpperCase();
  return s.includes("NETWORK_") || s.includes("TIMEOUT") ||
    s.includes("SERVER_FORBIDDEN") || s.includes("SERVER_BAD_CONTENT") || s.includes("SERVER_FAILED");
}

async function fetchFreshEpisode(episodeId) {
  const resp = await fetch("https://ororo.tv/api/v2/episodes/" + encodeURIComponent(episodeId), {
    credentials: "include",
  });
  if (!resp.ok) throw new Error("HTTP_" + resp.status);
  const data = await resp.json();
  if (!data.download_url) throw new Error("NO_DOWNLOAD_URL");
  return {
    downloadUrl: data.download_url,
    subtitles: (data.subtitles || []).map((s) => ({
      lang: s.lang,
      url: String(s.url || "").startsWith("http") ? s.url : "https://ororo.tv" + (s.url || ""),
    })),
  };
}

ensureQueue();

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  switch (msg.type) {
    /* @telemetry-start */
    case "telemetry":
      // Returning true keeps the worker alive until the event is durably
      // queued, so a tab closing right after the message cannot drop it.
      (async () => {
        try { await telemetry(msg.event, msg.fields || {}); } catch { }
        sendResponse({ ok: true });
      })();
      return true;
    case "telemetry-debug":
      try { if (self.ZororoTelemetry && self.ZororoTelemetry.setDebug) self.ZororoTelemetry.setDebug(msg.enabled === true); } catch { }
      return false;
    case "telemetry-status":
      (async () => {
        try { sendResponse(await self.ZororoTelemetry?.status?.()); }
        catch { sendResponse(null); }
      })();
      return true;
    /* @telemetry-end */
    case "open-download-settings":
      (async () => {
        try {
          const url = await downloadSettingsUrl();
          if (url) {
            await chrome.tabs.create({ url });
            sendResponse({ ok: true });
          } else {
            sendResponse({ ok: false });
          }
        } catch (e) {
          sendResponse({ ok: false, error: String((e && e.message) || e) });
        }
      })();
      return true;
    case "start-download":
      (async () => {
        await ensureQueue();
        const config = await getConfig();
        const episodes = msg.episodes || [];
        const normalize = (p) => String(p || "").replace(/\\/g, "/");
        const root = normalize(config.rootDir).replace(/\/+$/, "");

        const all = await chrome.downloads.search({});
        const diskBySeason = new Map();
        for (const ep of episodes) {
          const seasonNum = Number(ep.season);
          if (diskBySeason.has(seasonNum)) continue;
          const prefix = `${root}/${safePath(msg.showName)}/s${String(seasonNum).padStart(2, "0")}/`;
          const seen = new Set();
          for (const r of all) {
            if (r.state !== "complete" || r.exists === false || !r.filename) continue;
            const filename = normalize(r.filename);
            if (!filename.includes(prefix)) continue;
            const base = filename.slice(filename.lastIndexOf("/") + 1);
            const m = base.match(/^(\d+)\./);
            if (m) seen.add(parseInt(m[1], 10));
          }
          diskBySeason.set(seasonNum, seen);
        }

        let queuedCount = 0;
        let onDiskCount = 0;
        let alreadyQueuedCount = 0;
        const queuedSeasons = new Set();
        const skippedEpisodes = [];
        for (const ep of episodes) {
          const disk = diskBySeason.get(Number(ep.season));
          if (disk && disk.has(Number(ep.number))) {
            onDiskCount++;
            skippedEpisodes.push({ ep, reason: "ALREADY_ON_DISK" });
            continue;
          }
          const exists = queue.some(
            (q) =>
              q.showName === msg.showName &&
              q.downloadUrl === ep.downloadUrl &&
              (q.status === "queued" || q.status === "downloading")
          );
          if (exists) {
            alreadyQueuedCount++;
            skippedEpisodes.push({ ep, reason: "ALREADY_QUEUED" });
            continue;
          }
          queue.push({
            id: nextId++,
            showName: msg.showName,
            showId: msg.showId || "",
            season: ep.season,
            episodeNum: ep.number,
            episodeName: ep.name || `Episode ${ep.number}`,
            episodeId: ep.episodeId || "",
            downloadUrl: ep.downloadUrl,
            subtitles: ep.subtitles || [],
            status: "queued",
            attempt: 1,
            enqueuedAt: Date.now(),
          });
          queuedCount++;
          queuedSeasons.add(ep.season);
        }
        if (queuedCount > 0) {
          await saveQueue();
          broadcast();
          processNext();
        }
        /* @telemetry-start */
        const seasonList = Array.from(queuedSeasons)
          .sort((a, b) => Number(a) - Number(b)).join(",");
        telemetry("download", {
          action: "enqueue", title: msg.showName || "", media_type: "show",
          show_id: msg.showId || "", count: queuedCount, skipped_count: onDiskCount,
          season: seasonList || undefined,
          props: {
            requested_count: episodes.length,
            already_queued_count: alreadyQueuedCount,
          },
        });
        for (const { ep, reason } of skippedEpisodes) {
          telemetry("download", {
            action: "skipped", title: msg.showName || "", media_type: "show",
            season: ep.season, show_id: msg.showId || "", api: "download.video",
            reason,
            props: {
              episode: ep.number, host: urlHost(ep.downloadUrl),
              source: "click", online: onlineNow(),
            },
          });
        }
        /* @telemetry-end */
        sendResponse({ ok: true, queued: queuedCount, skipped: onDiskCount + alreadyQueuedCount });
      })();
      return true;

    case "get-queue":
      (async () => {
        await ensureQueue();
        sendResponse({ queue });
      })();
      return true;

    case "cancel-all": {
      (async () => {
        await ensureQueue();
        const cancelledItems = [];
        queue = queue.map((e) => {
          if (e.status === "queued") {
            const next = { ...e, status: "cancelled", error: "CANCEL_QUEUED" };
            cancelledItems.push(next);
            return next;
          }
          return e;
        });
        await saveQueue();
        broadcast();
        /* @telemetry-start */
        for (const item of cancelledItems) {
          telemetry("download", {
            action: "cancelled", title: item.showName || "", media_type: "show",
            season: item.season, show_id: item.showId || "", api: "download.video",
            err: "CANCEL_QUEUED", reason: "CANCEL_QUEUED",
            props: {
              host: urlHost(item.downloadUrl), queue_id: item.id, episode: item.episodeNum,
              age_ms: item.enqueuedAt ? Date.now() - item.enqueuedAt : null,
              attempt: item.attempt || 1, online: onlineNow(),
              source: "cancel_queued", download_state: "queued",
            },
          });
        }
        /* @telemetry-end */
        sendResponse({ ok: true });
      })();
      return true;
    }

    case "clean-all":
      (async () => {
        await ensureQueue();
        queue = [];
        await saveQueue();
        broadcast();
        sendResponse({ ok: true });
      })();
      return true;

    case "open-options":
      chrome.runtime.openOptionsPage();
      sendResponse({ ok: true });
      break;

    case "check-ororo": {
      (async () => {
        try {
          sendResponse(await checkOroro(msg.imdbId));
        } catch (e) {
          sendResponse({ loggedIn: false, error: e.message });
        }
      })();
      return true;
    }

    case "request-content": {
      (async () => {
        try {
          sendResponse(await requestContent(msg.title, msg.imdbId, msg.mediaType));
        } catch (e) {
          sendResponse({ ok: false, error: e.message });
        }
      })();
      return true;
    }

    case "resolve-external-links": {
      (async () => {
        const { title, year } = msg;
        const type = msg.mediaType || "show";
        if (!title) {
          sendResponse({ imdb: null, rt: null });
          return;
        }
        const cacheKey = `${type}|${title}|${year || ""}`;
        if (extCache.has(cacheKey)) {
          sendResponse(extCache.get(cacheKey));
          return;
        }

        let imdbUrl = null;
        let rtUrl = null;
        try {
          imdbUrl = await resolveImdb(title, year, type);
        } catch (e) {
          imdbUrl = null;
        }
        try {
          rtUrl = await resolveRottenTomatoes(title, year, type);
        } catch (e) {
          rtUrl = null;
        }

        const response = { imdb: imdbUrl, rt: rtUrl };
        extCache.set(cacheKey, response);
        sendResponse(response);
      })();
      return true;
    }
  }
});

chrome.downloads.onCreated.addListener(async (dl) => {
  await ensureQueue();
  if (!dl || dl.id == null) return;
  const item = attachItemForDownload(dl);
  if (!item) return;
  traceObservation(item, dl, "onCreated");
  await saveQueue();
});

chrome.downloads.onChanged.addListener(async (delta) => {
  await ensureQueue();
  let item = queue.find((e) => e.downloadId === delta.id);
  let dl = null;
  let fetched = false;
  let searchFailed = false;

  if (!item) {
    const found = await searchDownloadById(delta.id);
    fetched = true;
    if (found !== undefined && found) {
      dl = found;
      item = attachItemForDownload(dl);
    }
    if (!item) return;
    await saveQueue();
  }

  async function ensureRecord() {
    if (fetched) return;
    fetched = true;
    const found = await searchDownloadById(delta.id);
    if (found === undefined) {
      searchFailed = true;
    } else {
      dl = found;
      if (dl) traceObservation(item, dl, "onChanged");
    }
  }

  traceDelta(item, delta);
  if (dl) traceObservation(item, dl, "onChanged");
  const state = delta.state?.current;

  if (state === "complete") {
    await ensureRecord();
    await settleCompleted(item, searchFailed ? null : dl, "onChanged");
    return;
  }

  if (state !== "interrupted") {
    if (!delta.error?.current) return;
    await ensureRecord();
    if (searchFailed) return;
    await reconcileItem(item, {
      source: "onChanged",
      dl: dl || null,
      fallbackErr: delta.error.current,
    });
    return;
  }

  await ensureRecord();
  if (searchFailed && !delta.error?.current) return;
  const reason = (dl && dl.error) || delta.error?.current || (dl ? "UNKNOWN" : "");
  if (!reason) return;
  await probeLog({
    event: "interrupted", at: new Date().toISOString(), err: reason,
    delta_err: delta.error?.current || "", dl_error: dl ? dl.error || "" : "",
    queue_id: item.id, episode: item.episodeNum,
    age_ms: item.startedAt ? Date.now() - item.startedAt : null,
    call_ms: item.callMs != null ? item.callMs : null,
    state: dl ? dl.state || "" : "", filename: dl ? dl.filename || "" : "",
    bytes: dl ? dl.bytesReceived || 0 : null, total: dl ? dl.totalBytes || 0 : null,
  });

  if (dl && dl.state === "complete") {
    await settleCompleted(item, dl, "onChanged");
    return;
  }
  if (dl && dl.state === "in_progress") return;

  const interruptOutcome = outcomeForReason(reason);
  if (interruptOutcome === "abandoned") {
    await settleAbandoned(item, reason, "onChanged", dl);
    return;
  }
  if (interruptOutcome === "cancelled") {
    await settleCancelled(item, reason, "onChanged", dl);
    return;
  }
  await handleMediaFailure(item, reason, {
    source: "onChanged",
    bytes: dl ? dl.bytesReceived : null,
    total: dl ? dl.totalBytes : null,
    dl,
    downloadState: dl ? dl.state || "" : "interrupted",
  });
});

async function ensureAlarms() {
  try {
    if (!(await chrome.alarms.get("queue-watch"))) {
      await chrome.alarms.create("queue-watch", { periodInMinutes: 2 });
    }
  } catch { }
}
ensureAlarms();

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "queue-watch") {
    (async () => {
      try {
        await ensureQueue();
        await reconcileQueue();
      } catch { }
      processNext();
    })();
    return;
  }
  /* @telemetry-start */
  if (alarm.name === "telemetry-ping") {
    telemetry("active", {});
  } else if (alarm.name === "telemetry-flush") {
    try { self.ZororoTelemetry?.flush?.("alarm"); } catch { }
  }
  /* @telemetry-end */
});

/* @telemetry-start */
chrome.runtime.onInstalled.addListener(async (details) => {
  try {
    await self.ZororoTelemetry?.diag?.("onInstalled", {
      reason: details.reason,
      previousVersion: details.previousVersion || "",
    });
  } catch { }
  try {
    // First install only; upgrades of pre-telemetry versions start the clock here.
    const { telemetryInstalledAt } = await chrome.storage.local.get({ telemetryInstalledAt: 0 });
    if (!telemetryInstalledAt) await chrome.storage.local.set({ telemetryInstalledAt: Date.now() });
  } catch { }
  if (details.reason === "install") await telemetry("install", {});
  else if (details.reason === "update") await telemetry("update", { prev_version: details.previousVersion || "" });
});

async function ensureTelemetryAlarms() {
  try {
    if (!(await chrome.alarms.get("telemetry-ping"))) {
      await chrome.alarms.create("telemetry-ping", { periodInMinutes: 1440 });
    }
  } catch { }
}
ensureTelemetryAlarms();
/* @telemetry-end */

function slugify(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function slugifyUnderscore(str) {
  return str
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

function normalizeTitle(str) {
  return str
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "")
    .trim();
}

function diceSimilarity(a, b) {
  if (a === b) return 1;
  if (!a.length || !b.length) return 0;
  const bigrams = (s) => {
    const m = new Map();
    for (let i = 0; i < s.length - 1; i++) {
      const k = s.slice(i, i + 2);
      m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
  };
  const A = bigrams(a);
  const B = bigrams(b);
  let inter = 0;
  for (const [k, v] of A) inter += Math.min(v, B.get(k) || 0);
  return (2 * inter) / (a.length - 1 + b.length - 1);
}

function matchesYear(r, yearNum) {
  if (!yearNum) return true;
  if (r.y && r.y !== yearNum) return false;
  if (!r.y && r.yr) {
    const yrStart = parseInt(r.yr.split("-")[0], 10);
    if (yrStart !== yearNum) return false;
  }
  return true;
}

function classifyImdb(r) {
  const qid = (r.qid || "").toLowerCase();
  const q = (r.q || "").toLowerCase();
  const isShowType = qid === "tvseries" || qid === "tvminiseries" || qid === "tvshort" || qid === "tvspecial" ||
    ["tvseries", "tvmini", "tvshort", "tvspecial"].some((t) => q.includes(t));
  const isMovieType = qid === "movie" || q === "feature";
  return { isShowType, isMovieType };
}

async function resolveImdb(title, year, type) {
  const slug = slugify(title);
  const resp = await fetch(`https://v2.sg.media-imdb.com/suggestion/x/${slug}.json`, {
    headers: { Accept: "application/json" },
  });
  if (!resp.ok) return null;
  const data = await resp.json();
  const results = data.d || [];
  if (!results.length) return null;

  const normTitle = normalizeTitle(title);
  const yearNum = year ? parseInt(year, 10) : null;

  // Pass 1: exact title + year + correct qid
  let best = null;
  for (const r of results) {
    const rTitle = normalizeTitle(r.l || "");
    if (rTitle !== normTitle) continue;
    if (!matchesYear(r, yearNum)) continue;
    const { isShowType, isMovieType } = classifyImdb(r);
    if (type === "show" && !isShowType) continue;
    if (type === "movie" && !isMovieType) continue;
    if (!best || (r.rank || Infinity) < (best.rank || Infinity)) best = r;
  }
  if (best?.id) return `https://www.imdb.com/title/${best.id}/`;

  // Pass 2: exact title, correct qid, ignore year
  let best2 = null;
  for (const r of results) {
    const rTitle = normalizeTitle(r.l || "");
    if (rTitle !== normTitle) continue;
    const { isShowType, isMovieType } = classifyImdb(r);
    if (type === "show" && !isShowType) continue;
    if (type === "movie" && !isMovieType) continue;
    if (!best2 || (r.rank || Infinity) < (best2.rank || Infinity)) best2 = r;
  }
  if (best2?.id) return `https://www.imdb.com/title/${best2.id}/`;

  // Pass 3: fuzzy title, correct qid + year (when known)
  let best3 = null;
  let best3Score = 0;
  const fuzzyThreshold = yearNum ? 0.6 : 0.8;
  for (const r of results) {
    const rTitle = normalizeTitle(r.l || "");
    const { isShowType, isMovieType } = classifyImdb(r);
    if (type === "show" && !isShowType) continue;
    if (type === "movie" && !isMovieType) continue;
    if (!matchesYear(r, yearNum)) continue;
    const score = diceSimilarity(normTitle, rTitle);
    if (score < fuzzyThreshold) continue;
    if (score > best3Score) {
      best3Score = score;
      best3 = r;
    }
  }
  if (best3?.id) return `https://www.imdb.com/title/${best3.id}/`;

  // Pass 4: exact title, any type, but year-safe
  let best4 = null;
  for (const r of results) {
    const rTitle = normalizeTitle(r.l || "");
    if (rTitle !== normTitle) continue;
    if (!matchesYear(r, yearNum)) continue;
    if (!best4 || (r.rank || Infinity) < (best4.rank || Infinity)) best4 = r;
  }
  if (best4?.id) return `https://www.imdb.com/title/${best4.id}/`;

  return null;
}

async function resolveRottenTomatoes(title, year, type) {
  const slugHyphen = slugify(title);
  const slugUnderscore = slugifyUnderscore(title);

  // Strategy 1: GET with redirect follow, try multiple slug formats
  const slugVariants = [
    { slug: slugUnderscore, path: type === "movie" ? "/m/" : "/tv/" },
    { slug: slugHyphen, path: type === "movie" ? "/m/" : "/tv/" },
  ];

  for (const v of slugVariants) {
    const url = `https://www.rottentomatoes.com${v.path}${v.slug}`;
    try {
      const resp = await fetch(url, { method: "GET", redirect: "follow" });
      if (resp.ok && (resp.url.includes("/m/") || resp.url.includes("/tv/"))) {
        return resp.url;
      }
    } catch (e) {
      // try next slug variant
    }
  }

  // Strategy 2: search without year
  const searchUrl = await searchRottenTomatoes(title, null);
  if (searchUrl) return searchUrl;

  // Strategy 3: search with year (last resort)
  if (year) {
    const searchUrl2 = await searchRottenTomatoes(title, year);
    if (searchUrl2) return searchUrl2;
  }

  // Strategy 4: fuzzy search (best similarity match, year-aware when known)
  const fuzzyUrl = await searchRottenTomatoes(title, year, true);
  if (fuzzyUrl) return fuzzyUrl;

  return null;
}

async function searchRottenTomatoes(title, year, fuzzy) {
  const query = encodeURIComponent(year ? `${title} ${year}` : title);
  const searchUrl = `https://www.rottentomatoes.com/search?search=${query}`;
  try {
    const resp = await fetch(searchUrl, { headers: { Accept: "text/html" } });
    if (!resp.ok) return null;
    const html = await resp.text();

    const rowRe = /<search-page-media-row[^>]*>([\s\S]*?)<\/search-page-media-row>/g;
    const normTitle = normalizeTitle(title);
    const yearNum = year ? parseInt(year, 10) : null;
    const fuzzyThreshold = yearNum ? 0.6 : 0.8;

    let match = null;
    let bestScore = 0;
    let m;
    while ((m = rowRe.exec(html)) !== null) {
      const block = m[1];
      const rowRe2 = /<a[^>]*data-qa="info-name"[^>]*>\s*([^<]+)\s*<\/a>/;
      const info = block.match(rowRe2);
      if (!info) continue;
      const foundTitle = info[1].trim();
      const foundNorm = normalizeTitle(foundTitle);

      let rowYear = null;
      const yearMatch = block.match(/(?:release-year|releaseyear|start-year|startyear)="(\d{4})"/);
      if (yearMatch) rowYear = parseInt(yearMatch[1], 10);
      if (yearNum && rowYear && rowYear !== yearNum) continue;

      const hrefMatch = block.match(/<a[^>]*href="([^"]+)"[^>]*data-qa="thumbnail-link"[^>]*>/);
      if (!hrefMatch) continue;
      const href = hrefMatch[1];

      if (fuzzy) {
        const score = diceSimilarity(normTitle, foundNorm);
        if (score >= fuzzyThreshold && score > bestScore) {
          bestScore = score;
          match = href;
        }
      } else if (foundNorm === normTitle) {
        match = href;
        break;
      }
    }
    if (!match) return null;
    if (match.startsWith("/")) match = `https://www.rottentomatoes.com${match}`;
    return match;
  } catch (e) {
    return null;
  }
}
