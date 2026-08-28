/**
 * HTTP client for cg-dl-server（与 download-crazygames-game 共用 cgSinkSettings）
 */

export const SINK_SETTINGS_KEY = "cgSinkSettings";
export const DEFAULT_SERVER_URL = "http://127.0.0.1:22223";
const BATCH_SIZE = 40;
const FLUSH_MS = 200;

/** @type {{ enabled: boolean, serverUrl: string, outputRoot: string } | null} */
let settings = null;

/** @type {string | null} */
let sessionId = null;

/** @type {{ sourceUrl?: string, relPath: string, body?: string, encoding?: string, overwrite?: boolean }[]} */
let pendingBatch = [];

let flushTimer = null;
/** @type {Promise<{ results: object[] }>} */
let flushChain = Promise.resolve({ results: [] });

function mergeSinkSettings(saved = {}, overrides = {}) {
  const serverUrl = String(overrides.serverUrl ?? saved.serverUrl ?? DEFAULT_SERVER_URL)
    .trim()
    .replace(/\/+$/, "");
  return {
    enabled: overrides.enabled ?? saved.enabled ?? true,
    serverUrl: serverUrl || DEFAULT_SERVER_URL,
    outputRoot: String(overrides.outputRoot ?? saved.outputRoot ?? "").trim()
  };
}

export function isEnabled() {
  return !!settings?.enabled;
}

/** 是否配置为使用本地服务（读 storage，不依赖内存 settings 是否已 load） */
export async function isLocalSinkRequested() {
  const stored = await chrome.storage.local.get(SINK_SETTINGS_KEY);
  const saved = stored[SINK_SETTINGS_KEY] || {};
  if (saved.enabled === false) return false;
  await loadSettings();
  return settings?.enabled !== false;
}

function isSessionStaleError(e) {
  const m = String(e?.message || e);
  return (
    m.includes("session not found") ||
    m.includes("本地会话未建立") ||
    m.includes("本地服务 HTTP 404")
  );
}

async function refreshOutputRootFromServer() {
  const health = await healthCheck();
  const root = String(health.defaultOutputRoot || "").trim();
  if (root) settings.outputRoot = root;
  return root;
}

export async function loadSettings(overrides = {}) {
  const stored = await chrome.storage.local.get(SINK_SETTINGS_KEY);
  const saved = stored[SINK_SETTINGS_KEY] || {};
  settings = mergeSinkSettings(saved, overrides);
  if (settings.enabled && !settings.outputRoot) {
    try {
      await refreshOutputRootFromServer();
    } catch {
      /* 见 download-crazygames-game/local-sink.js */
    }
  }
  return settings;
}

export async function saveSettings(next) {
  settings = mergeSinkSettings(settings || {}, next || {});
  await chrome.storage.local.set({
    [SINK_SETTINGS_KEY]: {
      enabled: settings.enabled !== false,
      serverUrl: settings.serverUrl,
      outputRoot: settings.outputRoot
    }
  });
  return settings;
}

export function getSettings() {
  return settings;
}

export function getSessionId() {
  return sessionId;
}

