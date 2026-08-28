import * as localSink from "./local-sink.js";
import { scrapeCrazyGamesPortalPage } from "./portal-scraper.js";
import { scrapeCrazyGamesGameTiles } from "./portal-tiles-scraper.js";
import { mergeManifest, hydrateSessionFiles } from "./assets-manifest-lib.js";

const MANIFEST_REL_PATH = "assets-manifest.json";

const INFO_ASSETS_DIR = "__info_assets__";


/** 下载选项：chrome.downloads 回退时使用 */
const DOWNLOAD_OPTS = { conflictAction: "overwrite", saveAs: false };

const TRACKER_KEYWORDS = [
  "google-analytics", "googletagmanager", "doubleclick",
  "googlesyndication", "adservice.", "sentry.io",
  "hotjar", "intercom", "facebook.net",
  "mixpanel", "segment.io", "amplitude",
  "statsig", "branch.io", "adjust.com"
];

let activeSession = null;
let persistTimer = null;
let manifestTimer = null;
let debuggerAttached = false;
let pendingNetworkCaptures = new Map();
const networkHtmlCache = new Map();
let shellTimer = null;
let requestBuffer = [];
let htmlAutoCaptureTimer = null;
let htmlAutoCaptureInFlight = false;
let portalRotateTimer = null;



const sessionReady = restoreSession();

localSink.setFlushHandler((data) => {
  if (activeSession) applyAllIngestResults(data);
});

