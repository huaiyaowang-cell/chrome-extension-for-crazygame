/**
 * Fix Game Resources - Popup（与 download-crazygames-game 共用 cgSinkSettings）
 */

const domainEl = document.getElementById("domain");
const gameNameEl = document.getElementById("gameName");
const list404El = document.getElementById("list404");
const failedSection = document.getElementById("failedSection");
const failedListEl = document.getElementById("failedList");
const statusEl = document.getElementById("status");
const saveSettingsBtn = document.getElementById("saveSettings");
const toggleListenBtn = document.getElementById("toggleListen");
const clear404Btn = document.getElementById("clear404");
const useLocalSinkEl = document.getElementById("useLocalSink");
const sinkServerUrlEl = document.getElementById("sinkServerUrl");
const sinkOutputRootEl = document.getElementById("sinkOutputRoot");
const testSinkBtn = document.getElementById("testSinkBtn");
const importManifestBtn = document.getElementById("importManifestBtn");
const loadLocalGamesBtn = document.getElementById("loadLocalGamesBtn");
const localGamesSummaryEl = document.getElementById("localGamesSummary");
const localGamesGridEl = document.getElementById("localGamesGrid");
const localGamesEmptyEl = document.getElementById("localGamesEmpty");
const localGameMenuEl = document.getElementById("localGameMenu");
const cdnBucketEl = document.getElementById("cdnBucket");
const cdnGcKeyEl = document.getElementById("cdnGcKey");
const cdnBucketTargetEl = document.getElementById("cdnBucketTarget");
const cdnDevEl = document.getElementById("cdnDev");
const saveCdnSettingsBtn = document.getElementById("saveCdnSettingsBtn");
const cdnBucketCdnMapEl = document.getElementById("cdnBucketCdnMap");
const exportCdnSettingsBtn = document.getElementById("exportCdnSettingsBtn");
const importCdnSettingsBtn = document.getElementById("importCdnSettingsBtn");
const importCdnSettingsFileEl = document.getElementById("importCdnSettingsFile");
const cdnUploadPanelEl = document.getElementById("cdnUploadPanel");
const cdnUploadPanelTitleEl = document.getElementById("cdnUploadPanelTitle");
const uploadProgressFillEl = document.getElementById("uploadProgressFill");
const uploadProgressTextEl = document.getElementById("uploadProgressText");
const uploadEntryRowEl = document.getElementById("uploadEntryRow");
const uploadEntryUrlEl = document.getElementById("uploadEntryUrl");
const copyUploadEntryBtn = document.getElementById("copyUploadEntryBtn");
const staticServerPortEl = document.getElementById("staticServerPort");
const startStaticServerBtn = document.getElementById("startStaticServerBtn");
const stopStaticServerBtn = document.getElementById("stopStaticServerBtn");
const refreshStaticServerBtn = document.getElementById("refreshStaticServerBtn");
const staticServerInfoEl = document.getElementById("staticServerInfo");
const gameCategoryFilterEl = document.getElementById("gameCategoryFilter");
const gameCategorySelectEl = document.getElementById("gameCategorySelect");
const categoryApiHintEl = document.getElementById("categoryApiHint");

const SINK_SETTINGS_KEY = "cgSinkSettings";
const STORAGE_CATEGORY_FILTER = "fixGameResources_categoryFilter";
const STORAGE_STATIC_SERVER = "fixGameResources_staticServer";
const STORAGE_CDN_SETTINGS = "fixGameResources_cdnSettings";
const CDN_EXPORT_VERSION = 1;
const STORAGE_SETTINGS = "fixGameResources_settings";
const STORAGE_ACTIVE_TAB = "fixGameResources_activeTab";
const DEFAULT_SERVER_URL = "http://127.0.0.1:22223";
const LOCAL_GAMES_POLL_MS = 5000;

let localGamesPollTimer = null;
let localGamesLoadInFlight = false;

const appTabButtons = document.querySelectorAll(".app-tab");
const tabPanels = document.querySelectorAll(".tab-panel");
const statusSinkBtn = document.getElementById("statusSinkBtn");
const statusPreviewBtn = document.getElementById("statusPreviewBtn");
const statusSinkDot = document.getElementById("statusSinkDot");
const statusPreviewDot = document.getElementById("statusPreviewDot");
const statusOpenerDot = document.getElementById("statusOpenerDot");
const statusSinkText = document.getElementById("statusSinkText");
const statusPreviewText = document.getElementById("statusPreviewText");
const statusOpenerText = document.getElementById("statusOpenerText");

/** @type {{ running: boolean, url?: string } | null} */
let lastStaticServerState = null;
const LEGACY_DOWNLOAD_DIR = "downloaded-games";

let currentTabId = null;
let current404List = [];
let isListening = false;
/** @type {{ origin: string, pathPrefix: string }} */
let previewContext = { origin: "", pathPrefix: "/" };
let lastLocalGamesOutputRoot = "";
/** @type {object | null} */
let lastLocalGamesResult = null;
/** @type {{ folder: string, title: string, card: HTMLElement } | null} */
let activeLocalGameMenu = null;
/** @type {string[]} */
let rabigameCategoryList = [];

function showStatus(text, type) {
  statusEl.textContent = text;
  statusEl.className = "status-msg " + (type || "info");
  statusEl.style.display = "block";
}

function hideStatus() {
  statusEl.style.display = "none";
}

function activateTab(tabId, options = {}) {
  const id = tabId || "listen";
  appTabButtons.forEach((btn) => {
    const on = btn.dataset.tab === id;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  });
  tabPanels.forEach((panel) => {
    panel.hidden = panel.dataset.tabPanel !== id;
  });
  if (!options.skipStore) {
    void chrome.storage.local.set({ [STORAGE_ACTIVE_TAB]: id });
  }
}

function bindAppTabs() {
  appTabButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      activateTab(btn.dataset.tab || "listen");
    });
  });
  if (statusSinkBtn) {
    statusSinkBtn.addEventListener("click", () => activateTab("settings"));
  }
  if (statusPreviewBtn) {
    statusPreviewBtn.addEventListener("click", () => activateTab("settings"));
  }
}