async function api(path, options = {}) {
  const base = settings?.serverUrl || DEFAULT_SERVER_URL;
  const res = await fetch(`${base}${path}`, {
    method: options.method || "GET",
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    body: options.body != null ? JSON.stringify(options.body) : undefined
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }
  if (!res.ok) {
    const pathHint = options._apiPath || path;
    if (res.status === 404) {
      if (pathHint === "/api/output/list-game-dirs") {
        throw new Error(
          "本地服务缺少「列出游戏目录」接口，请重启 cg-dl-server（npm run cg-server）后再试"
        );
      }
      if (pathHint === "/api/output/list-games") {
        throw new Error(
          "本地服务缺少「列出本地游戏」接口，请重启 cg-dl-server（npm run cg-server）后再试"
        );
      }
      if (
        pathHint === "/api/cdn/upload-game" ||
        String(pathHint).startsWith("/api/cdn/upload-game/")
      ) {
        throw new Error(
          "本地服务缺少「CDN 上传」接口，请重启 cg-dl-server（npm run cg-server）后再试"
        );
      }
      if (String(pathHint).startsWith("/api/static-server")) {
        throw new Error(
          "本地服务缺少「静态预览服务」接口，请重启 cg-dl-server（npm run cg-server）后再试"
        );
      }
      if (pathHint === "/api/output/set-game-category") {
        throw new Error(
          "本地服务缺少「设置游戏分类」接口，请重启 cg-dl-server（npm run cg-server）后再试"
        );
      }
    }
    throw new Error(data?.error || `本地服务 HTTP ${res.status} (${pathHint})`);
  }
  return data;
}

export async function healthCheck() {
  const data = await api("/health");
  if (!data?.ok) throw new Error("本地服务未就绪");
  return data;
}

/** 列出输出根目录下的游戏及标题、头像、打开地址 */
export async function listLocalGames(outputRoot) {
  await loadSettings();
  const root = String(outputRoot || settings?.outputRoot || "").trim();
  if (!root) {
    throw new Error("请填写「输出根目录」");
  }
  return api("/api/output/list-games", {
    method: "POST",
    body: { outputRoot: root },
    _apiPath: "/api/output/list-games"
  });
}

function buildCdnUploadBody(opts = {}) {
  const outputRoot = String(opts.outputRoot || settings?.outputRoot || "").trim();
  const relPrefix = String(opts.relPrefix || "").trim();
  const bucket = String(opts.bucket || "").trim();
  const gcKey = opts.gcKey;
  const bucketTarget = String(opts.bucketTarget || "r_game").trim() || "r_game";
  if (!outputRoot) throw new Error("请填写「输出根目录」");
  if (!relPrefix) throw new Error("缺少游戏目录名");
  if (!bucket) throw new Error("请填写 CDN Bucket");
  const gcKeyMissing =
    gcKey == null ||
    (typeof gcKey === "string" && !gcKey.trim()) ||
    (typeof gcKey === "object" && !Object.keys(gcKey).length);
  if (gcKeyMissing) {
    throw new Error("请填写 GC_KEY（service account JSON 对象或本机 .json 路径）");
  }
  return {
    outputRoot,
    relPrefix,
    title: opts.title || relPrefix,
    bucket,
    gcKey,
    bucketTarget,
    bucketCdnMap: opts.bucketCdnMap,
    dev: !!opts.dev,
    dryRun: !!opts.dryRun,
    async: opts.async !== false
  };
}

/** 启动异步 CDN 上传，返回 jobId */
export async function startCdnUpload(opts = {}) {
  await loadSettings();
  const body = buildCdnUploadBody(opts);
  return api("/api/cdn/upload-game", {
    method: "POST",
    body,
    _apiPath: "/api/cdn/upload-game"
  });
}

/** 查询 CDN 上传任务状态 */
export async function getCdnUploadStatus(jobId) {
  await loadSettings();
  const id = String(jobId || "").trim();
  if (!id) throw new Error("缺少 jobId");
  return api(`/api/cdn/upload-game/${encodeURIComponent(id)}`, {
    _apiPath: "/api/cdn/upload-game"
  });
}

/** 上传并轮询直到完成；onProgress 每次状态更新时调用 */
export async function watchCdnUpload(opts = {}, onProgress) {
  const start = await startCdnUpload(opts);
  const jobId = start?.jobId;
  if (!jobId) throw new Error("未获取到上传任务 ID");

  const poll = async () => {
    const st = await getCdnUploadStatus(jobId);
    if (typeof onProgress === "function") onProgress(st);
    if (st.status === "done" || st.status === "error") return st;
    await new Promise((r) => setTimeout(r, 450));
    return poll();
  };
  return poll();
}

/** 读取游戏分类（来自 __info_assets__/meta.json） */
export async function getGameCategory(outputRoot, folder) {
  await loadSettings();
  const root = String(outputRoot || settings?.outputRoot || "").trim();
  const rel = String(folder || "").trim();
  if (!root) throw new Error("请填写「输出根目录」");
  if (!rel) throw new Error("缺少游戏目录名");
  return api("/api/output/get-game-category", {
    method: "POST",
    body: { outputRoot: root, folder: rel },
    _apiPath: "/api/output/get-game-category"
  });
}

/** 设置游戏分类（写入 __info_assets__/meta.json） */
export async function setGameCategory(outputRoot, folder, category) {
  await loadSettings();
  const root = String(outputRoot || settings?.outputRoot || "").trim();
  const rel = String(folder || "").trim();
  if (!root) throw new Error("请填写「输出根目录」");
  if (!rel) throw new Error("缺少游戏目录名");
  return api("/api/output/set-game-category", {
    method: "POST",
    body: {
      outputRoot: root,
      folder: rel,
      category: category == null ? "" : String(category)
    },
    _apiPath: "/api/output/set-game-category"
  });
}

/** 查询输出根目录静态 http.server 状态 */
export async function getStaticServerStatus() {
  await loadSettings();
  return api("/api/static-server/status", {
    _apiPath: "/api/static-server/status"
  });
}

/** 在输出根目录启动 python3 http.server */
export async function startStaticServer(opts = {}) {
  await loadSettings();
  const outputRoot = String(opts.outputRoot || settings?.outputRoot || "").trim();
  const port = Number(opts.port ?? 8090);
  if (!outputRoot) throw new Error("请填写「输出根目录」");
  return api("/api/static-server/start", {
    method: "POST",
    body: { outputRoot, port },
    _apiPath: "/api/static-server/start"
  });
}

/** 停止静态 http.server */
export async function stopStaticServer() {
  await loadSettings();
  return api("/api/static-server/stop", {
    method: "POST",
    body: {},
    _apiPath: "/api/static-server/stop"
  });
}

/** @deprecated 同步上传（阻塞至完成） */
export async function uploadGameToCdn(opts = {}) {
  await loadSettings();
  const body = buildCdnUploadBody({ ...opts, async: false });
  return api("/api/cdn/upload-game", {
    method: "POST",
    body,
    _apiPath: "/api/cdn/upload-game"
  });
}

export async function pingServer(overrides = {}) {
  await loadSettings(overrides);
  if (!settings.enabled) return { mode: "chrome-downloads" };
  const health = await healthCheck();
  return {
    mode: "local-server",
    serverUrl: settings.serverUrl,
    outputRoot: settings.outputRoot,
    ...health
  };
}

export async function ensureReady(overrides) {
  await loadSettings(overrides);
  if (!(await isLocalSinkRequested())) return { mode: "chrome-downloads" };
  if (!settings.outputRoot) {
    try {
      await refreshOutputRootFromServer();
    } catch {
      /* ignore */
    }
  }
  if (!settings.outputRoot) {
    throw new Error("请填写「输出根目录」");
  }
  await healthCheck();
  return {
    mode: "local-server",
    serverUrl: settings.serverUrl,
    outputRoot: settings.outputRoot
  };
}

/** 扩展侧：本地模式已开启则必须写输出目录，不静默回退 chrome.downloads */
export async function ensureLocalSinkReady(overrides = {}) {
  if (!(await isLocalSinkRequested())) {
    return { mode: "chrome-downloads" };
  }
  return ensureReady(overrides);
}

export async function startSession(opts) {
  if (!isEnabled()) return null;
  if (!settings.outputRoot) {
    throw new Error("请填写「输出根目录」");
  }
  const data = await api("/api/session/start", {
    method: "POST",
    body: {
      gameName: opts.gameName,
      outputRoot: settings.outputRoot,
      relPrefix: opts.relPrefix,
      pageUrl: opts.pageUrl,
      referer: opts.referer || opts.pageUrl,
      gameUrl: opts.gameUrl || ""
    }
  });
  sessionId = data.sessionId;
  return data;
}

export function clearSession() {
  sessionId = null;
  pendingBatch = [];
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  flushChain = Promise.resolve({ results: [] });
}

export async function ingestImmediate(item) {
  if (!isEnabled() || !sessionId) {
    throw new Error("本地会话未建立");
  }
  return api("/api/assets/ingest", {
    method: "POST",
    body: { sessionId, ...item }
  });
}

/**
 * session 失效（服务重启、download-crazygames-game finishSession 等）时自动重建并重试
 * @param {object} item
 * @param {object} sessionOpts startSession 参数
 */
export async function ingestWithSessionRecovery(item, sessionOpts) {
  if (!sessionOpts?.relPrefix) {
    throw new Error("ingestWithSessionRecovery: 缺少 sessionOpts");
  }
  if (!sessionId) {
    await startSession(sessionOpts);
  }
  try {
    return await ingestImmediate(item);
  } catch (e) {
    if (!isSessionStaleError(e)) throw e;
    clearSession();
    await startSession(sessionOpts);
    return ingestImmediate(item);
  }
}

export async function ingestBatch(items) {
  if (!isEnabled() || !sessionId) {
    throw new Error("本地会话未建立");
  }
  if (items.length === 0) return { results: [], stats: {} };
  return api("/api/assets/ingest/batch", {
    method: "POST",
    body: { sessionId, items }
  });
}

export function enqueueIngest(item) {
  pendingBatch.push(item);
  if (pendingBatch.length >= BATCH_SIZE) {
    void flushQueue();
  } else {
    scheduleFlush();
  }
}

function scheduleFlush() {
  if (flushTimer) return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushQueue();
  }, FLUSH_MS);
}