/* ── Chrome message listener ───────────────────────────────── */

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === "START_MONITOR") {
    sessionReady
      .then(() =>
        startMonitor(message.tabId, {
          sinkSettings: message.sinkSettings || null
        })
      )
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (message?.type === "STOP_MONITOR") {
    sessionReady
      .then(() => stopMonitor(message.tabId))
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (message?.type === "GET_MONITOR_STATUS") {
    sessionReady.then(async () => {
      const status = getMonitorStatus(message.tabId);
      if (status.status === "idle") {
        const stored = await chrome.storage.local.get("lastGameInfo");
        if (stored.lastGameInfo) Object.assign(status, stored.lastGameInfo);
      }
      sendResponse({ ok: true, ...status });
    });
    return true;
  }
  if (message?.type === "SCAN_MISSING_GAMES") {
    sessionReady
      .then(() => scanMissingGames(message.tabId, message.sinkSettings || {}))
      .then((r) => sendResponse(r))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (message?.type === "CAPTURE_HTML") {
    sessionReady
      .then(() => captureAndSaveHtml(message.tabId, { force: !!message.force }))
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (message?.type === "CHECK_SINK_HEALTH") {
    sessionReady
      .then(async () => {
        await localSink.loadSettings(message.sinkSettings || {});
        if (!localSink.isEnabled()) {
          return { mode: "chrome-downloads", message: "已关闭本地服务，将使用 Chrome 下载" };
        }
        return localSink.pingServer(message.sinkSettings || {});
      })
      .then((r) => sendResponse({ ok: true, ...r }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (message?.type === "GET_GAME_CATEGORY") {
    sessionReady
      .then(async () => {
        await localSink.loadSettings(message.sinkSettings || {});
        if (!localSink.isEnabled()) {
          throw new Error("请先启用本地服务");
        }
        const outputRoot =
          message.outputRoot || localSink.getSettings()?.outputRoot || "";
        const folder = message.folder || "";
        const data = await localSink.getGameCategory(outputRoot, folder);
        sendResponse({
          ok: true,
          category: data.category || "",
          title: data.title,
          folder: data.folder
        });
      })
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  if (message?.type === "SET_GAME_CATEGORY") {
    sessionReady
      .then(async () => {
        await localSink.loadSettings(message.sinkSettings || {});
        if (!localSink.isEnabled()) {
          throw new Error("请先启用本地服务");
        }
        const outputRoot =
          message.outputRoot || localSink.getSettings()?.outputRoot || "";
        const folder = message.folder || "";
        const game = await localSink.setGameCategory(
          outputRoot,
          folder,
          message.category
        );
        sendResponse({ ok: true, game });
      })
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true;
  }
  return false;
});

/* ── webRequest listener ───────────────────────────────────── */

chrome.webRequest.onCompleted.addListener(
  (details) => {
    if (details.tabId < 0) return;
    void sessionReady.then(() => {
      if (!activeSession || details.tabId !== activeSession.tabId) return;
      if (activeSession.status !== "listening") return;

      activeSession.stats.totalSeen += 1;
      const url = details.url;
      if (!url.startsWith("http")) return;
      if (details.type === "main_frame" || details.type === "sub_frame") return;
      if (activeSession.seenUrls.has(url)) return;
      if (isTrackerUrl(url)) {
        activeSession.stats.skipped += 1;
        return;
      }

      if (!activeSession.gameHost) {
        requestBuffer.push({ url, type: details.type });
        return;
      }

      const reqHost = safeHost(url);
      if (!isSameGameHost(reqHost, activeSession.gameHost)) return;
      void processRequest(url, details.type);
    });
  },
  { urls: ["http://*/*", "https://*/*"] }
);

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (!activeSession || activeSession.tabId !== tabId) return;
  if (activeSession.status !== "listening") return;

  const pageUrl = changeInfo.url || tab?.url || "";
  if (pageUrl.startsWith("http")) {
    schedulePortalGameCheck(tabId, pageUrl);
  }

  if (changeInfo.status === "loading") {
    debuggerAttached = false;
    pendingNetworkCaptures.clear();
    void attachDebugger(tabId);
  }
});

/* ── Tab removal ───────────────────────────────────────────── */

chrome.tabs.onRemoved.addListener((tabId) => {
  if (activeSession?.tabId === tabId) {
    stopShellDetection();
    void detachDebugger(tabId);
    activeSession = null;
    chrome.storage.local.remove("activeSession");
  }
});

/* ── CDP event listeners ───────────────────────────────────── */

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (!activeSession || source.tabId !== activeSession.tabId) return;
  if (activeSession.status !== "listening") return;

  if (method === "Network.responseReceived") {
    const { response, requestId, type } = params;
    const url = response.url || "";
    if (!url || !url.startsWith("http")) return;
    const reqHost = safeHost(url);
    const fromGameHost = activeSession.gameHost && isSameGameHost(reqHost, activeSession.gameHost);
    if (type === "Document") {
      pendingNetworkCaptures.set(requestId, { url, type: "Document" });
      return;
    }
    if (fromGameHost && ["Script", "XHR", "Fetch", "Stylesheet", "Image", "Media", "Font", "Other"].includes(type)) {
      pendingNetworkCaptures.set(requestId, { url, type });
    }
  }

  if (method === "Network.loadingFinished") {
    const capture = pendingNetworkCaptures.get(params.requestId);
    if (capture) {
      pendingNetworkCaptures.delete(params.requestId);
      void captureResponseBody(source.tabId, params.requestId, capture);
    }
  }
});

chrome.debugger.onDetach.addListener((source, reason) => {
  if (activeSession && source.tabId === activeSession.tabId) {
    debuggerAttached = false;
    pendingNetworkCaptures.clear();
    console.warn(`[cg-dl] debugger detached: ${reason}`);
  }
});

/* ── CDP functions ─────────────────────────────────────────── */

async function attachDebugger(tabId) {
  if (debuggerAttached) return true;
  return new Promise((resolve) => {
    chrome.debugger.attach({ tabId }, "1.3", () => {
      if (chrome.runtime.lastError) {
        console.warn("[cg-dl] debugger attach failed:", chrome.runtime.lastError.message);
        resolve(false);
        return;
      }
      chrome.debugger.sendCommand({ tabId }, "Network.enable", {}, () => {
        if (chrome.runtime.lastError) {
          console.warn("[cg-dl] Network.enable failed:", chrome.runtime.lastError.message);
          resolve(false);
          return;
        }
        debuggerAttached = true;
        pendingNetworkCaptures.clear();
        resolve(true);
      });
    });
  });
}

async function detachDebugger(tabId) {
  if (!debuggerAttached) return;
  debuggerAttached = false;
  pendingNetworkCaptures.clear();
  return new Promise((resolve) => {
    chrome.debugger.detach({ tabId }, () => {
      if (chrome.runtime.lastError) { /* tab may already be closed */ }
      resolve();
    });
  });
}

async function captureResponseBody(tabId, requestId, info) {
  try {
    const result = await new Promise((resolve, reject) => {
      chrome.debugger.sendCommand(
        { tabId },
        "Network.getResponseBody",
        { requestId },
        (res) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(res);
        }
      );
    });

    const type = info.type || "Document";
    const isDocument = type === "Document";
    let bodyDecoded = null;

    if (isDocument) {
      bodyDecoded = result.base64Encoded ? decodeBase64Body(result.body) : result.body;
      if (!bodyDecoded || bodyDecoded.length < 50) return;
      if (networkHtmlCache.size > 100) {
        const oldest = networkHtmlCache.keys().next().value;
        networkHtmlCache.delete(oldest);
      }
      networkHtmlCache.set(info.url, bodyDecoded);
      const baseUrl = info.url.split("?")[0];
      if (baseUrl !== info.url) networkHtmlCache.set(baseUrl, bodyDecoded);
      console.log(`[cg-dl] HTML cached: ${info.url.slice(0, 100)} (${bodyDecoded.length} bytes, total=${networkHtmlCache.size})`);
      if (activeSession?.gameUrl) {
        const entryUrl = resolveEntryGameUrl(activeSession.gameUrl);
        const gameBase = entryUrl.split("?")[0];
        const cachedBase = info.url.split("?")[0];
        const isEntryHtml =
          !isCloudSaveGameUrl(info.url) &&
          !isCloudSaveMigratorHtml(bodyDecoded) &&
          (cachedBase === gameBase ||
            info.url === entryUrl ||
            sameGameEntryUrl(info.url, entryUrl));
        if (isEntryHtml) {
          scheduleAutoCaptureHtml(tabId, "html-cached");
        }
      }
      // Document 只进 networkHtmlCache，由 generateIndexHtml 统一写出 index.html
      // 壳页（含 var options）捕获后立刻尝试解析真实游戏入口
      if (!activeSession.gameHost && /var\s+options\s*=/.test(bodyDecoded) && isCrazyGamesShellUrl(info.url)) {
        void detectCrazyGamesEntry(tabId);
      }
      return;
    }

    if (!activeSession || activeSession.tabId !== tabId) return;
    const fromGameHost = activeSession.gameHost && isSameGameHost(safeHost(info.url), activeSession.gameHost);
    if (!fromGameHost) return;

    let localPath = urlToLocalPath(info.url);
    const extFromUrl = extractExtFromUrl(info.url);
    const extFromType = extensionForCdpType(type);
    if (!extFromUrl && extFromType && !localPath.endsWith(extFromType)) {
      localPath = localPath.endsWith("/") ? localPath.slice(0, -1) + extFromType : localPath + extFromType;
    }
    if (activeSession.downloadedLocalPaths.has(localPath)) {
      activeSession.seenUrls.add(info.url);
      return;
    }
    const filename = `${activeSession.folder}/${localPath}`;
    const bodyEmpty = result.base64Encoded
      ? !result.body || result.body.length < 100
      : !result.body && !(isDocument && bodyDecoded);
    if (bodyEmpty) {
      try {
        await downloadUrl(info.url, filename, type);
        activeSession.seenUrls.add(info.url);
        if (!localSink.isEnabled()) {
          activeSession.downloadedLocalPaths.add(localPath);
          activeSession.stats.downloaded += 1;
          activeSession.files.push({
            type: "asset",
            sourceUrl: info.url,
            localPath,
            status: "ok",
            requestType: type
          });
        }
        console.log(`[cg-dl] CDP body 为空，直链下载: ${info.url.slice(0, 80)} -> ${localPath}`);
        schedulePersist();
        scheduleManifest();
        updateBadgeCount();
      } catch (e2) {
        console.warn("[cg-dl] 直链下载失败:", info.url.slice(0, 60), e2.message);
      }
      return;
    }
    const ext = extFromUrl || extFromType || "";
    const mime = mimeForCdpSave(type, ext, result.base64Encoded);
    let dataUrl;
    if (result.base64Encoded) {
      dataUrl = `data:${mime};base64,${result.body}`;
    } else {
      const text = isDocument ? bodyDecoded : result.body;
      dataUrl = `data:${mime};base64,${stringToBase64(text)}`;
    }
    if (type === "Font" && activeSession && localPath) {
      activeSession.fontDataUrls[localPath] = dataUrl;
    }
    await saveDataUrl(localPath, dataUrl, info.url, type);
    activeSession.seenUrls.add(info.url);
    if (!localSink.isEnabled()) {
      activeSession.downloadedLocalPaths.add(localPath);
      activeSession.stats.downloaded += 1;
      activeSession.files.push({
        type: "asset",
        sourceUrl: info.url,
        localPath,
        status: "ok",
        requestType: type
      });
    }
    console.log(`[cg-dl] CDP 保存: ${info.url.slice(0, 100)} -> ${localPath}`);
    schedulePersist();
    scheduleManifest();
    updateBadgeCount();
  } catch (e) {
    console.warn("[cg-dl] getResponseBody/save failed:", e.message);
    // 当 getResponseBody 失败（如二进制/大文件/缓存）时，用直链下载回退
    if (!activeSession || activeSession.tabId !== tabId) return;
    const type = info.type || "Other";
    if (type === "Document") return;
    const fromGameHost = activeSession.gameHost && isSameGameHost(safeHost(info.url), activeSession.gameHost);
    if (!fromGameHost) return;
    if (activeSession.seenUrls.has(info.url)) return;
    let localPath = urlToLocalPath(info.url);
    const extFromUrl = extractExtFromUrl(info.url);
    const extFromType = extensionForCdpType(type);
    if (!extFromUrl && extFromType && !localPath.endsWith(extFromType)) {
      localPath = localPath.endsWith("/") ? localPath.slice(0, -1) + extFromType : localPath + extFromType;
    }
    if (activeSession.downloadedLocalPaths.has(localPath)) {
      activeSession.seenUrls.add(info.url);
      return;
    }
    const filename = `${activeSession.folder}/${localPath}`;
    try {
      await downloadUrl(info.url, filename, type);
      activeSession.seenUrls.add(info.url);
      if (!localSink.isEnabled()) {
        activeSession.downloadedLocalPaths.add(localPath);
        activeSession.stats.downloaded += 1;
        activeSession.files.push({
          type: "asset",
          sourceUrl: info.url,
          localPath,
          status: "ok",
          requestType: type
        });
      }
      console.log(`[cg-dl] CDP 失败后直链下载: ${info.url.slice(0, 80)} -> ${localPath}`);
      schedulePersist();
      scheduleManifest();
      updateBadgeCount();
    } catch (e2) {
      console.warn("[cg-dl] 直链回退也失败:", info.url.slice(0, 60), e2.message);
    }
  }
}

function stringToBase64(s) {
  const bytes = new TextEncoder().encode(s);
  let binary = "";
  const chunk = 8192;
  for (let i = 0; i < bytes.length; i += chunk) {
    const slice = bytes.subarray(i, Math.min(i + chunk, bytes.length));
    binary += String.fromCharCode.apply(null, slice);
  }
  return btoa(binary);
}

function decodeBase64Body(base64) {
  const binaryStr = atob(base64);
  const bytes = new Uint8Array(binaryStr.length);
  for (let i = 0; i < binaryStr.length; i++) {
    bytes[i] = binaryStr.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

const POKI_CLOUD_SAVE_PATH = "poki-savegame-cloudsavegame.html";

function isCloudSaveGameUrl(url) {
  if (!url) return false;
  try {
    return new URL(url).pathname.includes(POKI_CLOUD_SAVE_PATH);
  } catch {
    return url.includes(POKI_CLOUD_SAVE_PATH);
  }
}

function extractCloudSaveNextUrl(url) {
  if (!url) return null;
  try {
    const next = new URL(url).searchParams.get("next");
    if (!next) return null;
    const decoded = decodeURIComponent(next);
    new URL(decoded);
    return decoded;
  } catch {
    return null;
  }
}

/** 云存档中转页 → 解析 next 得到真实游戏入口 URL */
function resolveEntryGameUrl(url) {
  if (!url) return url;
  if (isCloudSaveGameUrl(url)) {
    const next = extractCloudSaveNextUrl(url);
    if (next) return next;
  }
  return url;
}

function sameGameEntryUrl(a, b) {
  if (!a || !b) return false;
  const ra = resolveEntryGameUrl(a);
  const rb = resolveEntryGameUrl(b);
  try {
    const ua = new URL(ra);
    const ub = new URL(rb);
    return ua.origin === ub.origin && ua.pathname === ub.pathname;
  } catch {
    return ra.split("?")[0] === rb.split("?")[0];
  }
}

function isCloudSaveMigratorHtml(html) {
  if (!html) return false;
  if (/poki-savegame-cloudsavegame/i.test(html)) return true;
  if (!/eval\s*\(\s*atob\s*\(/i.test(html)) return false;
  const hasGameMarkers =
    /CreateUnityInstance|createApplication|master-loader|c3runtime|application\.js|cocos-js|system\.bundle/i.test(
      html
    );
  return !hasGameMarkers;
}

function findInNetworkCache(url) {
  if (!url) return null;
  if (networkHtmlCache.has(url)) return networkHtmlCache.get(url);
  const base = url.split("?")[0];
  if (base !== url && networkHtmlCache.has(base)) return networkHtmlCache.get(base);
  try {
    const target = new URL(url);
    for (const [cachedUrl, body] of networkHtmlCache) {
      try {
        const cached = new URL(cachedUrl);
        if (cached.host === target.host && cached.pathname === target.pathname) return body;
      } catch {}
    }
  } catch {}
  return null;
}

function findEntryHtmlInNetworkCache(entryUrl) {
  if (!entryUrl) return null;
  const direct = findInNetworkCache(entryUrl);
  if (direct && !isCloudSaveMigratorHtml(direct)) return direct;
  try {
    const target = new URL(entryUrl);
    for (const [cachedUrl, body] of networkHtmlCache) {
      if (isCloudSaveGameUrl(cachedUrl) || isCloudSaveMigratorHtml(body)) continue;
      try {
        const cached = new URL(cachedUrl);
        if (cached.host === target.host && cached.pathname === target.pathname) return body;
      } catch {}
    }
  } catch {}
  return null;
}

/* ── Shell / 入口检测（CrazyGames） ───────────────────────────
 * CrazyGames 三层结构：
 *   1) 门户 www.crazygames.com/game/<slug>
 *   2) 壳页 games.crazygames.com/<locale>/<slug>/index.html（含 var options）
 *   3) 真实入口：
 *        - html5:   options.loaderOptions.url
 *                    (https://<slug>.game-files.crazygames.com/<slug>/<ver>/index.html)
 *        - unity2022: options.loaderOptions.unityLoaderUrl + options.unityConfigOptions
 *                    (codeUrl/dataUrl/frameworkUrl/streamingAssetsUrl 在 files.crazygames.com)
 * 从壳页 HTML 解析 var options 直接得到 loader 类型与真实入口，无需 iframe 轮询。
 */

function startShellDetection(tabId) {
  stopShellDetection();
  shellTimer = setInterval(() => void detectCrazyGamesEntry(tabId), 1500);
  void detectCrazyGamesEntry(tabId);
}

function stopShellDetection() {
  if (shellTimer) {
    clearInterval(shellTimer);
    shellTimer = null;
  }
  if (htmlAutoCaptureTimer) {
    clearTimeout(htmlAutoCaptureTimer);
    htmlAutoCaptureTimer = null;
  }
}

function isCrazyGamesShellUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "games.crazygames.com" || host.endsWith(".games.crazygames.com");
  } catch {
    return false;
  }
}

/** 无需 eval（MV3 service worker CSP 禁止 unsafe-eval），用括号匹配 + 正则提取关键字段 */
function extractCrazyGamesOptions(html) {
  if (!html) return null;
  const marker = "var options";
  const idx = html.indexOf(marker);
  if (idx < 0) return null;
  const eq = html.indexOf("=", idx);
  if (eq < 0) return null;
  let i = eq + 1;
  while (i < html.length && /\s/.test(html[i])) i++;
  if (html[i] !== "{") return null;
  let depth = 0;
  let started = false;
  let inStr = null;
  const start = i;
  for (; i < html.length; i++) {
    const c = html[i];
    if (inStr) {
      if (c === "\\") { i++; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { inStr = c; continue; }
    if (c === "{") { depth++; started = true; continue; }
    if (c === "}") {
      depth--;
      if (started && depth === 0) { i++; break; }
      continue;
    }
  }
  const block = html.slice(start, i);
  // 现代 CrazyGames 的 var options 是标准 JSON 字符串（双引号键），优先 JSON.parse；
  // 个别老游戏可能是未加引号的 JS 对象字面量，此时退回正则提取。
  try {
    const json = JSON.parse(block);
    if (json && typeof json === "object") {
      const lo = json.loaderOptions || {};
      const meta = {};
      for (const k of ["gameName", "gameSlug", "gameId", "category", "title", "description", "upvotes", "downvotes"]) {
        if (json[k] != null) meta[k] = json[k];
      }
      return {
        loader: String(json.loader || "").toLowerCase(),
        loaderOptions: { url: lo.url || null, unityLoaderUrl: lo.unityLoaderUrl || null },
        unityConfigOptions: lo.unityConfigOptions || json.unityConfigOptions || json.unityConfig || {},
        meta
      };
    }
  } catch (e) {
    /* 退回正则提取 */
  }
  return parseOptionsBlock(block);
}

/** 在一段对象字面量文本中提取 key: "value" 的字符串值 */
function strVal(block, key) {
  const m = block.match(new RegExp(key + "\\s*:\\s*[\"']([^\"']*)[\"']"));
  return m ? m[1] : null;
}

/** 返回 key 对应的对象值子串（括号匹配） */
function objBlock(block, key) {
  const m = block.match(new RegExp(key + "\\s*:\\s*\\{"));
  if (!m) return null;
  let i = m.index + m[0].length - 1; // 指向 '{'
  let depth = 0;
  let inStr = null;
  const s = i;
  for (; i < block.length; i++) {
    const c = block[i];
    if (inStr) {
      if (c === "\\") { i++; continue; }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") { inStr = c; continue; }
    if (c === "{") { depth++; continue; }
    if (c === "}") {
      depth--;
      if (depth === 0) { i++; break; }
      continue;
    }
  }
  return block.slice(s, i);
}

function parseOptionsBlock(block) {
  const loader = (strVal(block, "loader") || "").toLowerCase();
  const loaderBlock = objBlock(block, "loaderOptions");
  let url = null;
  let unityLoaderUrl = null;
  if (loaderBlock) {
    url = strVal(loaderBlock, "url");
    unityLoaderUrl = strVal(loaderBlock, "unityLoaderUrl");
  }
  const unityBlock = objBlock(block, "unityConfigOptions") || objBlock(block, "unityConfig");
  const unityConfig = {};
  if (unityBlock) {
    for (const k of [
      "codeUrl", "dataUrl", "frameworkUrl", "streamingAssetsUrl",
      "loaderUrl", "companyName", "productName", "productVersion"
    ]) {
      const v = strVal(unityBlock, k);
      if (v) unityConfig[k] = v;
    }
  }
  const meta = {};
  for (const k of ["gameName", "gameSlug", "gameId", "category", "title", "description", "upvotes", "downvotes"]) {
    const v = strVal(block, k);
    if (v !== null) meta[k] = v;
  }
  return {
    loader,
    loaderOptions: { url, unityLoaderUrl },
    unityConfigOptions: unityConfig,
    meta
  };
}

/** 解析壳页 options，返回 { loaderType, entryUrl, unityConfig, shellUrl, meta } */
function resolveCrazyGamesEntry(shellHtml, shellUrl) {
  const options = extractCrazyGamesOptions(shellHtml);
  if (!options) return null;
  const loader = String(options.loader || "").toLowerCase();
  const lo = options.loaderOptions || {};

  if (loader === "html5" && lo.url) {
    return {
      loaderType: "html5",
      entryUrl: lo.url,
      unityConfig: null,
      shellUrl,
      meta: options
    };
  }
  if (loader.includes("unity") && lo.unityLoaderUrl) {
    return {
      loaderType: "unity2022",
      entryUrl: lo.unityLoaderUrl,
      unityConfig: options.unityConfigOptions || {},
      shellUrl,
      meta: options
    };
  }
  // 退路：直接用已解析出的 loaderOptions.url（部分游戏无 loader 字段）
  if (lo.url) {
    return { loaderType: "html5", entryUrl: lo.url, unityConfig: null, shellUrl, meta: options };
  }
  return null;
}

async function detectCrazyGamesEntry(tabId) {
  if (!activeSession || activeSession.tabId !== tabId) return;
  if (activeSession.status !== "listening") return;
  if (activeSession.gameHost) return; // 已检测到入口

  // 1) 优先扫描已捕获的网络 HTML 缓存，寻找壳页
  let found = null;
  for (const [cachedUrl, body] of networkHtmlCache) {
    if (!isCrazyGamesShellUrl(cachedUrl)) continue;
    if (!/var\s+options\s*=/.test(body)) continue;
    const entry = resolveCrazyGamesEntry(body, cachedUrl);
    if (entry) { found = entry; break; }
  }

  // 2) 退路：当前页 URL 本身即壳页（直接打开 games.crazygames.com/.../index.html）
  if (!found) {
    try {
      const tab = await chrome.tabs.get(tabId);
      const pageUrl = tab.url || "";
      if (isCrazyGamesShellUrl(pageUrl)) {
        const direct = findInNetworkCache(pageUrl);
        if (direct) {
          const entry = resolveCrazyGamesEntry(direct, pageUrl);
          if (entry) found = entry;
        }
      }
    } catch {
      /* ignore */
    }
  }

  // 3) 回退：CDP 未抓到壳页 Document 时（例如调试器在壳页加载完成后才挂上），
  //    直接用后台 fetch 拉门户页找 desktopUrl，再 fetch 壳页解析 var options。
  //    MV3 后台脚本带 https://*/* host 权限，可绕过 CORS 直接 GET。
  if (!found) {
    await tryDetectViaFetch(tabId);
  }

  if (found) {
    await onShellOptionsDetected(tabId, found);
  }
}

let lastFetchDetect = 0;

/** CDP 回退检测：后台 fetch 门户页 → 提取 desktopUrl → fetch 壳页 → 解析入口 */
async function tryDetectViaFetch(tabId) {
  if (!activeSession || activeSession.gameHost) return;
  const now = Date.now();
  if (now - lastFetchDetect < 3000) return; // 限流，避免每 1.5s 都发起请求
  lastFetchDetect = now;
  const pageUrl = activeSession.pageUrl;
  if (!pageUrl || !isCrazyGamesPortalUrl(pageUrl)) return;
  try {
    const portalRes = await fetch(pageUrl, { credentials: "omit" });
    const portalHtml = await portalRes.text();
    const m = portalHtml.match(/"(?:desktopUrl|gameUrl)"\s*:\s*"([^"]+)"/);
    if (!m) return;
    let shellUrl = m[1];
    try {
      shellUrl = new URL(shellUrl, pageUrl).href;
    } catch {
      /* keep as-is */
    }
    if (!isCrazyGamesShellUrl(shellUrl)) return;
    const shellRes = await fetch(shellUrl, { credentials: "omit" });
    const shellHtml = await shellRes.text();
    const entry = resolveCrazyGamesEntry(shellHtml, shellUrl);
    if (entry) {
      console.log(`[cg-dl] 通过 fetch 回退检测到入口: ${shellUrl}`);
      await onShellOptionsDetected(tabId, entry);
    }
  } catch (e) {
    console.warn("[cg-dl] fetch 回退检测失败:", e.message);
  }
}

async function onShellOptionsDetected(tabId, entry) {
  if (!activeSession || activeSession.tabId !== tabId) return;
  if (activeSession.gameHost) return;

  try {
    const url = new URL(entry.entryUrl);
    activeSession.gameHost = url.host;
    activeSession.gameUrl = entry.entryUrl;
    activeSession.gameBaseUrl = getBaseUrl(entry.entryUrl);
    activeSession.loaderType = entry.loaderType;
    activeSession.unityConfig = entry.unityConfig;
    activeSession.shellUrl = entry.shellUrl;
    activeSession.shellOptions = entry.meta;
    console.log(
      `[cg-dl] 入口检测 (${entry.loaderType}): host=${url.host}, base=${activeSession.gameBaseUrl}`
    );
  } catch (e) {
    console.warn("[cg-dl] 入口 URL 解析失败:", e.message);
    return;
  }

  await flushRequestBuffer();
  // 壳页一解析出 unityConfig 就把构建文件排进下载队列，不等游戏自己请求
  await prefetchUnityBuildFiles();
  await persistSession();
  scheduleAutoCaptureHtml(tabId, "shell");
}

async function flushRequestBuffer() {
  const buffer = requestBuffer;
  requestBuffer = [];
  console.log(`[cg-dl] flushing ${buffer.length} buffered requests`);
  for (const req of buffer) {
    await processRequest(req.url, req.type);
  }
}

/* ── Request processing ────────────────────────────────────── */

function isCrazyGamesAssetHost(h) {
  return (
    h === "files.crazygames.com" ||
    h.endsWith(".files.crazygames.com") ||
    h === "game-files.crazygames.com" ||
    h.endsWith(".game-files.crazygames.com")
  );
}

function isSameGameHost(requestHost, gameHost) {
  if (!requestHost || !gameHost) return false;
  if (requestHost === gameHost) return true;
  // 游戏资源分布在 files.crazygames.com 及其同族资产子域（如 *.game-files.crazygames.com）
  if (isCrazyGamesAssetHost(gameHost) && isCrazyGamesAssetHost(requestHost)) return true;
  // 壳页主机 games.crazygames.com（与门户 www.crazygames.com 明确区分，避免抓入整站 UI / 媒体）
  if (requestHost === "games.crazygames.com") return true;
  return false;
}

async function processRequest(url, requestType, options = {}) {
  if (!activeSession?.gameHost) return;
  const host = safeHost(url);
  if (!isSameGameHost(host, activeSession.gameHost)) return;
  // force：显式补齐关键文件时允许重试已 seen 但下载失败的 URL
  if (activeSession.seenUrls.has(url) && !options.force) return;
  activeSession.seenUrls.add(url);

  const localPath = urlToLocalPath(url);
  if (activeSession.downloadedLocalPaths.has(localPath)) {
    return;
  }
  if (activeSession.pending.has(url)) return;
  activeSession.pending.add(url);

  console.log("[cg-dl] 下载:", url.slice(0, 120));
  try {
    await downloadUrl(url, `${activeSession.folder}/${localPath}`, requestType);
    if (!localSink.isEnabled()) {
      activeSession.downloadedLocalPaths.add(localPath);
      activeSession.stats.downloaded += 1;
      activeSession.files.push({
        type: "asset",
        sourceUrl: url,
        localPath,
        status: "ok",
        requestType
      });
    }
    await updateBadgeCount();
  } catch (error) {
    if (!localSink.isEnabled()) {
      activeSession.stats.failed += 1;
      activeSession.files.push({
        type: "asset",
        sourceUrl: url,
        localPath,
        status: "failed",
        requestType,
        error: String(error?.message || error)
      });
    }
  } finally {
    activeSession.pending.delete(url);
    schedulePersist();
    scheduleManifest();
  }
}

/* ── Unity 构建文件显式补齐 ──────────────────────────────────── */

// streamingAssetsUrl 是目录不是文件，不参与下载。
// loaderUrl 必须下载：generateIndexHtml 一定会把它写进 __CG_UNITY_CONFIG__
// （缺省时回填 gameUrl），cg-unity-loader.js 启动时必然去 loadScript 它。
const UNITY_REQUIRED_KEYS = ["codeUrl", "dataUrl", "frameworkUrl", "loaderUrl"];

/**
 * 壳页 sometimes 误报 loader 类型（如本游戏壳页报 html5，实为 unity）。
 * 兜底判据：gameUrl 指向 index.html，且已捕获的文件里包含 Build/*.wasm 或 Build/*.framework.js。
 * 用于让这类游戏也能走 unity 生成分支、用已下载的 Build 文件产出可离线运行的 index.html。
 */
function isUnityByDownloadedBuild() {
  if (!activeSession) return false;
  const gameUrl = activeSession.gameUrl || "";
  if (!/\/index\.html($|\?)/i.test(gameUrl)) return false;
  return activeSession.files.some((f) => {
    const p = (f.localPath || "").toLowerCase();
    const ok = f.status === "ok" || activeSession.downloadedLocalPaths.has(p);
    return (
      ok &&
      /(^|\/)build\/[^/]*\.(wasm|framework\.js)(\.br|\.gz|\.unityweb)?$/i.test(p)
    );
  });
}

/** 综合壳页声明与磁盘已下载文件，判断当前是否为 unity 游戏 */
function isUnityGame() {
  const byShell =
    activeSession?.loaderType &&
    String(activeSession.loaderType).includes("unity");
  return !!byShell || isUnityByDownloadedBuild();
}

/**
 * 当壳页未提供 unityConfig（或误报 html5）时，用已下载的 Build/* 文件
 * 直接构造离线可用的 unityConfig。本地相对路径保持下载器实际写入的嵌套结构
 * （Build/Build.xxx.unityweb），由 cg-unity-loader.js 透传处理。
 */
function buildUnityConfigFromDisk() {
  const buildFiles = activeSession.files.filter((f) => {
    const p = (f.localPath || "").toLowerCase();
    return (
      (f.status === "ok" || activeSession.downloadedLocalPaths.has(p)) &&
      /(^|\/)build\//i.test(p)
    );
  });
  const pick = (re) => {
    const hit = buildFiles.find((f) => re.test(f.localPath || ""));
    return hit ? hit.localPath : null;
  };
  const frameworkUrl = pick(/\.framework\.js/i);
  const dataUrl = pick(/\.data(\.br|\.gz|\.unityweb)?$/i);
  const codeUrl =
    pick(/\.wasm(\.br|\.gz|\.unityweb)?$/i) || frameworkUrl;
  const cfg = {};
  if (codeUrl) cfg.codeUrl = codeUrl;
  if (dataUrl) cfg.dataUrl = dataUrl;
  if (frameworkUrl) cfg.frameworkUrl = frameworkUrl;
  // 优先用磁盘上真实抓取到的 loader/code js；否则不填 loaderUrl，
  // 由 cg-unity-loader.js 直接走 framework（已解压的 framework.js 自带 createUnityInstance）。
  // 注意：不要回退成远程 gameUrl（ CrazyGames 的 game-files 域名离线不可达，会拖慢且失败）。
  const loaderUrl = pick(/\.loader\.js/i) || pick(/\.code\.js/i);
  if (loaderUrl) cfg.loaderUrl = loaderUrl;
  return cfg;
}

/** 把 unityConfig 里的构建文件 URL 解析成绝对地址 */
function listUnityBuildUrls() {
  if (!activeSession?.unityConfig) return [];
  const base = activeSession.gameBaseUrl || activeSession.gameUrl || "";
  const out = [];
  for (const key of UNITY_REQUIRED_KEYS) {
    // 与 generateIndexHtml 保持一致：壳页没给 loaderUrl 时用入口脚本兜底
    const raw =
      activeSession.unityConfig[key] ||
      (key === "loaderUrl" ? activeSession.gameUrl : "");
    if (!raw) continue;
    try {
      out.push({ key, url: new URL(raw, base).href });
    } catch {
      /* ignore malformed */
    }
  }
  return out;
}

/** 返回尚未落盘的构建文件（用于生成 index.html 前的完整性校验） */
function missingUnityBuildFiles() {
  if (!activeSession) return [];
  return listUnityBuildUrls().filter(({ url }) => {
    const localPath = urlToLocalPath(url);
    if (activeSession.downloadedLocalPaths.has(localPath)) return false;
    return !activeSession.files.some(
      (f) => f.localPath === localPath && f.status === "ok"
    );
  });
}

/**
 * 显式下载 unityConfig 声明的全部构建文件。
 * 之前只靠运行时 webRequest 顺带抓取，游戏晚加载或会话先结束时会漏掉
 * data/framework，导致离线打开黑屏。这里改为壳页解析出配置即主动入队。
 */
async function prefetchUnityBuildFiles({ force = false } = {}) {
  if (!activeSession?.gameHost) return;
  const targets = force ? missingUnityBuildFiles() : listUnityBuildUrls();
  if (targets.length === 0) return;
  console.log(
    `[cg-dl] 显式补齐 unity 构建文件 (${targets.length}): ` +
      targets.map((t) => t.key).join(", ")
  );
  for (const { url } of targets) {
    await processRequest(url, "unity-build", { force });
  }
}

/* ── html5 入口静态引用显式补齐 ──────────────────────────────── */

// 缺了游戏起不来的类型；图片/字体缺失只影响观感，不参与门控
const HTML5_CRITICAL_RE = /\.(js|mjs|css|json|wasm|data|html?)$/i;
const HTML5_SKIP_REF_RE = /^(data:|blob:|javascript:|mailto:|about:|#)/i;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;

/**
 * 从入口 HTML 抽取同源静态引用的绝对地址。
 * html5 类游戏的壳页只给一个入口 URL，没有 unityConfigOptions 那样的清单，
 * 这里退而求其次：至少保证 HTML 里明写的 script/link 一定落盘。
 * 运行时由 JS 拼出来的 URL 仍然抓不到，只能靠实际游玩触发。
 */
function listHtml5StaticUrls(rawHtml, entryUrl) {
  if (!rawHtml || !entryUrl || !activeSession?.gameHost) return [];
  const html = rawHtml.replace(HTML_COMMENT_RE, "");
  const out = [];
  const seen = new Set();
  const re = /(?:src|href)\s*=\s*["']([^"']+)["']/gi;
  let m;
  while ((m = re.exec(html))) {
    const raw = m[1].trim();
    if (!raw || HTML5_SKIP_REF_RE.test(raw)) continue;
    let abs;
    try {
      abs = new URL(raw, entryUrl).href;
    } catch {
      continue;
    }
    // 只要同源资源；sdk.crazygames.com 等由 stub 接管，不该下载
    if (!isSameGameHost(safeHost(abs), activeSession.gameHost)) continue;
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

/** 关键静态引用中尚未落盘的部分 */
function missingHtml5StaticFiles(rawHtml, entryUrl) {
  if (!activeSession) return [];
  return listHtml5StaticUrls(rawHtml, entryUrl).filter((url) => {
    let pathname;
    try {
      pathname = new URL(url).pathname;
    } catch {
      return false;
    }
    if (!HTML5_CRITICAL_RE.test(pathname)) return false;
    const localPath = urlToLocalPath(url);
    if (activeSession.downloadedLocalPaths.has(localPath)) return false;
    return !activeSession.files.some(
      (f) => f.localPath === localPath && f.status === "ok"
    );
  });
}

/** 预取入口 HTML 里的全部同源静态引用（含图片，门控只看关键类型） */
async function prefetchHtml5StaticFiles(rawHtml, entryUrl, { force = false } = {}) {
  if (!activeSession?.gameHost) return;
  const targets = force
    ? missingHtml5StaticFiles(rawHtml, entryUrl)
    : listHtml5StaticUrls(rawHtml, entryUrl);
  if (targets.length === 0) return;
  console.log(`[cg-dl] 显式补齐 html5 静态引用 (${targets.length})`);
  for (const url of targets) {
    await processRequest(url, "html5-static", { force });
  }
}

/* ── Portal /g/slug 切换 ─────────────────────────────────────── */

function isCrazyGamesPortalUrl(pageUrl) {
  try {
    const u = new URL(pageUrl);
    const host = u.hostname.replace(/^www\./, "");
    return host === "crazygames.com" || host.endsWith(".crazygames.com");
  } catch {
    return false;
  }
}

/** 从 CrazyGames 门户 URL 解析游戏 slug，如 https://www.crazygames.com/game/moto-x3m */
function parsePortalGameSlug(pageUrl) {
  try {
    const m = new URL(pageUrl).pathname.match(/\/game\/([^/?#]+)/i);
    return m ? decodeURIComponent(m[1]) : "";
  } catch {
    return "";
  }
}

function schedulePortalGameCheck(tabId, pageUrl) {
  if (portalRotateTimer) clearTimeout(portalRotateTimer);
  portalRotateTimer = setTimeout(() => {
    portalRotateTimer = null;
    void maybeRotateGameOnPortalUrl(tabId, pageUrl);
  }, 450);
}

async function maybeRotateGameOnPortalUrl(tabId, pageUrl) {
  if (!activeSession || activeSession.tabId !== tabId) return false;
  if (activeSession.status !== "listening") return false;
  if (!isCrazyGamesPortalUrl(pageUrl)) return false;

  const slug = parsePortalGameSlug(pageUrl);
  if (!slug) return false;

  const nextName = sanitizeName(slug);
  const currentSlug =
    activeSession.portalSlug ||
    parsePortalGameSlug(activeSession.pageUrl) ||
    activeSession.gameName;
  if (sanitizeName(currentSlug) === nextName) {
    activeSession.pageUrl = pageUrl;
    activeSession.portalSlug = slug;
    return false;
  }

  await rotateToNewGame(tabId, pageUrl, slug);
  return true;
}

/** 写入并结束当前游戏的 manifest / 本地会话（不解除标签页监听） */
async function finalizeGameManifest() {
  if (!activeSession) return;
  try {
    if (localSink.isEnabled()) {
      await flushLocalSinkAndApply();
    }
    await writeManifest();
    if (localSink.isEnabled() && activeSession.localSessionId) {
      const manifest = buildManifestPayloadFromSession();
      await localSink.finishSession(manifest);
    }
  } finally {
    localSink.clearSession();
    if (activeSession) activeSession.localSessionId = null;
  }
}

async function beginNewGameCapture(tabId, pageUrl, slug) {
  const gameName = sanitizeName(slug);
  const folder = gameName;

  await localSink.loadSettings();
  const useLocalSink = localSink.isEnabled();

  activeSession = {
    tabId,
    gameName,
    folder,
    portalSlug: slug,
    pageUrl,
    startedAt: new Date().toISOString(),
    status: "listening",
    gameHost: null,
    gameUrl: null,
    gameBaseUrl: null,
    seenUrls: new Set(),
    pending: new Set(),
    downloadedLocalPaths: new Set(),
    stats: { totalSeen: 0, downloaded: 0, failed: 0, skipped: 0 },
    files: [],
    htmlCaptured: false,
    fontDataUrls: {},
    portalInfo: null,
    sinkMode: useLocalSink ? "local-server" : "chrome-downloads",
    localSessionId: null
  };

  if (useLocalSink) {
    const started = await localSink.startSession({
      gameName,
      relPrefix: folder,
      pageUrl,
      gameUrl: ""
    });
    activeSession.localSessionId = started.sessionId;
    console.log("[cg-dl] 新游戏本地会话:", started.sessionId, started.gameDir);
  }

  if (await isIndexHtmlOnDisk()) {
    activeSession.htmlCaptured = true;
    console.log("[cg-dl] 新游戏目录已有 index.html，跳过自动生成");
  }

  await hydrateSessionFromManifestOnDisk();
  void writeManifest();

  requestBuffer = [];
  networkHtmlCache.clear();
  pendingNetworkCaptures.clear();
  htmlAutoCaptureInFlight = false;

  startShellDetection(tabId);
  schedulePortalScrape(tabId);

  await persistSession();
  await chrome.storage.local.set({ lastGameInfo: { gameName, folder } });
  try {
    await chrome.action.setBadgeText({ tabId, text: "ON" });
  } catch {
    /* ignore */
  }
}

async function rotateToNewGame(tabId, pageUrl, slug) {
  const prevName = activeSession?.gameName || "?";
  const nextName = sanitizeName(slug);
  console.log(`[cg-dl] 切换游戏: ${prevName} → ${nextName}`);

  if (activeSession) {
    activeSession.status = "stopped";
    activeSession.stoppedAt = new Date().toISOString();
    try {
      await finalizeGameManifest();
    } catch (e) {
      console.warn("[cg-dl] 收尾上一游戏 manifest:", e.message);
    }
  }

  stopShellDetection();
  await beginNewGameCapture(tabId, pageUrl, slug);
  debuggerAttached = false;
  await attachDebugger(tabId);
}

/* ── Monitor lifecycle ─────────────────────────────────────── */

async function startMonitor(tabId, options = {}) {
  const { sinkSettings = null } = options;

  const pageInfo = await getPageInfoFromTab(tabId);
  if (!pageInfo?.pageUrl) throw new Error("无法读取页面信息。");

  let host;
  try {
    host = new URL(pageInfo.pageUrl).host;
  } catch {
    throw new Error("页面 URL 无法解析。");
  }
  if (host !== "crazygames.com" && !host.endsWith(".crazygames.com")) {
    throw new Error("请在 CrazyGames 游戏页面开启监听。");
  }

  const portalSlug = parsePortalGameSlug(pageInfo.pageUrl) || pageInfo.gameName || "";
  const gameName = sanitizeName(portalSlug || pageInfo.gameName || "crazygames-game");
  const folder = gameName;

  localSink.clearSession();
  const sinkReady = await localSink.ensureReady(sinkSettings || {});
  const useLocalSink = localSink.isEnabled();

  activeSession = {
    tabId,
    gameName,
    folder,
    portalSlug: portalSlug || gameName,
    pageUrl: pageInfo.pageUrl,
    startedAt: new Date().toISOString(),
    status: "listening",
    gameHost: null,
    gameUrl: null,
    gameBaseUrl: null,
    seenUrls: new Set(),
    pending: new Set(),
    /** 当前监听会话中已下载的本地路径，用于去重，避免同一文件重复下载 */
    downloadedLocalPaths: new Set(),
    stats: { totalSeen: 0, downloaded: 0, failed: 0, skipped: 0 },
    files: [],
    htmlCaptured: false,
    /** 字体 data URL，用于生成 index 时内联，避免 file:// 下无法加载 */
    fontDataUrls: {},
    portalInfo: null,
    sinkMode: useLocalSink ? "local-server" : "chrome-downloads",
    localSessionId: null
  };

  if (useLocalSink) {
    const started = await localSink.startSession({
      gameName,
      relPrefix: folder,
      pageUrl: pageInfo.pageUrl,
      gameUrl: ""
    });
    activeSession.localSessionId = started.sessionId;
    console.log("[cg-dl] 本地服务会话:", started.sessionId, started.gameDir);
  }

  if (await isIndexHtmlOnDisk()) {
    activeSession.htmlCaptured = true;
    console.log("[cg-dl] 检测到已有 index.html，跳过自动生成");
  }

  await hydrateSessionFromManifestOnDisk();
  void writeManifest();

  requestBuffer = [];
  networkHtmlCache.clear();

  const dbgOk = await attachDebugger(tabId);

  startShellDetection(tabId);

  schedulePortalScrape(tabId);

  await persistSession();
  await chrome.storage.local.set({ lastGameInfo: { gameName, folder } });
  await chrome.action.setBadgeBackgroundColor({ tabId, color: "#2563eb" });
  await chrome.action.setBadgeText({ tabId, text: "ON" });

  return {
    gameName,
    folder,
    status: "listening",
    debugger: dbgOk,
    sinkMode: activeSession.sinkMode
  };
}

async function isIndexHtmlOnDisk() {
  if (!activeSession) return false;
  const rel = "index.html";
  if (
    activeSession.files?.some(
      (f) => f.localPath === rel && f.status === "ok"
    )
  ) {
    return true;
  }
  if (localSink.isEnabled()) {
    try {
      await ensureLocalSinkSession();
      return await localSink.fileExists(rel);
    } catch {
      return false;
    }
  }
  return false;
}

function scheduleAutoCaptureHtml(tabId, reason = "") {
  if (!activeSession || activeSession.tabId !== tabId) return;
  if (activeSession.htmlCaptured) return;
  if (htmlAutoCaptureTimer) clearTimeout(htmlAutoCaptureTimer);
  htmlAutoCaptureTimer = setTimeout(() => {
    htmlAutoCaptureTimer = null;
    void tryAutoCaptureHtml(tabId, reason);
  }, 800);
}

async function tryAutoCaptureHtml(tabId, reason = "") {
  if (!activeSession || activeSession.tabId !== tabId) return;
  if (htmlAutoCaptureInFlight || activeSession.htmlCaptured) return;

  if (await isIndexHtmlOnDisk()) {
    activeSession.htmlCaptured = true;
    console.log("[cg-dl] index.html 已存在，跳过自动生成");
    schedulePersist();
    return;
  }

  if (!activeSession.gameUrl) return;
  const isUnity = isUnityGame();
  if (!isUnity && !findEntryHtmlInNetworkCache(activeSession.gameUrl)) return;
  if (isUnity) {
    // unity：unityConfig 声明的构建文件（code/data/framework/loader）必须全部落盘，
    // 否则生成出来的 index.html 离线打开必然黑屏。stop 时兜底生成并告警。
    const missing = missingUnityBuildFiles();
    if (missing.length > 0) {
      if (reason !== "stop") {
        console.log(
          `[cg-dl] unity 构建文件缺 ${missing.map((m) => m.key).join("/")}，` +
            "等待下载完成后再生成 index.html"
        );
        return;
      }
      console.warn(
        `[cg-dl] 停止监听时仍缺构建文件: ${missing.map((m) => m.key).join("/")}，` +
          "生成的 index.html 无法离线运行"
      );
    }
    if (listUnityBuildUrls().length === 0) {
      // 壳页没给 unityConfig（老式 unity），退回原判据：至少一个核心文件被捕获
      const hasCore = activeSession.files.some(
        (f) =>
          f.status === "ok" &&
          /(UnityLoader|codeUrl|\.framework\.js|\.wasm|unityloader)/i.test(
            f.sourceUrl || f.localPath || ""
          )
      );
      if (!hasCore) {
        console.log("[cg-dl] unity 构建文件尚未捕获，等待后自动生成 index.html");
        return;
      }
    }
  } else {
    // html5：入口 HTML 里明写的 script/link 必须先落盘，否则离线打开缺主脚本。
    // 与 unity 分支同构：预取 → 门控 → stop 时兜底生成并告警。
    const entryUrl = resolveEntryGameUrl(activeSession.gameUrl);
    const rawHtml = findEntryHtmlInNetworkCache(entryUrl);
    if (rawHtml) {
      await prefetchHtml5StaticFiles(rawHtml, entryUrl);
      const missing = missingHtml5StaticFiles(rawHtml, entryUrl);
      if (missing.length > 0) {
        const names = missing.map((u) => urlToLocalPath(u)).join(", ");
        if (reason !== "stop") {
          console.log(`[cg-dl] html5 关键引用未落盘，等待下载: ${names}`);
          return;
        }
        console.warn(`[cg-dl] 停止监听时仍缺关键引用: ${names}`);
      }
    }
  }

  htmlAutoCaptureInFlight = true;
  try {
    const r = await captureAndSaveHtml(tabId, { auto: true });
    if (!r?.skipped) {
      console.log(`[cg-dl] 已自动生成 HTML${reason ? ` (${reason})` : ""}`);
    }
  } catch (e) {
    console.log(`[cg-dl] 自动生成 HTML 等待中: ${e.message}`);
  } finally {
    htmlAutoCaptureInFlight = false;
  }
}

async function captureAndSaveHtml(tabId, options = {}) {
  const { force = false, auto = false } = options;
  if (!activeSession || activeSession.tabId !== tabId) {
    throw new Error("当前没有监听会话。");
  }

  if (localSink.isEnabled()) {
    await ensureLocalSinkSession();
  }

  if (!force) {
    if (activeSession.htmlCaptured || (await isIndexHtmlOnDisk())) {
      activeSession.htmlCaptured = true;
      await persistSession();
      return {
        message: "index.html 已存在，跳过生成",
        skipped: true
      };
    }
  }

  const gameUrl = resolveEntryGameUrl(activeSession.gameUrl);
  if (!gameUrl) {
    throw new Error("尚未检测到游戏入口，请等待壳页加载完成。");
  }

  const isUnity = isUnityGame();

  let rawHtml = null;
  if (!isUnity) {
    rawHtml = findEntryHtmlInNetworkCache(gameUrl);
    if (!rawHtml) {
      const waitingCloudSave = isCloudSaveGameUrl(activeSession.gameframeUrl || activeSession.gameUrl);
      throw new Error(
        waitingCloudSave
          ? "游戏仍在云存档中转页，请等待跳转到真实入口后再生成 index.html"
          : `未检测到 ${gameUrl.slice(0, 80)} 的网络缓存 (共 ${networkHtmlCache.size} 条)`
      );
    }
  }

  await generateIndexHtml(rawHtml, gameUrl);
  await generateSdkStubFile();
  await generateCrazyGamesLoaderShimFiles();

  activeSession.htmlCaptured = true;
  await persistSession();

  return {
    message: auto
      ? "已自动生成 index.html、crazygames-sdk-stub.js、master-loader.js、unity-2020.js"
      : "已生成 index.html、crazygames-sdk-stub.js、master-loader.js、unity-2020.js"
  };
}

async function stopMonitor(tabId) {
  if (!activeSession || activeSession.tabId !== tabId) {
    return { status: "idle" };
  }

  stopShellDetection();
  const errors = [];

  // 收尾前强制补齐关键文件，避免因运行时未请求 / 单次失败导致离线黑屏
  const stopIsUnity = isUnityGame();
  try {
    if (stopIsUnity) {
      await prefetchUnityBuildFiles({ force: true });
      const stillMissing = missingUnityBuildFiles();
      if (stillMissing.length > 0) {
        errors.push(
          `unity 构建文件缺失（离线不可运行）: ${stillMissing
            .map((m) => m.key)
            .join(", ")}`
        );
      }
    } else if (activeSession.gameUrl) {
      const entryUrl = resolveEntryGameUrl(activeSession.gameUrl);
      const rawHtml = findEntryHtmlInNetworkCache(entryUrl);
      if (rawHtml) {
        await prefetchHtml5StaticFiles(rawHtml, entryUrl, { force: true });
        const stillMissing = missingHtml5StaticFiles(rawHtml, entryUrl);
        if (stillMissing.length > 0) {
          errors.push(
            `关键引用缺失（离线不可运行）: ${stillMissing
              .map((u) => urlToLocalPath(u))
              .join(", ")}`
          );
        }
      }
    }
  } catch (e) {
    errors.push(`关键文件补齐: ${e.message}`);
  }

  if (activeSession.gameUrl && !activeSession.htmlCaptured) {
    try {
      await tryAutoCaptureHtml(tabId, "stop");
    } catch (e) {
      errors.push(e.message);
    }
  }

  try {
    await detachDebugger(tabId);
  } catch { /* ignore */ }

  activeSession.status = "stopped";
  activeSession.stoppedAt = new Date().toISOString();

  if (!activeSession.portalInfo) {
    try {
      await scrapeAndSavePortalInfo(tabId);
    } catch (e) {
      errors.push(`portalInfo: ${e.message}`);
    }
  }

  try {
    await finalizeGameManifest();
  } catch (e) {
    errors.push(`writeManifest: ${e.message}`);
  }

  const result = buildStatusPayload();
  if (errors.length > 0) result.warnings = errors;

  try {
    await chrome.action.setBadgeText({ tabId, text: "" });
  } catch { /* badge might fail if tab closed */ }

  activeSession = null;
  await chrome.storage.local.remove("activeSession");
  return result;
}

function getMonitorStatus(tabId) {
  if (!activeSession || activeSession.tabId !== tabId) return { status: "idle" };
  return buildStatusPayload();
}

/* ── HTML & script generation ──────────────────────────────── */

/** 将 @font-face 中的字体 url 替换为内联 data URL，避免 file:// 下无法加载 */
function inlineFontDataUrls(html) {
  const fontDataUrls = activeSession?.fontDataUrls;
  if (!fontDataUrls || Object.keys(fontDataUrls).length === 0) return html;
  return html.replace(/url\s*\(\s*["']?([^"')]+)["']?\s*\)/gi, (match, path) => {
    const normalized = path.replace(/^\.\//, "").split("?")[0].trim();
    const dataUrl = fontDataUrls[normalized];
    if (dataUrl) return 'url("' + dataUrl.replace(/"/g, "%22") + '")';
    return match;
  });
}

async function generateIndexHtml(rawHtml, gameUrl) {
  const isUnity = isUnityGame();
  if (isUnity) {
    const html = buildUnityIndexHtml();
    await downloadText(
      `${activeSession.folder}/index.html`,
      html,
      "text/html;charset=utf-8"
    );
    upsertFile({
      type: "entry-html",
      sourceUrl: gameUrl,
      localPath: "index.html",
      status: "ok"
    });
    console.log("[cg-dl] unity index.html generated");
    return;
  }

  if (isCloudSaveMigratorHtml(rawHtml)) {
    throw new Error("拒绝将云存档中转页写入 index.html，请等待真实游戏入口加载");
  }
  const gameBaseUrl = getBaseUrl(gameUrl);
  const urlMap = buildUrlToLocalMap();

  let html = rawHtml;
  html = rewriteAllUrls(html, urlMap);
  html = rewriteRemainingAbsoluteUrls(html, gameBaseUrl);
  html = neutralizeCrazyGamesSdk(html);
  html = removeDynamicLoaderContent(html, detectGameEngine());
  html = inlineFontDataUrls(html);
  html = html.replace(
    /<meta\s+name="apple-mobile-web-app-capable"\s+content="[^"]*"\s*\/?>/gi,
    '<meta name="mobile-web-app-capable" content="yes">'
  );

  const scriptTags = '<script src="crazygames-sdk-stub.js"></script>';
  const headMatch = html.match(/<head[^>]*>/i);
  if (headMatch) {
    html = html.replace(headMatch[0], headMatch[0] + "\n" + scriptTags);
  } else {
    html = scriptTags + "\n" + html;
  }

  await downloadText(
    `${activeSession.folder}/index.html`,
    html,
    "text/html;charset=utf-8"
  );
  upsertFile({
    type: "entry-html",
    sourceUrl: gameUrl,
    localPath: "index.html",
    status: "ok"
  });
  console.log("[cg-dl] index.html generated");
}

/** 去掉 unityConfig 中各构建 URL 的 .unityweb 下载标记后缀（本地为未压缩内容） */
function stripUnitywebSuffix(cfg) {
  const out = {};
  for (const k of Object.keys(cfg)) {
    const v = cfg[k];
    if (typeof v === "string" && /\.unityweb($|\?)/i.test(v)) {
      out[k] = v.replace(/\.unityweb($|\?)/i, "$1");
    } else {
      out[k] = v;
    }
  }
  return out;
}

/** 本地相对路径去掉 .unityweb 压缩标记（与 stripUnitywebSuffix 对应，用于 loader 透传场景） */
function stripUnitywebFromPath(p) {
  return p.replace(/\.unityweb($|\?)/i, "$1");
}

/** 生成 unity2022 游戏的本地 index.html：注入 SDK stub 与本地下载器，调用 createUnityInstance */
function buildUnityIndexHtml() {
  // 壳页未提供 unityConfig（误报 html5 等）时，用已下载的 Build 文件直接构造离线配置
  let cfg = activeSession.unityConfig && Object.keys(activeSession.unityConfig).length
    ? { ...activeSession.unityConfig }
    : buildUnityConfigFromDisk();
  // 本地文件是未压缩的（.unityweb 只是下载标记），写入配置时去掉该后缀，
  // 与 cg-unity-loader.js 打开本地文件的路径保持一致
  cfg = stripUnitywebSuffix(cfg);
  // 真实 Unity loader（unityLoaderUrl）负责定义 createUnityInstance 并加载 framework/wasm/data，
  // 必须把它的本地路径注入 loaderUrl，否则离线页会误把 framework.js 当独立脚本加载而失败。
  if (!cfg.loaderUrl && activeSession.gameUrl) {
    cfg.loaderUrl = activeSession.gameUrl;
  }
  const loaderName = "unity-2020.js";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, user-scalable=no">
<title>${sanitizeName(activeSession.gameName)}</title>
<script src="crazygames-sdk-stub.js"></script>
<script>
  window.__CG_UNITY_CONFIG__ = ${JSON.stringify(cfg)};
</script>
<style>
  html,body{margin:0;height:100%;background:#000;overflow:hidden}
  #gameContainer{width:100%;height:100%}
  #gameContainer canvas{width:100%;height:100%}
</style>
</head>
<body>
<div id="gameContainer"></div>
<script src="${loaderName}"></script>
</body>
</html>`;
}

async function generateSdkStubFile() {
  const content = buildSdkStubContent();
  await downloadText(
    `${activeSession.folder}/crazygames-sdk-stub.js`,
    content,
    "text/javascript;charset=utf-8"
  );
  upsertFile({
    type: "compat-script",
    sourceUrl: "",
    localPath: "crazygames-sdk-stub.js",
    status: "ok"
  });
}

async function readBundledTextFile(relativePath) {
  const url = chrome.runtime.getURL(relativePath);
  const r = await fetch(url);
  if (!r.ok) throw new Error(`[cg-dl] fetch ${relativePath}: ${r.status}`);
  return r.text();
}

/** 官方 master-loader 会先加载 crazygames-sdk，覆盖桩；写入本地 shim（与 happy-glass 离线方案一致） */
async function generateCrazyGamesLoaderShimFiles() {
  const masterShim = await readBundledTextFile("cg-master-loader-shim.js");
  await downloadText(
    `${activeSession.folder}/master-loader.js`,
    masterShim,
    "text/javascript;charset=utf-8"
  );
  upsertFile({
    type: "compat-script",
    sourceUrl: "",
    localPath: "master-loader.js",
    status: "ok"
  });
  const unityLoader = await readBundledTextFile("cg-unity-loader.js");
  await downloadText(
    `${activeSession.folder}/unity-2020.js`,
    unityLoader,
    "text/javascript;charset=utf-8"
  );
  upsertFile({
    type: "compat-script",
    sourceUrl: "",
    localPath: "unity-2020.js",
    status: "ok"
  });
}

async function generateInterceptorFile() {
  const content = buildInterceptorContent();
  await downloadText(
    `${activeSession.folder}/interceptor.js`,
    content,
    "text/javascript;charset=utf-8"
  );
  upsertFile({
    type: "compat-script",
    sourceUrl: "",
    localPath: "interceptor.js",
    status: "ok"
  });
}

function buildSdkStubContent() {
  return `(function() {
  var _oeSetter = null;
  Object.defineProperty(window, "onerror", {
    configurable: true,
    set: function(fn) { _oeSetter = fn; },
    get: function() {
      return function(msg, url, line, col, err) {
        console.error("[cg-dl] onerror:", msg, url, line);
        return true;
      };
    }
  });

  var _pn = function() {};
  var _pp = function() { return Promise.resolve(); };

  var _loadingGone = false;
  var _loadingIds = [
    "loading-screen-container", "loader", "loading", "progress-container",
    "splash", "defold-progress", "unity-loading-bar", "application-splash-wrapper"
  ];

  function _hideLoading() {
    if (_loadingGone) return;
    var found = false;
    for (var i = 0; i < _loadingIds.length; i++) {
      var el = document.querySelector("#" + CSS.escape(_loadingIds[i]) + ":not([data-cg-placeholder])");
      if (el && el.parentElement) {
        el.parentElement.removeChild(el);
        found = true;
      }
    }
    try {
      if (typeof ProgressView !== "undefined"
          && ProgressView.progress
          && ProgressView.progress.parentElement
          && !ProgressView.progress.dataset.cgPlaceholder) {
        ProgressView.progress.parentElement.removeChild(ProgressView.progress);
        found = true;
      }
    } catch (e) {}
    if (found) {
      _loadingGone = true;
      console.log("[cg-dl] loading overlay removed");
    }
  }

  var _hlTimer = setInterval(function() {
    _hideLoading();
    if (_loadingGone) clearInterval(_hlTimer);
  }, 2000);
  setTimeout(function() { clearInterval(_hlTimer); }, 30000);

  function _breakWithCb(cb) {
    if (typeof cb === "function") {
      try { cb(); } catch (e) {}
    }
    return Promise.resolve();
  }
  function _rewardedWithCb(cb) {
    if (typeof cb === "function") {
      try { cb(); } catch (e) {}
    }
    return Promise.resolve(true);
  }

  function _noopProxy(base) {
    return new Proxy(base || {}, {
      get: function(t, p) {
        if (p in t) return t[p];
        if (typeof p === "symbol" || p === "then") return undefined;
        return _pn;
      }
    });
  }

  var _cgGame = _noopProxy({
    loadingStart: function() { console.log("[cg-dl] game.loadingStart"); },
    loadingStop: function() { _hideLoading(); },
    gameplayStart: function() { console.log("[cg-dl] game.gameplayStart"); },
    gameplayStop: function() { console.log("[cg-dl] game.gameplayStop"); },
    // 以下三项被 framework.js 当“值”读取而非调用，必须是真实数据类型：
    // _GetGameSettingsJSONSDK 会 JSON.stringify(settings)，_GetInviteParamsSDK 会判 !== null。
    // 若沿用 Proxy 默认的空函数，JSON.stringify 得到 undefined，后续 lengthBytesUTF8 会抛错。
    settings: { disableChat: false },
    inviteParams: null,
    inviteLink: function() { return ""; }
  });
  var _cgAd = _noopProxy({
    requestAd: function(type, callbacks) {
      // 本地桩：模拟一次“成功跳过”的广告，避免游戏在广告回调处卡住
      // （真实 SDK 在 localhost 拿不到广告会走 adError 并显示占位，离线更无网络）。
      // 只走成功路径：adStarted -> adFinished；切勿同时调用 adError（会让部分游戏回退到占位/卡死）。
      if (callbacks && typeof callbacks === "object") {
        try { callbacks.adStarted && callbacks.adStarted(); } catch (e) {}
        var _fin = callbacks.adFinished;
        if (typeof _fin === "function") {
          setTimeout(function () { try { _fin({ value: true }); } catch (e) {} }, 200);
        }
      }
      return Promise.resolve({ adFinished: true });
    },
    hasAdblock: function() { return Promise.resolve(false); },
    closeAd: _pn
  });
  var _cgBanner = _noopProxy({
    requestBanner: _pp,
    requestResponsiveBanner: _pp,
    clearBanner: _pn
  });
  var _cgUser = _noopProxy({
    getUser: function() { return Promise.resolve(null); },
    showInvite: _pp,
    showAuthPrompt: _pp,
    // _GetSystemInfoSDK 会 JSON.stringify(systemInfo)，同样必须是普通对象
    systemInfo: {
      countryCode: null,
      browser: { name: "chrome", version: "" },
      device: { type: "desktop" },
      os: { name: "", version: "" },
      applicationType: "web"
    }
  });
  var _cgData = _noopProxy({
    getItem: function() { return Promise.resolve(null); },
    setItem: function() { return Promise.resolve(); },
    getStats: function() { return Promise.resolve(null); }
  });
  // SDK.environment 是字符串而非对象，合法值：local / crazygames / disabled。
  // framework.js 的 _GetEnvironmentSDK 直接对它做 lengthBytesUTF8()，且没有 try/catch，
  // 传对象会当场抛错并打断 C# 侧初始化。取值逻辑与官方 SDK 的本地模式一致：
  // localhost / 127.0.0.1 视为 "local"，其余环境如实返回 "disabled"。
  var _cgHost = "";
  try { _cgHost = window.location.hostname; } catch (e) {}
  var _cgEnvName =
    (_cgHost === "localhost" || _cgHost === "127.0.0.1" || _cgHost === "")
      ? "local"
      : "disabled";

  var _cgSdk = _noopProxy({
    init: function() { window.CrazyGames_SDK_OK = true; return Promise.resolve(); },
    ad: _cgAd,
    banner: _cgBanner,
    game: _cgGame,
    user: _cgUser,
    data: _cgData,
    environment: _cgEnvName
  });

  var _cgGlobal = _noopProxy({ SDK: _cgSdk, SDK_OK: true });
  // 必须保持可写：Unity 的 framework.js 会联网加载官方 SDK 并对 window.CrazyGames 赋值，
  // 若设为只读会抛 TypeError 使官方 SDK 初始化中断，游戏卡死黑屏。
  try {
    Object.defineProperty(window, "CrazyGames", {
      value: _cgGlobal,
      writable: true,
      configurable: true
    });
  } catch (e) {
    window.CrazyGames = _cgGlobal;
  }
  console.log("[cg-dl] CrazyGames.SDK stub active (v3)");

  // v2 兼容全局 CrazySDK
  var _v2Sdk = _noopProxy({
    init: function(cb) {
      if (typeof cb === "function") { try { cb(); } catch (e) {} }
      return Promise.resolve();
    },
    addEventListener: _pn,
    requestAd: function(type, cb) {
      if (typeof cb === "function") { try { cb(); } catch (e) {} }
      return Promise.resolve();
    },
    showAd: function(cb) {
      if (typeof cb === "function") { try { cb(); } catch (e) {} }
      return Promise.resolve();
    },
    gameplayStart: function() { console.log("[cg-dl] v2 gameplayStart"); },
    gameplayStop: _pn,
    happyTime: _pn,
    user: _cgUser
  });
  try {
    Object.defineProperty(window, "CrazySDK", {
      value: _v2Sdk,
      writable: true,
      configurable: true
    });
  } catch (e) {
    window.CrazySDK = _v2Sdk;
  }

  // Unity 的 framework.js 里硬编码了 document.head.appendChild(<script src=sdk.crazygames.com/...>)，
  // 并且只在该脚本 load 后才调用 SDK.init() 回调 Unity。离线/断网时 load 永不触发，
  // Unity 会一直等待导致黑屏。这里拦截该脚本：不发起网络请求，改为异步补发 load 事件，
  // 让游戏改用本地桩继续初始化。（load 必须异步补发：framework.js 是先 appendChild 再 addEventListener）
  var _cgSdkScriptRe = /sdk\.crazygames\.com|crazygames-sdk-v\d/i;
  function _patchInsert(proto, method) {
    var orig = proto[method];
    proto[method] = function(node) {
      if (node && node.tagName === "SCRIPT" && _cgSdkScriptRe.test(node.src || "")) {
        console.log("[cg-dl] 拦截官方 SDK 脚本，改用本地桩:", node.src);
        node.removeAttribute("src");
        var ret = orig.apply(this, arguments);
        setTimeout(function() {
          try { node.dispatchEvent(new Event("load")); } catch (e) {}
        }, 0);
        return ret;
      }
      return orig.apply(this, arguments);
    };
  }
  _patchInsert(Node.prototype, "appendChild");
  _patchInsert(Node.prototype, "insertBefore");

  var _origGBI = Document.prototype.getElementById;
  Document.prototype.getElementById = function(id) {
    var el = _origGBI.call(this, id);
    if (!el) {
      var sid = (id || "").toLowerCase();
      var isCanvasLike = sid.indexOf("canvas") >= 0 || sid === "gl" || sid === "webgl"
        || sid === "renderer" || sid === "three" || sid === "gl-canvas"
        || sid === "webgl-canvas";
      // 关键修复：canvas 类 ID 不再创建占位元素，避免 unity-2020.js 的 getCanvas()
      // 误捕 body 上的 800x600 占位 canvas，导致 Unity 绑定到错误画布而黑屏。
      if (isCanvasLike) return null;
      el = document.createElement("div");
      el.id = id;
      el.style.display = "none";
      el.dataset.cgPlaceholder = "1";
      if (document.body) document.body.appendChild(el);
    }
    return el;
  };
})();`;
}

function buildInterceptorContent() {
  const knownHosts = new Set();
  if (activeSession) {
    if (activeSession.gameHost) knownHosts.add(activeSession.gameHost);
    for (const f of activeSession.files) {
      if (f.status === "ok" && f.sourceUrl) {
        try { knownHosts.add(new URL(f.sourceUrl).host); } catch {}
      }
    }
  }

  const gameHost = activeSession?.gameHost || "";
  let gameBasePath = "/";
  if (activeSession?.gameBaseUrl) {
    try { gameBasePath = new URL(activeSession.gameBaseUrl).pathname; } catch {}
  }

  return `(function() {
  var KH = ${JSON.stringify(Array.from(knownHosts))};
  var GH = ${JSON.stringify(gameHost)};
  var GBP = ${JSON.stringify(gameBasePath)};

  function rw(u) {
    if (!u || u.startsWith("data:") || u.startsWith("blob:")) return u;
    if (u.includes("crazygames-sdk") || u.includes("crazygames-sdk-v3")
      || u.includes("/sdk/crazygames") || u.includes("CrazySDK"))
      return "data:text/javascript,console.log('[cg-dl] sdk blocked')";
    try {
      var o = new URL(u, location.href);
      if (o.protocol !== "http:" && o.protocol !== "https:") return u;
      if (o.host !== location.host) {
        if (KH.indexOf(o.host) >= 0) {
          var p = o.pathname;
          if (o.host === GH && p.startsWith(GBP)) p = p.substring(GBP.length);
          else if (p.startsWith("/")) p = p.substring(1);
          return "./" + p;
        }
      }
    } catch (e) {}
    return u;
  }

  var F = window.fetch;
  window.fetch = function(i, o) {
    if (typeof i === "string") i = rw(i);
    else if (i && i.url) { var n = rw(i.url); if (n !== i.url) i = new Request(n, i); }
    return F.call(this, i, o);
  };

  var X = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function() {
    var a = [].slice.call(arguments);
    if (typeof a[1] === "string") a[1] = rw(a[1]);
    return X.apply(this, a);
  };

  var SA = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function(n, v) {
    if ((n === "src" || n === "href") && typeof v === "string") v = rw(v);
    return SA.call(this, n, v);
  };

  function patchSrc(P) {
    try {
      var d = Object.getOwnPropertyDescriptor(P, "src");
      if (d && d.set) Object.defineProperty(P, "src", {
        set: function(v) { d.set.call(this, rw(v)); },
        get: d.get,
        configurable: true
      });
    } catch (e) {}
  }
  patchSrc(HTMLScriptElement.prototype);
  patchSrc(HTMLImageElement.prototype);
  patchSrc(HTMLIFrameElement.prototype);
  patchSrc(HTMLSourceElement.prototype);
  patchSrc(HTMLMediaElement.prototype);

  function rwCss(s) {
    return s.replace(/url\\(\\s*(["']?)([^"')]+?)\\1\\s*\\)/gi, function(m, q, p) {
      return "url(" + q + rw(p) + q + ")";
    });
  }

  if (window.FontFace) {
    var OF = window.FontFace;
    window.FontFace = function(f, s, d) {
      if (typeof s === "string") s = rwCss(s);
      return new OF(f, s, d);
    };
    window.FontFace.prototype = OF.prototype;
  }

  try {
    var IR = CSSStyleSheet.prototype.insertRule;
    CSSStyleSheet.prototype.insertRule = function(r, i) {
      return IR.call(this, rwCss(r), i);
    };
  } catch (e) {}

  try {
    var dI = Object.getOwnPropertyDescriptor(Element.prototype, "innerHTML");
    if (dI && dI.set) Object.defineProperty(Element.prototype, "innerHTML", {
      set: function(v) {
        if (this.tagName === "STYLE" && typeof v === "string") v = rwCss(v);
        dI.set.call(this, v);
      },
      get: dI.get,
      configurable: true
    });
  } catch (e) {}

  try {
    var dT = Object.getOwnPropertyDescriptor(Node.prototype, "textContent");
    if (dT && dT.set) {
      var origTC = dT.set;
      Object.defineProperty(Node.prototype, "textContent", {
        set: function(v) {
          if (this.tagName === "STYLE" && typeof v === "string") v = rwCss(v);
          origTC.call(this, v);
        },
        get: dT.get,
        configurable: true
      });
    }
  } catch (e) {}

  console.log("[cg-dl] interceptor active, knownHosts:", KH.length, "gameHost:", GH);
})();`;
}

/* ── URL rewriting ─────────────────────────────────────────── */

function buildUrlToLocalMap() {
  const map = new Map();
  if (!activeSession) return map;
  for (const file of activeSession.files) {
    if (file.status !== "ok" || !file.sourceUrl || !file.localPath) continue;
    const localRef = `./${file.localPath}`;
    map.set(file.sourceUrl, localRef);
    const noQuery = file.sourceUrl.split("?")[0];
    if (noQuery !== file.sourceUrl && !map.has(noQuery)) {
      map.set(noQuery, localRef);
    }
  }
  return map;
}

function rewriteAllUrls(html, urlToLocal) {
  const allReplacements = [];
  for (const [sourceUrl, localPath] of urlToLocal) {
    if (!sourceUrl) continue;
    allReplacements.push({ from: sourceUrl, to: localPath });
    if (sourceUrl.includes("://")) {
      const jsEsc = sourceUrl.replace(/\//g, "\\/");
      if (jsEsc !== sourceUrl) {
        allReplacements.push({ from: jsEsc, to: localPath });
      }
    }
  }
  allReplacements.sort((a, b) => b.from.length - a.from.length);

  const markers = [];
  let result = html;
  for (let i = 0; i < allReplacements.length; i++) {
    const { from, to } = allReplacements[i];
    const marker = `\x00UM${i}\x00`;
    if (result.includes(from)) {
      markers.push({ marker, to });
      result = result.split(from).join(marker);
    }
  }
  for (const { marker, to } of markers) {
    result = result.split(marker).join(to);
  }
  return result;
}

function rewriteRemainingAbsoluteUrls(html, gameBaseUrl) {
  if (!activeSession) return html;
  const hosts = new Set();
  if (activeSession.gameHost) hosts.add(activeSession.gameHost);
  for (const file of activeSession.files) {
    if (file.status !== "ok" || !file.sourceUrl) continue;
    try { hosts.add(new URL(file.sourceUrl).host); } catch {}
  }

  let gameBasePathname = "";
  let gameHost = "";
  if (gameBaseUrl) {
    try {
      const u = new URL(gameBaseUrl);
      gameHost = u.host;
      gameBasePathname = u.pathname;
    } catch {}
  }

  for (const host of hosts) {
    for (const proto of ["https://", "http://"]) {
      const origin = proto + host;
      const originSlash = origin + "/";
      if (
        !html.includes(originSlash) &&
        !html.includes(origin.replace(/\//g, "\\/"))
      )
        continue;

      const basePath = host === gameHost ? gameBasePathname : "/";

      if (html.includes(originSlash)) {
        html = html.split(origin + basePath).join("./");
        if (basePath !== "/") {
          html = html.split(originSlash).join("./");
        }
      }
      const esc = origin.replace(/\//g, "\\/");
      const escBase = (origin + basePath).replace(/\//g, "\\/");
      if (html.includes(esc)) {
        html = html.split(escBase).join(".\\/");
        if (basePath !== "/") {
          html = html.split(esc + "\\/").join(".\\/");
        }
      }
    }
  }
  return html;
}

function neutralizeCrazyGamesSdk(html) {
  html = html
    .replace(/<script[^>]*src="[^"]*crazygames-sdk-v\d+[^"]*"[^>]*><\/script>/gi, "")
    .replace(/<script[^>]*src="[^"]*\/sdk\/crazygames[^"]*"[^>]*><\/script>/gi, "")
    .replace(/<script[^>]*src="[^"]*CrazySDK[^"]*"[^>]*><\/script>/gi, "")
    .replace(
      /<script[^>]*src="https?:\/\/[^"]*\/loaders\/[^"]*master-loader\.js"[^>]*><\/script>/gi,
      '<script src="./master-loader.js"></script>'
    );
  return stripCrazyGamesAdapterScript(html);
}

function stripCrazyGamesAdapterScript(html) {
  const re = /<script>(?=[\s\S]{5000})([\s\S]*?)<\/script>/gi;
  return html.replace(re, (match, content) => {
    if (
      content.includes("_createForOfIteratorHelper") ||
      content.includes("CrazyGames") ||
      content.includes("crazygames-sdk") ||
      content.includes("CrazySDK") ||
      content.includes("requestAd") ||
      content.includes("createUnityInstance")
    ) {
      return "<!-- crazygames-adapter removed -->";
    }
    return match;
  });
}

function removeDynamicLoaderContent(html, engine) {
  html = html.replace(
    /<script[^>]*src="[^"]*loaders\/v\d+\/(?!master-loader)[^"]*"[^>]*><\/script>/gi,
    ""
  );
  html = html.replace(
    /<!--\s*will\s+(be\s+copied|also\s+be\s+copied)\s+to\s+the\s+resulting\s+body\s*\/?\/?-->/gi,
    ""
  );
  html = html.replace(/<script[^>]*src="[^"]*sw\.js"[^>]*><\/script>/gi, "");
  if (engine === "godot") {
    html = html.replace(
      /<script[^>]*src="[^"]*godot\.tools\.js"[^>]*><\/script>/gi,
      ""
    );
  }
  return html;
}

function detectGameEngine() {
  if (!activeSession) return "unknown";
  const paths = activeSession.files.map((f) => (f.localPath || "").toLowerCase());
  const urls = activeSession.files.map((f) => (f.sourceUrl || "").toLowerCase());
  const all = paths.concat(urls).join("\n");

  if (
    (all.includes("/build/") || all.includes("\\build\\")) &&
    (all.includes(".loader.js") || all.includes(".framework.js") || all.includes(".wasm"))
  )
    return "unity";
  if (all.includes("dmloader") || all.includes(".arcd") || all.includes(".dmanifest"))
    return "defold";
  if (all.includes("c3runtime") || all.includes("c2runtime")) return "construct";
  if (all.includes(".pck") || all.includes("/godot")) return "godot";
  if (all.includes("html5game/")) return "gamemaker";
  if (all.includes("phaser")) return "phaser";
  if (all.includes("pixi")) return "pixi";
  if (all.includes("playcanvas")) return "playcanvas";
  if (all.includes("createjs") || all.includes("easeljs")) return "createjs";
  return "unknown";
}

/* ── Path utilities ────────────────────────────────────────── */

function urlToLocalPath(urlString) {
  if (isCloudSaveGameUrl(urlString)) {
    return POKI_CLOUD_SAVE_PATH;
  }
  const url = new URL(urlString);
  let pathname = url.pathname;

  if (activeSession?.gameBaseUrl) {
    try {
      const baseU = new URL(activeSession.gameBaseUrl);
      if (url.host === baseU.host && pathname.startsWith(baseU.pathname)) {
        pathname = pathname.slice(baseU.pathname.length);
      }
    } catch {}
  }

  if (pathname === url.pathname) {
    const segs = pathname.split("/").filter(Boolean);
    const sameGameHost = activeSession?.gameHost && isSameGameHost(url.host, activeSession.gameHost);
    const fromCgFiles = url.host.endsWith(".game-files.crazygames.com") || url.host.endsWith(".crazygames.com");
    if (segs.length >= 2 && (sameGameHost || fromCgFiles)) {
      pathname = "/" + segs.slice(1).join("/");
    }
  }

  const segments = pathname
    .split("/")
    .filter(Boolean)
    .map((s) => sanitizeName(s));
  // CDN 的 .br/.gz 只是文件名标记，本地下载到的实为未压缩内容（落盘服务不请求 br/gz），
  // 去掉压缩扩展名，避免离线运行时误当压缩文件处理。
  if (segments.length) {
    segments[segments.length - 1] = segments[segments.length - 1].replace(/\.(br|gz)$/i, "");
  }
  return segments.join("/") || "index";
}

function getBaseUrl(url) {
  if (!url) return "";
  const noQuery = url.split("?")[0];
  const lastSlash = noQuery.lastIndexOf("/");
  return lastSlash >= 0 ? noQuery.slice(0, lastSlash + 1) : noQuery + "/";
}

function appendSuffix(path, suffix) {
  const lastSlash = path.lastIndexOf("/");
  const dir = lastSlash >= 0 ? path.slice(0, lastSlash + 1) : "";
  const file = lastSlash >= 0 ? path.slice(lastSlash + 1) : path;
  const dot = file.lastIndexOf(".");
  if (dot <= 0) return `${dir}${file}${suffix}`;
  return `${dir}${file.slice(0, dot)}${suffix}${file.slice(dot)}`;
}

function sanitizeName(input) {
  return String(input)
    .trim()
    .replace(/[/\\?%*:|"<>]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 120);
}

function simpleHash(input) {
  let h = 0;
  for (let i = 0; i < input.length; i++) {
    h = ((h << 5) - h + input.charCodeAt(i)) | 0;
  }
  return Math.abs(h).toString(16);
}

function safePathname(urlString) {
  try {
    return new URL(urlString).pathname;
  } catch {
    return "";
  }
}

function safeHost(urlString) {
  try {
    return new URL(urlString).host;
  } catch {
    return "";
  }
}

function isTrackerUrl(url) {
  const lower = url.toLowerCase();
  return TRACKER_KEYWORDS.some((kw) => lower.includes(kw));
}

async function scanMissingGames(tabId, sinkSettings = {}) {
  if (tabId == null || !Number.isInteger(tabId) || tabId < 1) {
    throw new Error("无效的标签页");
  }

  const tab = await chrome.tabs.get(tabId);
  const pageUrl = tab.url || "";
  let host = "";
  try {
    host = new URL(pageUrl).hostname.replace(/^www\./, "");
  } catch {
    throw new Error("无法解析当前页 URL");
  }
  if (host !== "crazygames.com" && !host.endsWith(".crazygames.com")) {
    throw new Error("请在 CrazyGames 游戏页（crazygames.com/game/...）使用此功能");
  }

  const injected = await chrome.scripting.executeScript({
    target: { tabId },
    func: scrapeCrazyGamesGameTiles
  });
  const scraped = injected?.[0]?.result;
  if (!scraped?.tiles?.length) {
    throw new Error("未在页面找到推荐游戏列表（请滚动到下方游戏区后重试）");
  }

  await localSink.loadSettings(sinkSettings);
  if (!localSink.isEnabled()) {
    throw new Error("请启用「本地服务写盘」并填写输出根目录");
  }
  await localSink.ensureReady(sinkSettings);
  const health = await localSink.healthCheck();
  if (!health?.features?.listGameDirs) {
    throw new Error(
      "本地服务版本过旧，请停止旧进程后重新执行 npm run cg-server，再点击检查"
    );
  }
  const outputRoot = localSink.getSettings()?.outputRoot || "";
  const listed = await localSink.listOutputGameDirs(outputRoot);
  const existing = new Set((listed.dirs || []).map((name) => sanitizeName(name)));

  const missing = [];
  const downloaded = [];
  for (const tile of scraped.tiles) {
    const folder = sanitizeName(tile.slug);
    const item = { ...tile, folder };
    if (existing.has(folder)) {
      downloaded.push(item);
    } else {
      missing.push(item);
    }
  }

  return {
    ok: true,
    outputRoot,
    pageUrl: scraped.pageUrl,
    currentSlug: scraped.currentSlug || "",
    totalOnPage: scraped.tiles.length,
    downloadedCount: downloaded.length,
    missingCount: missing.length,
    missing,
    downloaded
  };
}

function extractExtFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const lastSegment = pathname.split("/").pop() || "";
    const dotIdx = lastSegment.lastIndexOf(".");
    if (dotIdx > 0) return lastSegment.slice(dotIdx).toLowerCase();
  } catch {}
  return "";
}

/** 按 CDP 资源类型返回扩展名（URL 无扩展名时用） */
function extensionForCdpType(cdpType) {
  switch (cdpType) {
    case "Script": return ".js";
    case "Stylesheet": return ".css";
    case "Document": return ".html";
    case "Image": return ".png";
    case "Media": return ".mp4";
    case "Font": return ".woff2";
    default: return "";
  }
}

/** 按 CDP 类型和扩展名返回 data URL 的 MIME，避免被 Chrome 存成 .txt */
function mimeForCdpSave(cdpType, ext, isBinary) {
  if (isBinary) return "application/octet-stream";
  switch (cdpType) {
    case "Script": return "application/javascript";
    case "Stylesheet": return "text/css";
    case "Document":
      if (ext === ".json") return "application/json";
      if (ext === ".html" || ext === "") return "text/html";
      return "application/octet-stream";
    case "Image":
      if (ext === ".png") return "image/png";
      if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
      if (ext === ".gif") return "image/gif";
      if (ext === ".webp") return "image/webp";
      if (ext === ".svg") return "image/svg+xml";
      return "image/png";
    case "Font":
      if (ext === ".woff2") return "font/woff2";
      if (ext === ".woff") return "font/woff";
      if (ext === ".ttf") return "font/ttf";
      return "font/woff2";
    case "Media":
      if (ext === ".mp4") return "video/mp4";
      if (ext === ".webm") return "video/webm";
      if (ext === ".mp3") return "audio/mpeg";
      return "application/octet-stream";
    default:
      if (ext === ".json") return "application/json";
      if (ext === ".js") return "application/javascript";
      if (ext === ".css") return "text/css";
      if (ext === ".html") return "text/html";
      if (ext === ".zip") return "application/zip";
      if (ext === ".wasm") return "application/wasm";
      if (ext === ".png") return "image/png";
      if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
      if (ext === ".gif") return "image/gif";
      if (ext === ".webp") return "image/webp";
      return "application/octet-stream";
  }
}

/* ── Download helpers ──────────────────────────────────────── */

async function ensureLocalSinkSession() {
  if (!localSink.isEnabled() || !activeSession) return;
  await localSink.loadSettings();
  if (localSink.getSessionId()) return;
  const started = await localSink.resumeSession({
    gameName: activeSession.gameName,
    relPrefix: activeSession.folder,
    pageUrl: activeSession.pageUrl,
    gameUrl: activeSession.gameUrl || ""
  });
  activeSession.localSessionId = started.sessionId;
  console.log("[cg-dl] 本地会话已恢复:", started.sessionId);
}

function toRelPath(filename) {
  const folder = activeSession?.folder;
  if (folder && filename.startsWith(`${folder}/`)) {
    return filename.slice(folder.length + 1);
  }
  const slash = filename.indexOf("/");
  return slash >= 0 ? filename.slice(slash + 1) : filename;
}

function applyIngestResult(result, sourceUrl, localPath, requestType) {
  if (!activeSession || !result) return;
  const alreadyTracked = activeSession.downloadedLocalPaths.has(localPath);
  const existing = activeSession.files.find((f) => f.localPath === localPath);
  const resolvedSourceUrl = sourceUrl || existing?.sourceUrl || "";

  if (result.status === "skipped") {
    if (!alreadyTracked) activeSession.stats.skipped += 1;
    activeSession.downloadedLocalPaths.add(localPath);
    upsertFile({
      type: "asset",
      sourceUrl: resolvedSourceUrl,
      localPath,
      status: "ok",
      requestType,
      skipped: true
    });
    return;
  }
  if (result.status === "ok") {
    if (!alreadyTracked) activeSession.stats.downloaded += 1;
    activeSession.downloadedLocalPaths.add(localPath);
    upsertFile({
      type: "asset",
      sourceUrl: resolvedSourceUrl,
      localPath,
      status: "ok",
      requestType
    });
    return;
  }
  if (!alreadyTracked) activeSession.stats.failed += 1;
  upsertFile({
    type: "asset",
    sourceUrl: resolvedSourceUrl,
    localPath,
    status: "failed",
    requestType,
    error: result.error || "ingest failed"
  });
}

function applyAllIngestResults(data) {
  if (!activeSession || !data?.results?.length) return;
  for (const result of data.results) {
    const relPath = result.relPath;
    if (!relPath) continue;
    const sourceUrl = result._sourceUrl ?? result.sourceUrl ?? "";
    const requestType = result._requestType ?? "url";
    applyIngestResult(result, sourceUrl, relPath, requestType);
  }
  schedulePersist();
  scheduleManifest();
  void updateBadgeCount();
}

async function flushLocalSinkAndApply() {
  if (!localSink.isEnabled()) return { results: [] };
  return localSink.flushQueue();
}

async function saveDataUrl(localPath, dataUrl, sourceUrl = "", requestType = "data-url") {
  if (!localSink.isEnabled()) {
    return downloadUrl(dataUrl, `${activeSession.folder}/${localPath}`, requestType);
  }
  const comma = dataUrl.indexOf(",");
  if (comma < 0) throw new Error("invalid data URL");
  const meta = dataUrl.slice(0, comma);
  const body = dataUrl.slice(comma + 1);
  const encoding = meta.includes(";base64") ? "base64" : "utf8";
  await ensureLocalSinkSession();
  await flushLocalSinkAndApply();
  const result = await localSink.ingestImmediate({
    relPath: localPath,
    body,
    encoding,
    overwrite: true
  });
  applyIngestResult(result, sourceUrl, localPath, requestType);
  if (result?.status === "failed") {
    throw new Error(result.error || "ingest failed");
  }
  if (result?.status === "skipped") {
    throw new Error(`生成文件未写入（已跳过）: ${localPath}`);
  }
}

async function downloadUrl(url, filename, requestType = "url") {
  const localPath = toRelPath(filename);
  if (localSink.isEnabled()) {
    await ensureLocalSinkSession();
    localSink.enqueueUrl(url, localPath, requestType);
    const data = await flushLocalSinkAndApply();
    const result = data?.results?.find((r) => r.relPath === localPath);
    if (result?.status === "failed") {
      throw new Error(result.error || "ingest failed");
    }
    return;
  }
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url, filename, ...DOWNLOAD_OPTS },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(downloadId);
        }
      }
    );
  });
}

async function downloadText(filename, textContent, mimeType) {
  const localPath = toRelPath(filename);
  if (localSink.isEnabled()) {
    await ensureLocalSinkSession();
    await flushLocalSinkAndApply();
    const result = await localSink.saveText(localPath, textContent, { overwrite: true });
    applyIngestResult(result, "", localPath, "text");
    if (result?.status === "failed") {
      throw new Error(result.error || `写入失败: ${localPath}`);
    }
    if (result?.status === "skipped") {
      throw new Error(`生成文件未写入（已跳过）: ${localPath}`);
    }
    return;
  }
  const bytes = new TextEncoder().encode(textContent);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const dataUrl = `data:${mimeType};base64,${btoa(binary)}`;
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url: dataUrl, filename, ...DOWNLOAD_OPTS },
      (downloadId) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(downloadId);
        }
      }
    );
  });
}

function upsertFile(record) {
  if (!activeSession) return;
  const idx = activeSession.files.findIndex(
    (f) => f.localPath === record.localPath || f.sourceUrl === record.sourceUrl
  );
  if (idx >= 0) {
    activeSession.files[idx] = { ...activeSession.files[idx], ...record };
  } else {
    activeSession.files.push(record);
  }
}

/* ── Status & badge ────────────────────────────────────────── */

function buildStatusPayload() {
  if (!activeSession) return { status: "idle" };
  return {
    status: activeSession.status,
    gameName: activeSession.gameName,
    folder: activeSession.folder,
    portalSlug: activeSession.portalSlug || "",
    stats: activeSession.stats,
    fileCount: activeSession.files.length,
    gameDetected: !!activeSession.gameHost,
    gameHost: activeSession.gameHost || "",
    htmlCaptured: activeSession.htmlCaptured,
    networkCacheSize: networkHtmlCache.size,
    debuggerAttached,
    bufferSize: requestBuffer.length,
    sinkMode: activeSession.sinkMode || "chrome-downloads",
    portalInfoSaved: !!activeSession.portalInfo
  };
}

async function updateBadgeCount() {
  if (!activeSession) return;
  const count = activeSession.stats.downloaded;
  const text = count > 999 ? "999+" : String(count);
  await chrome.action.setBadgeText({ tabId: activeSession.tabId, text });
}

/* ── Session persistence ───────────────────────────────────── */

function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    void persistSession();
  }, 5000);
}

function scheduleManifest() {
  if (manifestTimer) return;
  manifestTimer = setTimeout(() => {
    manifestTimer = null;
    void writeManifest();
  }, 3000);
}

function buildManifestPayloadFromSession() {
  if (!activeSession) return null;
  return {
    manifestVersion: 1,
    gameName: activeSession.gameName,
    pageUrl: activeSession.pageUrl,
    gameUrl: activeSession.gameUrl || "",
    portalInfo: activeSession.portalInfo || null,
    engine: detectGameEngine(),
    startedAt: activeSession.startedAt,
    stoppedAt: activeSession.stoppedAt || "",
    status: activeSession.status,
    stats: activeSession.stats,
    files: activeSession.files
  };
}

async function readExistingManifestFromDisk() {
  if (!activeSession) return null;
  if (localSink.isEnabled()) {
    try {
      await ensureLocalSinkSession();
      const text = await localSink.readText(MANIFEST_REL_PATH);
      if (text) return JSON.parse(text);
    } catch (e) {
      console.warn("[cg-dl] 读取 manifest 失败:", e.message);
    }
    return null;
  }
  return null;
}

async function saveManifestJson(merged) {
  if (!activeSession) return;
  const json = JSON.stringify(merged, null, 2);
  if (localSink.isEnabled()) {
    await ensureLocalSinkSession();
    await flushLocalSinkAndApply();
    await localSink.saveText(MANIFEST_REL_PATH, json, { overwrite: true });
    return;
  }
  const filename = `${activeSession.folder}/${MANIFEST_REL_PATH}`;
  const bytes = new TextEncoder().encode(json);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  const dataUrl = `data:application/json;charset=utf-8;base64,${btoa(binary)}`;
  return new Promise((resolve, reject) => {
    chrome.downloads.download(
      { url: dataUrl, filename, ...DOWNLOAD_OPTS },
      (downloadId) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(downloadId);
      }
    );
  });
}

async function hydrateSessionFromManifestOnDisk() {
  const existing = await readExistingManifestFromDisk();
  if (existing) hydrateSessionFiles(activeSession, existing);
}

async function persistSession() {
  if (!activeSession) return;
  const serializable = {
    tabId: activeSession.tabId,
    gameName: activeSession.gameName,
    folder: activeSession.folder,
    portalSlug: activeSession.portalSlug || "",
    pageUrl: activeSession.pageUrl,
    startedAt: activeSession.startedAt,
    status: activeSession.status,
    gameHost: activeSession.gameHost,
    gameUrl: activeSession.gameUrl,
    gameBaseUrl: activeSession.gameBaseUrl,
    stats: activeSession.stats,
    seenUrlsList: Array.from(activeSession.seenUrls),
    files: activeSession.files,
    htmlCaptured: activeSession.htmlCaptured,
    fontDataUrls: activeSession.fontDataUrls || {},
    sinkMode: activeSession.sinkMode,
    localSessionId: activeSession.localSessionId
  };
  await chrome.storage.local.set({ activeSession: serializable });
}

async function restoreSession() {
  try {
    const stored = await chrome.storage.local.get("activeSession");
    const saved = stored.activeSession;
    if (!saved || saved.status !== "listening") return;

    const files = saved.files || [];
    const downloadedPaths = new Set(
      files.filter((f) => f.status === "ok" && f.localPath).map((f) => f.localPath)
    );
    activeSession = {
      ...saved,
      seenUrls: new Set(saved.seenUrlsList || []),
      pending: new Set(),
      downloadedLocalPaths: downloadedPaths,
      fontDataUrls: saved.fontDataUrls || {},
      sinkMode: saved.sinkMode || "chrome-downloads",
      localSessionId: saved.localSessionId || null
    };
    delete activeSession.seenUrlsList;

    if (activeSession.gameUrl && isCloudSaveGameUrl(activeSession.gameUrl)) {
      const resolved = resolveEntryGameUrl(activeSession.gameUrl);
      if (resolved !== activeSession.gameUrl) {
        activeSession.gameUrl = resolved;
        activeSession.gameBaseUrl = getBaseUrl(resolved);
        try {
          activeSession.gameHost = new URL(resolved).host;
        } catch {}
        console.log("[cg-dl] 会话恢复：云存档 URL 已解析为真实入口");
      }
    }

    await localSink.loadSettings();
    if (localSink.isEnabled() && activeSession.folder) {
      try {
        const started = await localSink.startSession({
          gameName: activeSession.gameName,
          relPrefix: activeSession.folder,
          pageUrl: activeSession.pageUrl,
          gameUrl: activeSession.gameUrl || ""
        });
        activeSession.localSessionId = started.sessionId;
        activeSession.sinkMode = "local-server";
      } catch (e) {
        console.warn("[cg-dl] 恢复本地会话失败:", e.message);
      }
    }

    if (activeSession.htmlCaptured || (await isIndexHtmlOnDisk())) {
      activeSession.htmlCaptured = true;
    }

    await hydrateSessionFromManifestOnDisk();

    if (activeSession.tabId) {
      void attachDebugger(activeSession.tabId);
      if (!activeSession.gameHost) {
        startShellDetection(activeSession.tabId);
      } else if (!activeSession.htmlCaptured && activeSession.gameUrl) {
        scheduleAutoCaptureHtml(activeSession.tabId, "restore");
      }
    }

    await chrome.action.setBadgeBackgroundColor({
      tabId: activeSession.tabId,
      color: "#2563eb"
    });
    await updateBadgeCount();
  } catch {
    activeSession = null;
  }
}

async function writeManifest() {
  if (!activeSession) return;
  const incoming = buildManifestPayloadFromSession();
  if (!incoming) return;
  let existing = null;
  try {
    existing = await readExistingManifestFromDisk();
  } catch (e) {
    console.warn("[cg-dl] merge manifest read:", e.message);
  }
  const merged = mergeManifest(existing, incoming);
  await saveManifestJson(merged);
}

/* ── Portal info (CrazyGames 游戏页 article / 元数据) ───────── */

function schedulePortalScrape(tabId) {
  const run = () => {
    if (!activeSession || activeSession.tabId !== tabId) return;
    void scrapeAndSavePortalInfo(tabId);
  };
  setTimeout(run, 1500);
  setTimeout(run, 5000);
}

async function scrapeAndSavePortalInfo(tabId) {
  if (!activeSession || activeSession.tabId !== tabId) return { ok: false };

  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: scrapeCrazyGamesPortalPage
    });
    const scraped = results?.[0]?.result;
    if (!scraped?.meta) {
      console.warn("[cg-dl] portal scrape: 无结果（可能 article 未加载）");
      return { ok: false, error: "empty scrape" };
    }

    const folder = activeSession.folder;
    const base = `${folder}/${INFO_ASSETS_DIR}`;

    await downloadText(
      `${base}/meta.json`,
      JSON.stringify(scraped.meta, null, 2),
      "application/json;charset=utf-8"
    );

    if (scraped.articleHtml) {
      await downloadText(
        `${base}/article.html`,
        scraped.articleHtml,
        "text/html;charset=utf-8"
      );
    }

    for (const asset of scraped.assets || []) {
      try {
        await downloadUrl(
          asset.url,
          `${base}/${asset.filename}`,
          "portal-asset"
        );
      } catch (e) {
        console.warn("[cg-dl] portal asset:", asset.url, e.message);
      }
    }

    activeSession.portalInfo = scraped.meta;
    upsertFile({
      type: "portal-info",
      sourceUrl: scraped.meta.portalUrl,
      localPath: `${INFO_ASSETS_DIR}/meta.json`,
      status: "ok"
    });
    schedulePersist();
    scheduleManifest();

    console.log(
      "[cg-dl] portal info:",
      scraped.meta.title,
      `→ ${base}/`
    );
    return { ok: true, meta: scraped.meta };
  } catch (e) {
    console.warn("[cg-dl] portal scrape failed:", e.message);
    return { ok: false, error: e.message };
  }
}

/* ── Page info ─────────────────────────────────────────────── */

async function getPageInfoFromTab(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const pathMatch = window.location.pathname.match(/\/game\/([^/?#]+)/);
      return {
        pageUrl: window.location.href,
        gameName: pathMatch
          ? decodeURIComponent(pathMatch[1])
          : document.title || "crazygames-game"
      };
    }
  });
  return results?.[0]?.result || null;
}