async function refreshGlobalStatusBar() {
  const sink = getSinkSettings();
  if (statusSinkText && statusSinkDot) {
    if (!sink.enabled) {
      statusSinkText.textContent = "本地服务: 已关闭";
      statusSinkDot.className = "global-status-dot warn";
    } else if (!sink.outputRoot) {
      statusSinkText.textContent = "本地服务: 未填输出目录";
      statusSinkDot.className = "global-status-dot warn";
    } else {
      const base = (sink.serverUrl || DEFAULT_SERVER_URL).replace(/\/+$/, "");
      statusSinkText.textContent = `本地服务: ${base}`;
      statusSinkDot.className = "global-status-dot ok";
    }
  }

  if (statusPreviewText && statusPreviewDot) {
    if (lastStaticServerState?.running) {
      const port = lastStaticServerState.port || staticServerPortEl?.value || "8090";
      statusPreviewText.textContent = `预览: 运行中 (:${port})`;
      statusPreviewDot.className = "global-status-dot ok";
    } else {
      statusPreviewText.textContent = "预览: 未启动";
      statusPreviewDot.className = "global-status-dot";
    }
  }

  if (statusOpenerText && statusOpenerDot) {
    try {
      const res = await chrome.runtime.sendMessage({ type: "GET_OPENER_TAB" });
      const tab = res?.tab;
      if (tab?.url) {
        let label = tab.url;
        try {
          const u = new URL(tab.url);
          label = u.hostname + u.pathname;
          if (label.length > 48) label = label.slice(0, 45) + "…";
        } catch {
          /* keep full url */
        }
        statusOpenerText.textContent = `绑定标签: ${label}`;
        statusOpenerDot.className = "global-status-dot ok";
      } else {
        statusOpenerText.textContent = "绑定标签: 未绑定";
        statusOpenerDot.className = "global-status-dot warn";
      }
    } catch {
      statusOpenerText.textContent = "绑定标签: …";
      statusOpenerDot.className = "global-status-dot";
    }
  }
}

function isHttpTab(tab) {
  const url = (tab?.url || "").trim();
  return url.startsWith("http://") || url.startsWith("https://");
}

const OPENER_TAB_HINT =
  "请先在浏览器游戏页标签上点击扩展图标打开控制面板，以绑定目标标签。";

/** 使用点击扩展图标时登记的目标标签（见 opener-tab.js） */
async function getActiveTab() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_OPENER_TAB" });
    if (res?.ok && res.tab) return res.tab;
  } catch {
    /* ignore */
  }
  return null;
}

async function capturePreviewContext() {
  const tab = await getActiveTab();
  if (tab?.url && isHttpTab(tab)) {
    try {
      const u = new URL(tab.url);
      previewContext = {
        origin: u.origin,
        pathPrefix: u.pathname || "/"
      };
      return previewContext;
    } catch {
      /* fall through */
    }
  }

  const sink = getSinkSettings();
  if (sink.enabled) {
    try {
      const res = await chrome.runtime.sendMessage({
        type: "GET_STATIC_SERVER_STATUS",
        sinkSettings: sink
      });
      if (res?.ok && res.running && res.url) {
        const u = new URL(res.url);
        previewContext = {
          origin: u.origin,
          pathPrefix: u.pathname || "/"
        };
        return previewContext;
      }
    } catch {
      /* ignore */
    }
  }

  previewContext = { origin: "", pathPrefix: "/" };
  return previewContext;
}

/**
 * 根据当前预览页 origin + 输出根目录名，拼本地 http 游戏地址。
 * 例：服务在 downloaded-games 根目录 → /games-test/foo/
 *     服务在 games-test 目录内 → /foo/
 */
function buildLocalPreviewUrl(outputRoot, folder) {
  const origin = (previewContext.origin || "").replace(/\/$/, "");
  const folderName = String(folder || "").trim();
  if (!origin || !folderName) return "";

  const rootName =
    String(outputRoot || "")
      .replace(/\\/g, "/")
      .replace(/\/$/, "")
      .split("/")
      .filter(Boolean)
      .pop() || "";

  const pathPrefix = previewContext.pathPrefix || "/";
  let urlPath = folderName;
  if (
    rootName &&
    (pathPrefix === `/${rootName}` ||
      pathPrefix.startsWith(`/${rootName}/`) ||
      pathPrefix.includes(`/${rootName}/`))
  ) {
    urlPath = `${rootName}/${folderName}`;
  }

  const segments = urlPath.split("/").filter(Boolean).map(encodeURIComponent);
  return `${origin}/${segments.join("/")}/`;
}

async function openLocalGameInCurrentTab(outputRoot, folder) {
  await capturePreviewContext();
  const url = buildLocalPreviewUrl(outputRoot, folder);
  if (!url) {
    showStatus(
      `${OPENER_TAB_HINT}\n或先启动静态预览服务并在该页打开一次游戏。`,
      "error"
    );
    setTimeout(hideStatus, 3000);
    return;
  }

  const tab = await getActiveTab();
  if (!tab?.id) {
    showStatus(OPENER_TAB_HINT, "error");
    setTimeout(hideStatus, 4000);
    return;
  }
  await chrome.tabs.update(tab.id, { url });
  showStatus(`已切换游戏地址:\n${url}`, "ok");
  setTimeout(hideStatus, 3500);
}

function normalizeGameDomainUrl(input) {
  if (!input || typeof input !== "string") return "";
  const raw = input.trim();
  if (!raw.startsWith("http://") && !raw.startsWith("https://")) return raw;
  try {
    const u = new URL(raw);
    let path = u.pathname.replace(/\/index\.html$/i, "").replace(/\/+$/, "") || "";
    if (path && !path.startsWith("/")) path = "/" + path;
    return u.origin + path;
  } catch {
    return raw;
  }
}

function parseGameNameFromUrl(url) {
  if (!url || !url.startsWith("http")) return "";
  try {
    let segments = new URL(url).pathname.split("/").filter(Boolean);
    if (segments.length === 0) return "";
    if (/\.html?$/i.test(segments[segments.length - 1])) {
      segments = segments.slice(0, -1);
    }
    if (segments[0] === LEGACY_DOWNLOAD_DIR && segments.length > 1) {
      segments = segments.slice(1);
    }
    return segments[segments.length - 1] || "";
  } catch {
    return "";
  }
}

function getSinkSettings() {
  return {
    enabled: !!useLocalSinkEl?.checked,
    serverUrl: (sinkServerUrlEl?.value || DEFAULT_SERVER_URL).trim().replace(/\/+$/, ""),
    outputRoot: (sinkOutputRootEl?.value || "").trim()
  };
}

/** @returns {string | Record<string, unknown> | null} */
function parseGcKeyInput(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return null;
  if (text.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error("GC_KEY JSON 格式无效，请检查括号与引号");
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("GC_KEY 必须是 JSON 对象");
    }
    return parsed;
  }
  return text;
}

function formatGcKeyForDisplay(gcKey) {
  if (gcKey == null || gcKey === "") return "";
  if (typeof gcKey === "object") {
    return JSON.stringify(gcKey, null, 2);
  }
  return String(gcKey);
}

function isGcKeyConfigured(gcKey) {
  if (gcKey == null) return false;
  if (typeof gcKey === "object") return Object.keys(gcKey).length > 0;
  return String(gcKey).trim().length > 0;
}

function parseBucketCdnMapInput(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return undefined;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("BUCKET_CDN_MAP JSON 格式无效");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("BUCKET_CDN_MAP 必须是 JSON 对象");
  }
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    const key = String(k).trim();
    const val = String(v).trim();
    if (key && val) out[key] = val;
  }
  return Object.keys(out).length ? out : undefined;
}

function formatBucketCdnMapForDisplay(map) {
  if (!map || typeof map !== "object") return "";
  return JSON.stringify(map, null, 2);
}