async function drainPending() {
  const allResults = [];
  while (pendingBatch.length > 0) {
    const batch = pendingBatch.splice(0, BATCH_SIZE);
    const data = await ingestBatch(batch);
    const results = data?.results;
    if (!Array.isArray(results)) continue;
    for (let i = 0; i < results.length; i++) {
      const item = batch[i];
      allResults.push({
        ...results[i],
        _sourceUrl: item?.sourceUrl || "",
        relPath: results[i]?.relPath ?? item?.relPath
      });
    }
  }
  return { results: allResults };
}

export function flushQueue() {
  flushChain = flushChain.then(() => drainPending());
  return flushChain;
}

export async function fileExists(relPath) {
  if (!isEnabled() || !sessionId) return false;
  const data = await api("/api/file/stat", {
    method: "POST",
    body: { sessionId, relPath }
  });
  return !!data?.exists;
}

export async function readText(relPath) {
  if (!isEnabled() || !sessionId) return null;
  const data = await api("/api/file/read", {
    method: "POST",
    body: { sessionId, relPath }
  });
  if (!data?.exists || data.content == null) return null;
  return String(data.content);
}

export async function saveText(relPath, text, { overwrite = true } = {}) {
  if (!isEnabled()) return null;
  return ingestImmediate({
    relPath,
    body: text,
    encoding: "utf8",
    overwrite
  });
}

export async function saveTextWithSessionRecovery(
  relPath,
  text,
  sessionOpts,
  { overwrite = true } = {}
) {
  await flushQueue();
  return ingestWithSessionRecovery(
    { relPath, body: text, encoding: "utf8", overwrite },
    sessionOpts
  );
}

export async function resumeSession(opts) {
  if (!isEnabled()) return null;
  if (sessionId) return { sessionId, resumed: false };
  if (!opts?.relPrefix) throw new Error("无法恢复本地会话：缺少 relPrefix");
  await loadSettings();
  const data = await startSession(opts);
  return { sessionId: data.sessionId, resumed: true };
}