function getCdnSettings() {
  const gcKey = parseGcKeyInput(cdnGcKeyEl?.value);
  const bucketCdnMap = parseBucketCdnMapInput(cdnBucketCdnMapEl?.value);
  return {
    bucket: (cdnBucketEl?.value || "").trim(),
    gcKey,
    bucketTarget: (cdnBucketTargetEl?.value || "r_game").trim() || "r_game",
    bucketCdnMap,
    dev: !!cdnDevEl?.checked
  };
}

async function saveCdnSettings() {
  let cdn;
  try {
    cdn = getCdnSettings();
  } catch (e) {
    throw new Error(e?.message || String(e));
  }
  await chrome.storage.local.set({ [STORAGE_CDN_SETTINGS]: cdn });
  return cdn;
}

async function loadCdnSettings() {
  const stored = await chrome.storage.local.get(STORAGE_CDN_SETTINGS);
  const cdn = stored[STORAGE_CDN_SETTINGS] || {};
  if (cdnBucketEl && cdn.bucket) cdnBucketEl.value = cdn.bucket;
  if (cdnGcKeyEl && isGcKeyConfigured(cdn.gcKey)) {
    cdnGcKeyEl.value = formatGcKeyForDisplay(cdn.gcKey);
  }
  if (cdnBucketTargetEl) {
    cdnBucketTargetEl.value = cdn.bucketTarget || "r_game";
  }
  if (cdnDevEl) cdnDevEl.checked = !!cdn.dev;
  if (cdnBucketCdnMapEl && cdn.bucketCdnMap) {
    cdnBucketCdnMapEl.value = formatBucketCdnMapForDisplay(cdn.bucketCdnMap);
  }
}

function applyCdnSettingsToForm(cdn) {
  if (!cdn || typeof cdn !== "object") return;
  if (cdnBucketEl) cdnBucketEl.value = cdn.bucket || "";
  if (cdnGcKeyEl && isGcKeyConfigured(cdn.gcKey)) {
    cdnGcKeyEl.value = formatGcKeyForDisplay(cdn.gcKey);
  }
  if (cdnBucketTargetEl) {
    cdnBucketTargetEl.value = cdn.bucketTarget || "r_game";
  }
  if (cdnDevEl) cdnDevEl.checked = !!cdn.dev;
  if (cdnBucketCdnMapEl && cdn.bucketCdnMap) {
    cdnBucketCdnMapEl.value = formatBucketCdnMapForDisplay(cdn.bucketCdnMap);
  }
}

function exportCdnSettingsToFile() {
  const payload = {
    version: CDN_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    ...getCdnSettings()
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: "application/json"
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `fix-game-resources-cdn-${Date.now()}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showStatus("CDN 配置已导出。", "ok");
  setTimeout(hideStatus, 2000);
}

async function importCdnSettingsFromObject(data) {
  if (!data || typeof data !== "object") {
    throw new Error("无效的配置文件");
  }
  applyCdnSettingsToForm(data);
  await saveCdnSettings();
  showStatus("CDN 配置已导入并保存。", "ok");
  setTimeout(hideStatus, 2500);
}

function resetCdnUploadPanel() {
  if (cdnUploadPanelEl) cdnUploadPanelEl.style.display = "none";
  if (uploadProgressFillEl) uploadProgressFillEl.style.width = "0%";
  if (uploadProgressTextEl) uploadProgressTextEl.textContent = "";
  if (uploadEntryRowEl) uploadEntryRowEl.style.display = "none";
  if (uploadEntryUrlEl) uploadEntryUrlEl.value = "";
}

function showCdnUploadPanel(title) {
  activateTab("library");
  if (cdnUploadPanelEl) cdnUploadPanelEl.style.display = "block";
  if (cdnUploadPanelTitleEl) cdnUploadPanelTitleEl.textContent = title || "CDN 上传";
  if (uploadProgressFillEl) uploadProgressFillEl.style.width = "0%";
  if (uploadProgressTextEl) uploadProgressTextEl.textContent = "准备上传…";
  if (uploadEntryRowEl) uploadEntryRowEl.style.display = "none";
  if (uploadEntryUrlEl) uploadEntryUrlEl.value = "";
}

function updateCdnUploadProgress(st) {
  const total = Number(st?.total) || 0;
  const current = Number(st?.current) || 0;
  const pct =
    total > 0
      ? Math.min(100, Math.round((current / total) * 100))
      : st?.status === "pending" || st?.phase === "queued"
        ? 0
        : st?.status === "running"
          ? 5
          : 0;
  if (uploadProgressFillEl) uploadProgressFillEl.style.width = `${pct}%`;

  const name = st?.title || st?.folder || "";
  const fileLine = st?.currentFile ? `\n当前: ${st.currentFile}` : "";
  let phaseLine = "";
  if (st?.status === "pending" || st?.phase === "queued") {
    phaseLine = "\n排队中…";
  } else if (st?.phase === "starting") {
    phaseLine = "\n正在启动上传…";
  } else if (total === 0 && st?.status === "running") {
    phaseLine = "\n扫描文件…";
  }
  if (uploadProgressTextEl) {
    uploadProgressTextEl.textContent =
      `${name}\n进度 ${current}/${total} · 成功 ${st?.success ?? 0} · 失败 ${st?.failed ?? 0}${phaseLine}${fileLine}`;
  }

  if (st?.entryUrl && uploadEntryUrlEl && uploadEntryRowEl) {
    uploadEntryUrlEl.value = st.entryUrl;
    uploadEntryRowEl.style.display = "flex";
  }
}

async function saveSinkSettings() {
  const sink = getSinkSettings();
  await chrome.storage.local.set({ [SINK_SETTINGS_KEY]: sink });
  return sink;
}

async function loadSinkSettings() {
  const stored = await chrome.storage.local.get(SINK_SETTINGS_KEY);
  const sink = stored[SINK_SETTINGS_KEY] || {};
  if (useLocalSinkEl) useLocalSinkEl.checked = sink.enabled !== false;
  if (sinkServerUrlEl) sinkServerUrlEl.value = sink.serverUrl || DEFAULT_SERVER_URL;
  if (sinkOutputRootEl && sink.outputRoot) sinkOutputRootEl.value = sink.outputRoot;
  void refreshGlobalStatusBar();
}

function applySettingsToForm(settings) {
  if (!settings) return;
  domainEl.value =
    normalizeGameDomainUrl(settings.domain || "") || settings.domain || "";
  gameNameEl.value = settings.gameName || "";
}

async function loadSettings() {
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_SETTINGS" });
    if (res?.ok && res.settings) {
      applySettingsToForm(res.settings);
    }
  } catch (e) {
    console.warn("loadSettings", e);
  }
}

async function saveAllSettings() {
  const rawDomain = domainEl.value.trim();
  const domain = normalizeGameDomainUrl(rawDomain) || rawDomain;
  const gameName = gameNameEl.value.trim();
  await saveSinkSettings();
  const res = await chrome.runtime.sendMessage({
    type: "SAVE_SETTINGS",
    domain,
    gameName
  });
  return res;
}

async function suggestFromTab() {
  const tab = await getActiveTab();
  if (!tab?.url) return;
  const name = parseGameNameFromUrl(tab.url);
  if (name && !gameNameEl.value.trim()) {
    gameNameEl.value = name;
    gameNameEl.placeholder = "当前页: " + name;
  }
}

async function syncFromCurrentPage(force = true) {
  const tab = await getActiveTab();
  if (!tab?.id || !tab.url?.startsWith("http")) {
    throw new Error(OPENER_TAB_HINT);
  }
  const res = await chrome.runtime.sendMessage({
    type: "SYNC_FROM_PAGE",
    tabId: tab.id,
    pageUrl: tab.url,
    force
  });
  if (!res?.ok) throw new Error(res?.error || "同步失败");
  if (res.settings) applySettingsToForm(res.settings);
  return res;
}

async function importFromManifest() {
  try {
    const res = await syncFromCurrentPage(true);
    showStatus(
      `已从 manifest 同步\nCDN: ${domainEl.value.slice(0, 72)}${domainEl.value.length > 72 ? "…" : ""}\n游戏: ${gameNameEl.value}`,
      "ok"
    );
    return res;
  } catch (e) {
    showStatus("读取 manifest 失败: " + (e.message || e), "error");
  }
}

async function load404List() {
  const tab = await getActiveTab();
  if (!tab?.id) {
    list404El.innerHTML = `<div class="empty-list">${OPENER_TAB_HINT}</div>`;
    return;
  }
  currentTabId = tab.id;
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_404_LIST", tabId: tab.id });
    if (!res?.ok) {
      list404El.innerHTML = '<div class="empty-list">获取 404 列表失败。</div>';
      return;
    }
    current404List = res.list || [];
    if (res.pageUrl && !gameNameEl.value.trim()) {
      const suggested = parseGameNameFromUrl(res.pageUrl);
      if (suggested) gameNameEl.value = suggested;
    }
    render404List(current404List);
    renderFailedList(res.failed || []);
  } catch (e) {
    list404El.innerHTML =
      '<div class="empty-list">请求失败: ' + (e.message || e) + "</div>";
  }
}

async function loadListenStatus() {
  const tab = await getActiveTab();
  if (!tab?.id) return;
  try {
    const res = await chrome.runtime.sendMessage({ type: "GET_LISTEN_STATUS" });
    if (res?.ok) {
      isListening = res.listeningTabId === tab.id;
      if (res.settings) applySettingsToForm(res.settings);
      updateListenButton();
    }
  } catch {}
}

function updateListenButton() {
  if (isListening) {
    toggleListenBtn.textContent = "停止监听";
    toggleListenBtn.classList.add("secondary");
  } else {
    toggleListenBtn.textContent = "开始监听";
    toggleListenBtn.classList.remove("secondary");
  }
}

function render404List(list) {
  if (!list.length) {
    list404El.innerHTML =
      '<div class="empty-list">暂无 404。开始监听后刷新游戏页，404 将自动补全到本地目录。</div>';
    return;
  }
  list404El.innerHTML = list
    .map(
      (item) =>
        '<div class="list-item">' +
        '<div class="path">' +
        escapeHtml(item.relativePath) +
        "</div>" +
        '<div class="url">' +
        escapeHtml(item.url) +
        "</div>" +
        "</div>"
    )
    .join("");
}

function renderFailedList(failed) {
  if (!failed?.length) {
    failedSection.style.display = "none";
    return;
  }
  failedSection.style.display = "block";
  failedListEl.innerHTML = failed
    .map(
      (item) =>
        '<div class="list-item">' +
        '<div class="path">' +
        escapeHtml(item.relativePath) +
        "</div>" +
        '<div class="url">' +
        escapeHtml(item.url) +
        "</div>" +
        '<div class="error">' +
        escapeHtml(item.error || "") +
        "</div>" +
        "</div>"
    )
    .join("");
}

function localGameUnavailableHint(game) {
  const reason = game?.unavailableReason || "";
  if (reason === "missing_cg_sdk_stub") {
    return "未就绪（缺少 crazygames-sdk-stub.js，请在下载器里重新生成 HTML）";
  }
  return "不可用（缺少 index.html）";
}

function escapeHtml(s) {
  if (s == null) return "";
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

saveSettingsBtn.addEventListener("click", async () => {
  try {
    const res = await saveAllSettings();
    if (res?.ok) {
      showStatus("设置已保存（含本地服务配置）。", "ok");
      setTimeout(hideStatus, 2000);
    } else {
      showStatus(res?.error || "保存失败", "error");
    }
  } catch (e) {
    showStatus("保存失败: " + (e?.message || e), "error");
  }
});

toggleListenBtn.addEventListener("click", async () => {
  const tab = await getActiveTab();
  if (!tab?.id) {
    showStatus(OPENER_TAB_HINT, "error");
    return;
  }
  const tabUrl = (tab.url || "").trim();
  if (!tabUrl.startsWith("http://") && !tabUrl.startsWith("https://")) {
    showStatus(OPENER_TAB_HINT, "error");
    return;
  }

  if (isListening) {
    try {
      const res = await chrome.runtime.sendMessage({ type: "STOP_LISTEN" });
      if (res?.ok) {
        isListening = false;
        updateListenButton();
        showStatus("已停止监听。", "ok");
        setTimeout(hideStatus, 1500);
      } else {
        showStatus(res?.error || "停止失败", "error");
      }
    } catch (e) {
      showStatus("停止失败: " + (e?.message || e), "error");
    }
    return;
  }

  const sinkSettings = getSinkSettings();
  if (sinkSettings.enabled && !sinkSettings.outputRoot) {
    showStatus("请填写「输出根目录」。", "error");
    return;
  }

  await saveAllSettings();
  toggleListenBtn.disabled = true;
  try {
    const res = await chrome.runtime.sendMessage({
      type: "START_LISTEN",
      tabId: tab.id,
      sinkSettings
    });
    if (res?.ok) {
      isListening = true;
      if (res.settings) applySettingsToForm(res.settings);
      updateListenButton();
      const mode = res.sinkMode === "local-server" ? "本地服务" : "Chrome 下载";
      const gameLine = res.settings?.gameName ? `\n游戏: ${res.settings.gameName}` : "";
      const cdnLine = res.settings?.domain
        ? `\nCDN: ${String(res.settings.domain).slice(0, 72)}`
        : "";
      showStatus(
        `已开始监听（${mode}）${gameLine}${cdnLine}\n切换游戏页 URL 时会自动更新配置。`,
        "ok"
      );
      setTimeout(hideStatus, 3500);
    } else {
      showStatus(res?.error || "开始监听失败", "error");
    }
  } catch (e) {
    const msg = e?.message || String(e);
    showStatus(
      msg.includes("Receiving end") || msg.includes("establish connection")
        ? "后台未就绪，请重新加载扩展。"
        : "开始失败: " + msg,
      "error"
    );
  }
  toggleListenBtn.disabled = false;
});

clear404Btn.addEventListener("click", async () => {
  if (!currentTabId) return;
  try {
    const res = await chrome.runtime.sendMessage({
      type: "CLEAR_404_LIST",
      tabId: currentTabId
    });
    if (res?.ok) {
      current404List = [];
      render404List([]);
      renderFailedList([]);
      showStatus("已清空 404 列表。", "ok");
      setTimeout(hideStatus, 1500);
    } else {
      showStatus(res?.error || "清空失败", "error");
    }
  } catch (e) {
    showStatus("清空失败: " + (e.message || e), "error");
  }
});

async function probeLocalServer() {
  const sink = getSinkSettings();
  await saveSinkSettings();
  if (!sink.enabled) {
    return { ok: true, mode: "chrome-downloads", message: "已关闭本地服务" };
  }
  const base = sink.serverUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/health`, { method: "GET" });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    throw new Error(data?.error || `HTTP ${res.status}`);
  }
  if (!data?.ok) {
    throw new Error("服务返回异常");
  }
  if (!sink.outputRoot) {
    return {
      ok: true,
      mode: "local-server",
      message: `服务正常（${base}），请填写「输出根目录」后开始监听`
    };
  }
  return {
    ok: true,
    mode: "local-server",
    message: `服务正常\n${base}\n输出: ${sink.outputRoot}`
  };
}

if (testSinkBtn) {
  testSinkBtn.addEventListener("click", async () => {
    testSinkBtn.disabled = true;
    testSinkBtn.textContent = "检测中...";
    try {
      const result = await probeLocalServer();
      showStatus(result.message || "本地服务正常", "ok");
    } catch (e) {
      const msg = e?.message || String(e);
      let hint = "请确认已执行: npm run cg-server";
      if (msg.includes("Failed to fetch") || msg.includes("NetworkError")) {
        hint += `\n并确认服务地址为 ${sinkServerUrlEl?.value || DEFAULT_SERVER_URL}`;
      }
      showStatus(`本地服务不可用: ${msg}\n${hint}`, "error");
    } finally {
      testSinkBtn.disabled = false;
      testSinkBtn.textContent = "检测服务";
    }
  });
}

if (importManifestBtn) {
  importManifestBtn.addEventListener("click", () => void importFromManifest());
}

function getStaticServerPort() {
  const n = Number(staticServerPortEl?.value);
  if (Number.isInteger(n) && n >= 1024 && n <= 65535) return n;
  return 8090;
}

async function loadStaticServerPort() {
  const stored = await chrome.storage.local.get(STORAGE_STATIC_SERVER);
  const port = stored[STORAGE_STATIC_SERVER]?.port;
  if (staticServerPortEl && port) {
    staticServerPortEl.value = String(port);
  }
}

async function saveStaticServerPort() {
  await chrome.storage.local.set({
    [STORAGE_STATIC_SERVER]: { port: getStaticServerPort() }
  });
}

function updateStaticServerButtons(running) {
  if (startStaticServerBtn) startStaticServerBtn.disabled = !!running;
  if (stopStaticServerBtn) stopStaticServerBtn.disabled = !running;
  if (staticServerPortEl) staticServerPortEl.disabled = !!running;
}

function renderStaticServerInfo(st) {
  if (!staticServerInfoEl) return;
  const running = !!st?.running;
  lastStaticServerState = st || { running: false };
  void refreshGlobalStatusBar();
  updateStaticServerButtons(running);
  staticServerInfoEl.classList.toggle("running", running);

  if (!running) {
    const lines = ["状态: 未运行"];
    if (st?.lastError) lines.push(`错误: ${st.lastError}`);
    if (st?.log?.length) lines.push("", ...st.log.slice(-8));
    else lines.push("", "填写输出根目录后点击「启动服务」");
    staticServerInfoEl.textContent = lines.join("\n");
    return;
  }

  const lines = [
    "状态: 运行中",
    `PID: ${st.pid ?? "-"}`,
    `目录: ${st.outputRoot ?? "-"}`,
    `访问: ${st.url ?? "-"}`
  ];
  if (st.startedAt) {
    lines.push(`启动: ${new Date(st.startedAt).toLocaleString()}`);
  }
  if (st.log?.length) lines.push("", ...st.log.slice(-10));
  staticServerInfoEl.textContent = lines.join("\n");
}

async function refreshStaticServerStatus() {
  const sink = getSinkSettings();
  if (!sink.enabled) {
    renderStaticServerInfo({ running: false, lastError: "未启用本地服务" });
    return;
  }
  try {
    const res = await chrome.runtime.sendMessage({
      type: "GET_STATIC_SERVER_STATUS",
      sinkSettings: sink
    });
    if (!res?.ok) throw new Error(res.error || "获取状态失败");
    if (res.port && staticServerPortEl) {
      staticServerPortEl.value = String(res.port);
    }
    renderStaticServerInfo(res);
  } catch (e) {
    renderStaticServerInfo({
      running: false,
      lastError: e?.message || String(e)
    });
  }
}

async function startStaticServerFromPopup() {
  await saveSinkSettings();
  await saveStaticServerPort();
  const sink = getSinkSettings();
  if (!sink.enabled) {
    showStatus("请先启用本地服务", "error");
    return;
  }
  if (!sink.outputRoot) {
    showStatus("请填写输出根目录", "error");
    return;
  }
  const port = getStaticServerPort();
  if (startStaticServerBtn) {
    startStaticServerBtn.disabled = true;
    startStaticServerBtn.textContent = "启动中…";
  }
  try {
    const res = await chrome.runtime.sendMessage({
      type: "START_STATIC_SERVER",
      sinkSettings: sink,
      outputRoot: sink.outputRoot,
      port
    });
    if (!res?.ok) throw new Error(res.error || "启动失败");
    renderStaticServerInfo(res);
    showStatus(`预览服务已启动\n${res.url || ""}`, "ok");
    setTimeout(hideStatus, 3500);
  } catch (e) {
    renderStaticServerInfo({ running: false, lastError: e?.message || String(e) });
    showStatus(`启动失败: ${e?.message || e}`, "error");
  } finally {
    if (startStaticServerBtn) {
      startStaticServerBtn.textContent = "启动服务";
    }
    await refreshStaticServerStatus();
  }
}

async function stopStaticServerFromPopup() {
  const sink = getSinkSettings();
  if (stopStaticServerBtn) {
    stopStaticServerBtn.disabled = true;
    stopStaticServerBtn.textContent = "停止中…";
  }
  try {
    const res = await chrome.runtime.sendMessage({
      type: "STOP_STATIC_SERVER",
      sinkSettings: sink
    });
    if (!res?.ok) throw new Error(res.error || "停止失败");
    renderStaticServerInfo(res);
    showStatus("预览服务已停止。", "ok");
    setTimeout(hideStatus, 2000);
  } catch (e) {
    showStatus(`停止失败: ${e?.message || e}`, "error");
    await refreshStaticServerStatus();
  } finally {
    if (stopStaticServerBtn) {
      stopStaticServerBtn.textContent = "停止服务";
    }
  }
}

if (startStaticServerBtn) {
  startStaticServerBtn.addEventListener("click", () => void startStaticServerFromPopup());
}
if (stopStaticServerBtn) {
  stopStaticServerBtn.addEventListener("click", () => void stopStaticServerFromPopup());
}
if (refreshStaticServerBtn) {
  refreshStaticServerBtn.addEventListener("click", () => void refreshStaticServerStatus());
}
if (staticServerPortEl) {
  staticServerPortEl.addEventListener("blur", () => void saveStaticServerPort());
}

function closeLocalGameMenu() {
  if (activeLocalGameMenu?.card) {
    activeLocalGameMenu.card.classList.remove("menu-open");
  }
  activeLocalGameMenu = null;
  if (localGameMenuEl) {
    localGameMenuEl.classList.remove("visible");
    localGameMenuEl.hidden = true;
  }
}

function openLocalGameMenu(card, folder, title, category = "") {
  if (!localGameMenuEl || !card || !folder) return;

  if (activeLocalGameMenu?.card === card && localGameMenuEl.classList.contains("visible")) {
    closeLocalGameMenu();
    return;
  }

  closeLocalGameMenu();
  activeLocalGameMenu = {
    folder,
    title: title || folder,
    card,
    category: String(category || "").trim()
  };

  const rect = card.getBoundingClientRect();
  const menuWidth = 160;
  const menuHeight = 112;
  let left = rect.left;
  let top = rect.bottom + 4;
  if (left + menuWidth > window.innerWidth - 8) {
    left = Math.max(8, window.innerWidth - menuWidth - 8);
  }
  if (top + menuHeight > window.innerHeight - 8) {
    top = Math.max(8, rect.top - menuHeight - 4);
  }

  localGameMenuEl.style.left = `${left}px`;
  localGameMenuEl.style.top = `${top}px`;
  localGameMenuEl.hidden = false;
  localGameMenuEl.classList.add("visible");
  card.classList.add("menu-open");

  // 仅当游戏已有分类时同步下拉；未分类时保留用户选的「预设分类」，避免点头像后被清空
  if (gameCategorySelectEl && activeLocalGameMenu.category) {
    const gameCat = activeLocalGameMenu.category;
    if ([...gameCategorySelectEl.options].some((o) => o.value === gameCat)) {
      gameCategorySelectEl.value = gameCat;
    }
  }
}

function bindLocalGameMenuActions() {
  if (!localGameMenuEl) return;
  localGameMenuEl.querySelectorAll(".local-game-menu-item").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const action = btn.getAttribute("data-action");
      const ctx = activeLocalGameMenu;
      closeLocalGameMenu();
      if (!ctx?.folder) return;

      if (action === "preview") {
        void openLocalGameInCurrentTab(lastLocalGamesOutputRoot, ctx.folder);
        return;
      }
      if (action === "upload") {
        void uploadLocalGameToCdn(
          lastLocalGamesOutputRoot,
          ctx.folder,
          ctx.title,
          ctx.card
        );
        return;
      }
      if (action === "category") {
        void setGameCategoryFromMenu(ctx);
      }
    });
  });
}

async function setGameCategoryFromMenu(ctx) {
  const next = (gameCategorySelectEl?.value || "").trim();

  try {
    await saveSinkSettings();
    const sink = getSinkSettings();
    const res = await chrome.runtime.sendMessage({
      type: "SET_GAME_CATEGORY",
      sinkSettings: sink,
      outputRoot: lastLocalGamesOutputRoot,
      folder: ctx.folder,
      category: next.trim()
    });
    if (!res?.ok) throw new Error(res.error || "设置分类失败");
    showStatus(
      next.trim()
        ? `已设置分类: ${ctx.title} → ${next.trim()}`
        : `已清除「${ctx.title}」的分类`,
      "ok"
    );
    setTimeout(hideStatus, 2500);
    await loadLocalGames({ silent: true });
  } catch (e) {
    showStatus(`设置分类失败: ${e?.message || e}`, "error");
  }
}

function refreshCategoryFilterOptions(localCategories = []) {
  if (!gameCategoryFilterEl || !globalThis.RabigameCategories) return;
  RabigameCategories.fillFilter(
    gameCategoryFilterEl,
    rabigameCategoryList,
    localCategories
  );
}

async function loadRabigameCategories(options = {}) {
  const RC = globalThis.RabigameCategories;
  if (!RC) return;
  try {
    if (options.force) RC.clearCache();
    rabigameCategoryList = await RC.fetch();
    RC.fillSelect(gameCategorySelectEl, rabigameCategoryList, {
      includeEmpty: true,
      emptyLabel: "（清除分类）"
    });
    refreshCategoryFilterOptions(lastLocalGamesResult?.categories || []);
    if (categoryApiHintEl) {
      categoryApiHintEl.style.display = "none";
      categoryApiHintEl.textContent = "";
    }
  } catch (e) {
    rabigameCategoryList = [];
    if (categoryApiHintEl) {
      categoryApiHintEl.style.display = "block";
      categoryApiHintEl.textContent = `无法加载 Rabigame 分类: ${e?.message || e}`;
    }
  }
}

function getFilteredLocalGames(games) {
  const filter = gameCategoryFilterEl?.value || "all";
  if (filter === "all") return games;
  if (filter === "uncategorized") {
    return games.filter((g) => !String(g.category || "").trim());
  }
  return games.filter((g) => String(g.category || "").trim() === filter);
}

function renderLocalGamesGrid(games) {
  if (!localGamesGridEl) return;

  if (games.length === 0) {
    localGamesGridEl.style.display = "grid";
    localGamesGridEl.innerHTML =
      '<div class="local-games-empty" style="grid-column:1/-1">当前筛选下没有游戏</div>';
    return;
  }

  const sorted = [...games].sort((a, b) => {
    if (a.available === b.available) {
      return String(a.title || a.folder).localeCompare(
        String(b.title || b.folder),
        undefined,
        { sensitivity: "base" }
      );
    }
    return a.available ? -1 : 1;
  });

  localGamesGridEl.innerHTML = sorted
    .map((game) => {
      const title = escapeHtml(game.title || game.folder);
      const category = String(game.category || "").trim();
      const available = !!game.available;
      const cardClass = available
        ? "local-game-card"
        : "local-game-card unavailable";
      const lockOverlay = available
        ? ""
        : '<span class="local-game-card__lock" aria-hidden="true">🔒</span>';
      const iconInner = game.iconUrl
        ? `<img src="${escapeHtml(game.iconUrl)}" alt="${title}" loading="lazy" />`
        : `<div class="local-game-card__placeholder" style="width:68px;height:68px;border-radius:10px;background:#e5e7eb"></div>`;
      const categoryBadge = category
        ? `<span class="local-game-card__category">${escapeHtml(category)}</span>`
        : "";
      const hint = available
        ? `${title}${category ? `\n分类: ${category}` : ""}\n点击打开菜单`
        : `${title}\n${localGameUnavailableHint(game)}`;
      return `<button type="button" class="${cardClass}" title="${hint}"><div class="local-game-card__icon-wrap">${iconInner}${lockOverlay}</div><span class="local-game-card__title">${title}</span>${categoryBadge}</button>`;
    })
    .join("");

  localGamesGridEl.querySelectorAll(".local-game-card").forEach((card, index) => {
    const game = sorted[index];
    const folder = game?.folder || "";
    const title = game?.title || game?.folder || "";
    const category = String(game?.category || "").trim();
    const available = !!game?.available;
    card.dataset.folder = folder;
    card.dataset.title = title;
    card.dataset.category = category;
    card.dataset.available = available ? "1" : "0";
    card.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (!folder) return;
      if (!available) {
        showStatus(`「${title}」${localGameUnavailableHint(game)}`, "error");
        setTimeout(hideStatus, 2800);
        return;
      }
      openLocalGameMenu(card, folder, title, category);
    });
  });
}

function applyLocalGamesView() {
  if (!lastLocalGamesResult) return;
  const all = lastLocalGamesResult.games || [];
  const filtered = getFilteredLocalGames(all);
  const availableCount = all.filter((g) => g.available).length;
  const filterLabel =
    gameCategoryFilterEl?.value === "all"
      ? ""
      : gameCategoryFilterEl?.value === "uncategorized"
        ? " · 筛选: 未分类"
        : ` · 筛选: ${gameCategoryFilterEl?.value || ""}`;

  if (localGamesSummaryEl) {
    localGamesSummaryEl.style.display = "block";
    localGamesSummaryEl.textContent = `共 ${all.length} 个游戏，${availableCount} 个可用，显示 ${filtered.length} 个${filterLabel}（${lastLocalGamesResult.outputRoot || ""}）`;
  }
  renderLocalGamesGrid(filtered);
}

function renderLocalGames(result) {
  const games = result?.games || [];
  if (!localGamesGridEl || !localGamesEmptyEl) return;
  lastLocalGamesOutputRoot = result?.outputRoot || "";
  lastLocalGamesResult = result;

  if (games.length === 0) {
    closeLocalGameMenu();
    if (localGamesSummaryEl) localGamesSummaryEl.style.display = "none";
    localGamesGridEl.style.display = "none";
    localGamesGridEl.innerHTML = "";
    localGamesEmptyEl.style.display = "block";
    localGamesEmptyEl.textContent = `输出目录暂无游戏文件夹（${result?.outputRoot || ""}）`;
    return;
  }

  refreshCategoryFilterOptions(result.categories || []);
  localGamesEmptyEl.style.display = "none";
  localGamesGridEl.style.display = "grid";
  closeLocalGameMenu();
  applyLocalGamesView();
}

document.body.addEventListener(
  "click",
  (ev) => {
    if (!localGameMenuEl?.classList.contains("visible")) return;
    const t = ev.target;
    if (t instanceof Node && localGameMenuEl.contains(t)) return;
    if (t instanceof Element && t.closest(".local-game-card")) return;
    closeLocalGameMenu();
  },
  true
);

async function pollCdnUploadJob(jobId, sinkSettings) {
  const deadline = Date.now() + 30 * 60 * 1000;
  while (true) {
    if (Date.now() > deadline) {
      throw new Error("上传超时（30 分钟），请查看 cg-server 终端日志");
    }
    const st = await chrome.runtime.sendMessage({
      type: "GET_CDN_UPLOAD_STATUS",
      jobId,
      sinkSettings
    });
    if (!st?.ok && st?.error) throw new Error(st.error);
    if (st?.error && st.status === "error") {
      updateCdnUploadProgress(st);
      return st;
    }
    updateCdnUploadProgress(st);
    if (st.status === "done" || st.status === "error") return st;
    await new Promise((r) => setTimeout(r, 450));
  }
}

async function uploadLocalGameToCdn(outputRoot, folder, title, cardEl) {
  const name = title || folder;
  if (
    !confirm(
      `上传「${name}」到 CDN？\n\n本地: ${outputRoot}/${folder}`
    )
  ) {
    return;
  }

  if (cardEl) {
    cardEl.disabled = true;
    cardEl.classList.add("uploading");
  }
  showCdnUploadPanel(`上传: ${name}`);
  showStatus(`正在上传 ${name}…`, "info");

  try {
    await saveSinkSettings();
    await saveCdnSettings();
    const sink = getSinkSettings();
    const cdnSettings = getCdnSettings();
    if (!cdnSettings.bucket || !isGcKeyConfigured(cdnSettings.gcKey)) {
      throw new Error("请先在「CDN 上传」中填写 BUCKET 与 GC_KEY 并保存");
    }

    const start = await chrome.runtime.sendMessage({
      type: "START_CDN_UPLOAD",
      sinkSettings: sink,
      cdnSettings,
      outputRoot,
      relPrefix: folder,
      title: name
    });
    if (!start?.ok) throw new Error(start.error || "无法启动上传");
    if (!start.jobId) throw new Error("未获取到上传任务 ID");

    const res = await pollCdnUploadJob(start.jobId, sink);
    if (res.status === "error") {
      throw new Error(res.error || `上传失败（${res.failed ?? 0} 个文件）`);
    }

    updateCdnUploadProgress(res);
    const entry = res.entryUrl ? `\n入口: ${res.entryUrl}` : "";
    showStatus(
      `上传完成: ${name}\n成功 ${res.success ?? "?"}/${res.total ?? "?"}${entry}${
        res.entryUrl ? "\n已写入 meta.json → cdnEntryUrl" : ""
      }`,
      (res.failed || 0) > 0 ? "error" : "ok"
    );
    void loadLocalGames({ silent: true });
  } catch (e) {
    let msg = e?.message || String(e);
    if (msg.includes("No module named") || msg.includes("google.cloud")) {
      msg += "\n请安装: npm run upload:cdn:deps";
    }
    if (msg.includes("未找到 Python")) {
      msg += "\n可设置环境变量 CG_PYTHON=python 后重启 cg-server";
    }
    if (msg.includes("BUCKET") || msg.includes("GC_KEY")) {
      msg += "\n请在弹窗「CDN 上传」中填写 BUCKET、GC_KEY 并保存";
    }
    showStatus(`上传失败: ${msg}`, "error");
    if (uploadProgressTextEl) {
      uploadProgressTextEl.textContent = `上传失败: ${msg}`;
    }
  } finally {
    if (cardEl) {
      cardEl.disabled = false;
      cardEl.classList.remove("uploading");
    }
  }
}

function startLocalGamesPolling() {
  stopLocalGamesPolling();
  localGamesPollTimer = setInterval(() => {
    if (!useLocalSinkEl?.checked) return;
    if (!(sinkOutputRootEl?.value || "").trim()) return;
    void loadLocalGames({ silent: true });
  }, LOCAL_GAMES_POLL_MS);
}

function stopLocalGamesPolling() {
  if (localGamesPollTimer) {
    clearInterval(localGamesPollTimer);
    localGamesPollTimer = null;
  }
}

async function loadLocalGames(options = {}) {
  const silent = !!options.silent;
  if (localGamesLoadInFlight) return;
  localGamesLoadInFlight = true;

  if (!silent && loadLocalGamesBtn) {
    loadLocalGamesBtn.disabled = true;
    loadLocalGamesBtn.textContent = "读取中...";
  }
  if (!silent) {
    if (localGamesGridEl) localGamesGridEl.style.display = "none";
    if (localGamesSummaryEl) localGamesSummaryEl.style.display = "none";
  }

  try {
    await capturePreviewContext();
    await saveSinkSettings();
    const sink = getSinkSettings();
    if (!sink.enabled) {
      throw new Error("请先启用本地服务");
    }
    if (!sink.outputRoot) {
      throw new Error("请填写输出根目录");
    }

    const result = await chrome.runtime.sendMessage({
      type: "LIST_LOCAL_GAMES",
      sinkSettings: sink
    });
    if (!result?.ok) throw new Error(result.error || "读取失败");
    renderLocalGames(result);
    if (!silent) {
      showStatus(`已读取 ${result.count ?? result.games?.length ?? 0} 个本地游戏`, "ok");
      setTimeout(hideStatus, 2500);
    }
  } catch (e) {
    if (localGamesEmptyEl) {
      localGamesEmptyEl.style.display = "block";
      localGamesEmptyEl.textContent = e?.message || String(e);
    }
    if (!silent) {
      showStatus(`读取本地游戏失败: ${e?.message || e}`, "error");
    }
  } finally {
    localGamesLoadInFlight = false;
    if (!silent && loadLocalGamesBtn) {
      loadLocalGamesBtn.disabled = false;
      loadLocalGamesBtn.textContent = "读取本地游戏";
    }
  }
}

window.addEventListener("beforeunload", stopLocalGamesPolling);

if (gameCategoryFilterEl) {
  gameCategoryFilterEl.addEventListener("change", () => {
    void chrome.storage.local.set({
      [STORAGE_CATEGORY_FILTER]: { value: gameCategoryFilterEl.value }
    });
    applyLocalGamesView();
  });
}

if (loadLocalGamesBtn) {
  loadLocalGamesBtn.addEventListener("click", () => void loadLocalGames());
}

if (useLocalSinkEl) {
  useLocalSinkEl.addEventListener("change", () => {
    void saveSinkSettings().then(() => refreshGlobalStatusBar());
  });
}
if (sinkServerUrlEl) {
  sinkServerUrlEl.addEventListener("blur", () => {
    void saveSinkSettings().then(() => refreshGlobalStatusBar());
  });
}
if (sinkOutputRootEl) {
  sinkOutputRootEl.addEventListener("blur", () => {
    void saveSinkSettings().then(() => refreshGlobalStatusBar());
  });
}
if (saveCdnSettingsBtn) {
  saveCdnSettingsBtn.addEventListener("click", async () => {
    try {
      await saveCdnSettings();
      showStatus("CDN 配置已保存。", "ok");
      setTimeout(hideStatus, 2000);
    } catch (e) {
      showStatus("保存 CDN 配置失败: " + (e?.message || e), "error");
    }
  });
}

if (exportCdnSettingsBtn) {
  exportCdnSettingsBtn.addEventListener("click", () => {
    try {
      exportCdnSettingsToFile();
    } catch (e) {
      showStatus("导出失败: " + (e?.message || e), "error");
    }
  });
}

if (importCdnSettingsBtn && importCdnSettingsFileEl) {
  importCdnSettingsBtn.addEventListener("click", () => {
    importCdnSettingsFileEl.value = "";
    importCdnSettingsFileEl.click();
  });
  importCdnSettingsFileEl.addEventListener("change", async () => {
    const file = importCdnSettingsFileEl.files?.[0];
    if (!file) return;
    try {
      const text = await file.text();
      const data = JSON.parse(text);
      await importCdnSettingsFromObject(data);
    } catch (e) {
      showStatus("导入失败: " + (e?.message || e), "error");
    }
  });
}

if (copyUploadEntryBtn && uploadEntryUrlEl) {
  copyUploadEntryBtn.addEventListener("click", async () => {
    const url = uploadEntryUrlEl.value.trim();
    if (!url) return;
    try {
      await navigator.clipboard.writeText(url);
      showStatus("已复制游戏入口地址。", "ok");
      setTimeout(hideStatus, 1500);
    } catch {
      uploadEntryUrlEl.select();
      document.execCommand("copy");
      showStatus("已复制游戏入口地址。", "ok");
      setTimeout(hideStatus, 1500);
    }
  });
}
if (cdnBucketEl) cdnBucketEl.addEventListener("blur", () => void saveCdnSettings());
/* GC_KEY 在输入中途可能是不完整 JSON，仅通过「保存 CDN 配置」或上传前写入 */
if (cdnBucketTargetEl) cdnBucketTargetEl.addEventListener("blur", () => void saveCdnSettings());
if (cdnDevEl) cdnDevEl.addEventListener("change", () => void saveCdnSettings());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[STORAGE_SETTINGS]?.newValue) return;
  applySettingsToForm(changes[STORAGE_SETTINGS].newValue);
});

chrome.runtime.onMessage.addListener((message) => {
  if (message?.type !== "SETTINGS_AUTO_SYNCED") return;
  if (message.settings) applySettingsToForm(message.settings);
  if (message.changed && message.settings?.gameName) {
    showStatus(`已切换游戏，已从 manifest 同步: ${message.settings.gameName}`, "ok");
    setTimeout(hideStatus, 2500);
    void load404List();
  } else if (message.error) {
    showStatus("同步 manifest: " + message.error, "error");
    setTimeout(hideStatus, 3000);
  }
});

bindLocalGameMenuActions();
bindAppTabs();

void (async () => {
  const tabStored = await chrome.storage.local.get(STORAGE_ACTIVE_TAB);
  activateTab(tabStored[STORAGE_ACTIVE_TAB] || "listen", { skipStore: true });
  await loadSinkSettings();
  await loadRabigameCategories();
  await loadStaticServerPort();
  const catFilter = await chrome.storage.local.get(STORAGE_CATEGORY_FILTER);
  if (gameCategoryFilterEl && catFilter[STORAGE_CATEGORY_FILTER]?.value) {
    gameCategoryFilterEl.value = catFilter[STORAGE_CATEGORY_FILTER].value;
  }
  await loadCdnSettings();
  await loadSettings();
  await suggestFromTab();
  await loadListenStatus();
  await load404List();
  await refreshStaticServerStatus();
  await refreshGlobalStatusBar();
  if (useLocalSinkEl?.checked && (sinkOutputRootEl?.value || "").trim()) {
    void loadLocalGames({ silent: true });
    startLocalGamesPolling();
  }
})();
