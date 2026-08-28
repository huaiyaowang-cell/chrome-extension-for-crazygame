#!/usr/bin/env node
/**
 * Local asset ingest server for download-crazygames-game.
 * Bind 127.0.0.1 only. Extension POSTs CDN URLs; server skips existing files.
 */

import http from "node:http";
import https from "node:https";
import fs from "node:fs/promises";
import path from "node:path";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import {
  uploadGameToCdn,
  startCdnUploadJob,
  getCdnUploadJob
} from "./cdn-upload.mjs";
import {
  getStaticServerStatus,
  startStaticServer,
  stopStaticServer
} from "./static-server.mjs";
import { patchGameMeta } from "./game-meta.mjs";

const PORT = Number(process.env.CG_DL_PORT || 22223);
const HOST = "127.0.0.1";
/** 与 `npm run cg-server` 启动时的工作目录一致（不追加 games） */
const DEFAULT_OUTPUT_ROOT =
  process.env.CG_DL_OUTPUT_ROOT || path.resolve(process.cwd());
const CONCURRENCY = Number(process.env.CG_DL_CONCURRENCY || 12);
const MIN_FILE_BYTES = Number(process.env.CG_DL_MIN_BYTES || 1);
// 大文件（Unity wasm 等）在慢速/VPN 网络下易中断，设较长的空闲超时并允许重试
const SOCKET_IDLE_MS = Number(process.env.CG_DL_SOCKET_IDLE_MS || 180000);
const DOWNLOAD_ATTEMPTS = Number(process.env.CG_DL_ATTEMPTS || 6);
const DOWNLOAD_RETRY_DELAY_MS = Number(process.env.CG_DL_RETRY_DELAY_MS || 1500);

/** @type {Map<string, Session>} */
const sessions = new Map();

/** @type {Map<string, DownloadJob>} */
const jobs = new Map();
let jobSeq = 0;

/** @type {DownloadJob[]} */
const jobQueue = [];
let activeDownloads = 0;

/** 同 session 同路径的并发下载合并为一次 */
/** @type {Map<string, Promise<object>>} */
const pathDownloadInflight = new Map();

/**
 * @typedef {object} Session
 * @property {string} sessionId
 * @property {string} gameName
 * @property {string} outputRoot
 * @property {string} relPrefix
 * @property {string} gameDir
 * @property {string} pageUrl
 * @property {string} referer
 * @property {string} gameUrl
 * @property {number} downloaded
 * @property {number} skipped
 * @property {number} failed
 */

const LOG_URL_MAX = Number(process.env.CG_DL_LOG_URL_MAX || 96);
const LOG_INGEST = process.env.CG_DL_LOG_INGEST !== "0";

function log(...args) {
  console.log(`[cg-dl-server]`, ...args);
}

function truncateUrl(url, max = LOG_URL_MAX) {
  if (!url) return "";
  const s = String(url);
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function formatBytes(n) {
  if (n == null || !Number.isFinite(n)) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * @param {Session} session
 * @param {string} sourceUrl
 * @param {string} absPath
 * @param {object} result
 */
function logIngestResult(session, sourceUrl, absPath, result) {
  if (!LOG_INGEST) return;
  const status = String(result.status || "?").toUpperCase();
  const rel = result.relPath || path.relative(session.gameDir, absPath);
  const size = formatBytes(result.bytes);
  const line = [
    status.padEnd(7),
    rel,
    "→",
    absPath,
    size ? `(${size})` : "",
    sourceUrl ? `<- ${truncateUrl(sourceUrl)}` : "[inline body]"
  ]
    .filter(Boolean)
    .join(" ");
  const extra = [];
  if (result.reason) extra.push(`reason=${result.reason}`);
  if (result.wrote) extra.push(`wrote=${result.wrote}`);
  if (result.error) extra.push(`error=${result.error}`);
  log(extra.length ? `${line} | ${extra.join(" ")}` : line);
}

function json(res, status, body) {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Access-Control-Allow-Origin": "*",
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(data)
  });
  res.end(data);
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function safeResolve(gameDir, relPath) {
  const normalized = String(relPath || "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  if (!normalized || normalized.includes("..")) {
    throw new Error("invalid relPath");
  }
  const abs = path.resolve(gameDir, normalized);
  const base = path.resolve(gameDir);
  if (abs !== base && !abs.startsWith(base + path.sep)) {
    throw new Error("path escape");
  }
  return { abs, relPath: normalized };
}

function normalizeRelPrefix(raw) {
  const rel = String(raw || "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!rel || rel.includes("..")) {
    throw new Error("invalid relPrefix");
  }
  return rel;
}

function inferGameNameFromRelPrefix(relPrefix) {
  const parts = String(relPrefix || "").split("/").filter(Boolean);
  return parts[parts.length - 1] || "crazygames-game";
}

const LOCAL_ICON_CANDIDATES = [
  "icon.webp",
  "icon.png",
  "og-image.webp",
  "preview.webp",
  "preview.mp4"
];

/** @returns {Promise<{ ready: boolean, reason: string }>} */
async function getGameEntryReadyState(gameDir) {
  const indexPath = path.join(gameDir, "index.html");
  try {
    const st = await fs.stat(indexPath);
    if (!st.isFile()) {
      return { ready: false, reason: "missing_index" };
    }
  } catch {
    return { ready: false, reason: "missing_index" };
  }

  let indexHtml = "";
  try {
    indexHtml = await fs.readFile(indexPath, "utf8");
  } catch {
    return { ready: false, reason: "missing_index" };
  }

  if (/crazygames-sdk-stub\.js/i.test(indexHtml)) {
    const stubPath = path.join(gameDir, "crazygames-sdk-stub.js");
    if (!(await fileExists(stubPath))) {
      return { ready: false, reason: "missing_cg_sdk_stub" };
    }
  }

  return { ready: true, reason: "" };
}

async function readGameLibraryEntry(gameDir, folder) {
  /** @type {{ folder: string, title: string, iconUrl: string, openUrl: string, available: boolean, unavailableReason: string, category: string }} */
  const entry = {
    folder,
    title: folder,
    iconUrl: "",
    openUrl: "",
    available: false,
    unavailableReason: "missing_index",
    category: ""
  };

  const indexPath = path.join(gameDir, "index.html");
  const readyState = await getGameEntryReadyState(gameDir);
  entry.available = readyState.ready;
  entry.unavailableReason = readyState.reason;

  try {
    const manifest = JSON.parse(
      await fs.readFile(path.join(gameDir, "assets-manifest.json"), "utf8")
    );
    if (manifest.gameName) entry.title = String(manifest.gameName);
    if (manifest.pageUrl) {
      entry.openUrl = String(manifest.pageUrl).split("#")[0];
    }
  } catch {
    /* no manifest */
  }

  try {
    const portalMeta = JSON.parse(
      await fs.readFile(path.join(gameDir, "__info_assets__", "meta.json"), "utf8")
    );
    if (portalMeta.title) entry.title = String(portalMeta.title);
    if (portalMeta.category != null) {
      entry.category = String(portalMeta.category).trim();
    }
    const media = portalMeta.media || {};
    const remoteIcon = media.ogImageUrl || media.iconUrl;
    if (remoteIcon) entry.iconUrl = String(remoteIcon);
    if (portalMeta.portalUrl && !entry.openUrl) {
      entry.openUrl = String(portalMeta.portalUrl).split("#")[0];
    }
  } catch {
    /* no portal meta */
  }

  if (!entry.iconUrl) {
    const infoDir = path.join(gameDir, "__info_assets__");
    for (const name of LOCAL_ICON_CANDIDATES) {
      if (name.endsWith(".mp4")) continue;
      const abs = path.join(infoDir, name);
      if (await fileExists(abs)) {
        entry.iconUrl = pathToFileURL(abs).href;
        break;
      }
    }
  }

  if (!entry.openUrl && entry.available) {
    entry.openUrl = pathToFileURL(indexPath).href;
  }

  return entry;
}

async function setGameCategory(outputRoot, folder, category) {
  const root = path.resolve(String(outputRoot || "").trim());
  const rel = String(folder || "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!rel) throw new Error("missing folder");
  const gameDir = path.join(root, rel);
  try {
    const st = await fs.stat(gameDir);
    if (!st.isDirectory()) throw new Error(`不是目录: ${gameDir}`);
  } catch (e) {
    if (e.code === "ENOENT") throw new Error(`游戏目录不存在: ${gameDir}`);
    throw e;
  }

  await patchGameMeta(gameDir, { category: category ?? "" });
  return readGameLibraryEntry(gameDir, rel);
}

async function fileExists(absPath) {
  try {
    const st = await fs.stat(absPath);
    return st.isFile() && st.size >= MIN_FILE_BYTES;
  } catch {
    return false;
  }
}

function manifestFileKey(entry) {
  if (!entry || typeof entry !== "object") return null;
  if (entry.localPath) return `path:${entry.localPath}`;
  if (entry.sourceUrl) return `url:${entry.sourceUrl}`;
  return null;
}

/** 合并 assets-manifest.json（与扩展 assets-manifest-lib.js 逻辑一致） */
function mergeManifestOnDisk(existing, incoming) {
  const prev = existing && typeof existing === "object" ? existing : {};
  const next = incoming && typeof incoming === "object" ? incoming : {};
  const fileMap = new Map();
  for (const f of prev.files || []) {
    const key = manifestFileKey(f);
    if (key) fileMap.set(key, { ...f });
  }
  for (const f of next.files || []) {
    const key = manifestFileKey(f);
    if (!key) continue;
    const old = fileMap.get(key) || {};
    fileMap.set(key, {
      ...old,
      ...f,
      updatedAt: f.updatedAt || new Date().toISOString()
    });
  }
  const files = [...fileMap.values()];
  const stats = { totalSeen: 0, downloaded: 0, failed: 0, skipped: 0 };
  for (const f of files) {
    stats.totalSeen += 1;
    if (f.status === "failed") stats.failed += 1;
    else if (f.skipped) stats.skipped += 1;
    else stats.downloaded += 1;
  }
  return {
    manifestVersion: 1,
    ...prev,
    ...next,
    gameName: next.gameName || prev.gameName || "",
    gameUrl: next.gameUrl || prev.gameUrl || "",
    pageUrl: next.pageUrl || prev.pageUrl || "",
    portalInfo: next.portalInfo !== undefined ? next.portalInfo : prev.portalInfo ?? null,
    engine: next.engine || prev.engine || "",
    startedAt: prev.startedAt || next.startedAt || "",
    stoppedAt: next.stoppedAt || prev.stoppedAt || "",
    status: next.status || prev.status || "",
    updatedAt: new Date().toISOString(),
    stats,
    files
  };
}

async function readTextFile(absPath) {
  try {
    const st = await fs.stat(absPath);
    if (!st.isFile()) return { exists: false };
    const content = await fs.readFile(absPath, "utf8");
    return { exists: true, bytes: st.size, content };
  } catch {
    return { exists: false };
  }
}

async function writeBody(absPath, body, encoding) {
  await fs.mkdir(path.dirname(absPath), { recursive: true });
  const tmp = `${absPath}.${process.pid}.${Date.now()}.tmp`;
  if (encoding === "base64") {
    await fs.writeFile(tmp, Buffer.from(body, "base64"));
  } else {
    await fs.writeFile(tmp, body, encoding === "utf8" ? "utf8" : undefined);
  }
  await fs.rename(tmp, absPath);
}

function rawDownload(sourceUrl, headers, absPath, redirects = 5) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(sourceUrl);
    } catch {
      reject(new Error(`invalid url: ${sourceUrl}`));
      return;
    }

    const client = u.protocol === "https:" ? https : http;
    const req = client.request(
      u,
      {
        method: "GET",
        headers
      },
      (res) => {
        const status = res.statusCode || 0;
        const location = res.headers.location;
        if (status >= 300 && status < 400 && location && redirects > 0) {
          res.resume();
          const next = new URL(location, u).toString();
          rawDownload(next, headers, absPath, redirects - 1).then(resolve, reject);
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          reject(new Error(`HTTP ${status} for ${sourceUrl.slice(0, 120)}`));
          return;
        }

        const tmp = `${absPath}.${process.pid}.${Date.now()}.tmp`;
        pipeline(res, createWriteStream(tmp))
          .then(async () => {
            await fs.rename(tmp, absPath);
            const st = await fs.stat(absPath);
            resolve(st.size);
          })
          .catch(reject);
      }
    );
    req.on("error", reject);
    // 空闲超时（仅在长时间无数据时触发，不误杀正在传输的大文件）
    const idleMs = SOCKET_IDLE_MS;
    req.on("socket", (socket) => {
      socket.setTimeout(idleMs);
      socket.on("timeout", () =>
        socket.destroy(new Error(`socket idle timeout after ${idleMs}ms`))
      );
    });
    req.end();
  });
}

/**
 * @param {Session} session
 * @param {string} sourceUrl
 * @param {string} absPath
 */
async function downloadToFile(session, sourceUrl, absPath) {
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
  };
  if (session.referer) headers.Referer = session.referer;
  else if (session.gameUrl) headers.Referer = session.gameUrl;

  await fs.mkdir(path.dirname(absPath), { recursive: true });

  // 大文件（如 Unity wasm）在慢速/VPN 网络下易中断，做有限次重试
  let lastErr;
  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt++) {
    try {
      return await rawDownload(sourceUrl, headers, absPath);
    } catch (e) {
      lastErr = e;
      log(
        `download attempt ${attempt}/${DOWNLOAD_ATTEMPTS} failed: ${e.message} | ${(sourceUrl || "").slice(0, 96)}`
      );
      if (attempt < DOWNLOAD_ATTEMPTS) await sleep(DOWNLOAD_RETRY_DELAY_MS * attempt);
    }
  }
  throw lastErr;
}

function pumpQueue() {
  while (activeDownloads < CONCURRENCY && jobQueue.length > 0) {
    const job = jobQueue.shift();
    if (!job) break;
    activeDownloads += 1;
    void runJob(job).finally(() => {
      activeDownloads -= 1;
      pumpQueue();
    });
  }
}

/**
 * @param {DownloadJob} job
 */
async function runJob(job) {
  const session = sessions.get(job.sessionId);
  if (!session) {
    job.resolve({ status: "failed", error: "session not found" });
    return;
  }
  try {
    const bytes = await downloadToFile(session, job.sourceUrl, job.absPath);
    session.downloaded += 1;
    job.resolve({ status: "ok", bytes, absPath: job.absPath });
  } catch (e) {
    session.failed += 1;
    job.resolve({ status: "failed", error: String(e.message || e) });
  } finally {
    jobs.delete(job.jobId);
  }
}

/**
 * @typedef {object} DownloadJob
 * @property {string} jobId
 * @property {string} sessionId
 * @property {string} sourceUrl
 * @property {string} absPath
 * @property {(r: object) => void} resolve
 */

function enqueueDownload(session, sourceUrl, absPath) {
  const key = `${session.sessionId}\0${absPath}`;
  const existing = pathDownloadInflight.get(key);
  if (existing) return existing;

  const promise = new Promise((resolve) => {
    const jobId = `j${++jobSeq}`;
    const job = { jobId, sessionId: session.sessionId, sourceUrl, absPath, resolve };
    jobs.set(jobId, job);
    jobQueue.push(job);
    pumpQueue();
  }).finally(() => {
    pathDownloadInflight.delete(key);
  });

  pathDownloadInflight.set(key, promise);
  return promise;
}

/**
 * @param {Session} session
 * @param {object} item
 */
async function ingestOne(session, item) {
  const { relPath: safeRel, abs } = safeResolve(session.gameDir, item.relPath);
  const sourceUrl = item.sourceUrl && String(item.sourceUrl).startsWith("http")
    ? String(item.sourceUrl)
    : "";
  let result;

  if (item.body != null && item.body !== "") {
    const enc = item.encoding === "base64" ? "base64" : "utf8";
    const overwrite = !!item.overwrite;
    if (!overwrite && (await fileExists(abs))) {
      session.skipped += 1;
      const st = await fs.stat(abs).catch(() => null);
      result = {
        relPath: safeRel,
        status: "skipped",
        reason: "exists",
        bytes: st?.size
      };
    } else {
      await writeBody(abs, item.body, enc);
      session.downloaded += 1;
      const st = await fs.stat(abs);
      result = {
        relPath: safeRel,
        status: "ok",
        bytes: st.size,
        wrote: overwrite ? "body-overwrite" : "body"
      };
    }
  } else if (!sourceUrl) {
    session.failed += 1;
    result = { relPath: safeRel, status: "failed", error: "missing sourceUrl" };
  } else {
    const overwrite = !!item.overwrite;
    if (!overwrite && (await fileExists(abs))) {
      session.skipped += 1;
      const st = await fs.stat(abs);
      result = {
        relPath: safeRel,
        status: "skipped",
        reason: "exists",
        bytes: st.size
      };
    } else {
      const dl = await enqueueDownload(session, sourceUrl, abs);
      result = { relPath: safeRel, ...dl };
    }
  }

  logIngestResult(session, sourceUrl, abs, result);
  return result;
}

async function appendFallbackToManifest(session, item, result) {
  const manifestPath = path.join(session.gameDir, "assets-manifest.json");
  let existing = null;
  try {
    existing = JSON.parse(await fs.readFile(manifestPath, "utf8"));
  } catch {
    existing = null;
  }

  const now = new Date().toISOString();
  const merged = mergeManifestOnDisk(existing, {
    gameName: session.gameName,
    gameUrl: session.gameUrl,
    pageUrl: session.pageUrl,
    status: "fixing",
    files: [
      {
        type: "asset",
        sourceUrl: item.sourceUrl,
        localPath: result.relPath || item.relPath,
        status: result.status === "failed" ? "failed" : "ok",
        requestType: "sw-fallback",
        fixedAt: now,
        skipped: result.status === "skipped",
        error: result.error
      }
    ]
  });
  await fs.writeFile(manifestPath, JSON.stringify(merged, null, 2), "utf8");
}

async function handleRequest(req, res) {
  const url = new URL(req.url || "/", `http://${HOST}`);
  const method = req.method || "GET";

  try {
    if (method === "GET" && url.pathname === "/health") {
      return json(res, 200, {
        ok: true,
        version: "1.1.0",
        port: PORT,
        defaultOutputRoot: DEFAULT_OUTPUT_ROOT,
        sessions: sessions.size,
        queue: jobQueue.length,
        activeDownloads,
        features: {
          listGameDirs: true,
          listGames: true,
          gameCategory: true,
          cdnUpload: true,
          staticServer: true,
          swFallbackIngest: true
        },
        staticServer: getStaticServerStatus()
      });
    }

    if (method === "GET" && url.pathname === "/api/static-server/status") {
      return json(res, 200, { ok: true, ...getStaticServerStatus() });
    }

    if (method === "POST" && url.pathname === "/api/static-server/start") {
      const body = await readJson(req);
      const outputRoot = path.resolve(
        String(body.outputRoot || DEFAULT_OUTPUT_ROOT).trim()
      );
      const port = Number(body.port ?? 8090);
      log("static server start", outputRoot, "port", port);
      try {
        const st = await startStaticServer(outputRoot, port);
        return json(res, 200, { ok: true, ...st });
      } catch (e) {
        log("static server start failed", e.message);
        return json(res, 500, { ok: false, error: e.message });
      }
    }

    if (method === "POST" && url.pathname === "/api/static-server/stop") {
      log("static server stop");
      try {
        const st = await stopStaticServer();
        return json(res, 200, { ok: true, ...st });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    }

    if (method === "POST" && url.pathname === "/api/output/list-game-dirs") {
      const body = await readJson(req);
      const outputRoot = path.resolve(
        String(body.outputRoot || DEFAULT_OUTPUT_ROOT).trim()
      );
      let dirs = [];
      try {
        const entries = await fs.readdir(outputRoot, { withFileTypes: true });
        dirs = entries
          .filter((e) => e.isDirectory() && !e.name.startsWith("."))
          .map((e) => e.name)
          .sort((a, b) => a.localeCompare(b));
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      return json(res, 200, { ok: true, outputRoot, dirs });
    }

    if (method === "POST" && url.pathname === "/api/output/list-games") {
      const body = await readJson(req);
      const outputRoot = path.resolve(
        String(body.outputRoot || DEFAULT_OUTPUT_ROOT).trim()
      );
      let dirs = [];
      try {
        const entries = await fs.readdir(outputRoot, { withFileTypes: true });
        dirs = entries
          .filter((e) => e.isDirectory() && !e.name.startsWith("."))
          .map((e) => e.name)
          .sort((a, b) => a.localeCompare(b));
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
      }
      const games = [];
      for (const name of dirs) {
        games.push(await readGameLibraryEntry(path.join(outputRoot, name), name));
      }
      games.sort((a, b) =>
        (a.title || a.folder).localeCompare(b.title || b.folder, undefined, {
          sensitivity: "base"
        })
      );
      const categories = [
        ...new Set(
          games.map((g) => String(g.category || "").trim()).filter(Boolean)
        )
      ].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
      return json(res, 200, {
        ok: true,
        outputRoot,
        count: games.length,
        categories,
        games
      });
    }

    if (method === "POST" && url.pathname === "/api/output/get-game-category") {
      const body = await readJson(req);
      const outputRoot = path.resolve(
        String(body.outputRoot || DEFAULT_OUTPUT_ROOT).trim()
      );
      const folder = String(body.folder || "")
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");
      if (!folder) {
        return json(res, 400, { ok: false, error: "missing folder" });
      }
      try {
        const game = await readGameLibraryEntry(
          path.join(outputRoot, folder),
          folder
        );
        return json(res, 200, {
          ok: true,
          folder,
          category: game.category || "",
          title: game.title
        });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    }

    if (method === "POST" && url.pathname === "/api/output/set-game-category") {
      const body = await readJson(req);
      const outputRoot = path.resolve(
        String(body.outputRoot || DEFAULT_OUTPUT_ROOT).trim()
      );
      const folder = String(body.folder || "")
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");
      if (!folder) {
        return json(res, 400, { ok: false, error: "missing folder" });
      }
      try {
        const game = await setGameCategory(
          outputRoot,
          folder,
          body.category ?? ""
        );
        return json(res, 200, { ok: true, game });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    }

    if (method === "GET" && url.pathname.startsWith("/api/cdn/upload-game/")) {
      const jobId = url.pathname.split("/").filter(Boolean).pop();
      const job = getCdnUploadJob(jobId);
      if (!job) {
        return json(res, 404, { ok: false, error: "upload job not found" });
      }
      return json(res, 200, { ok: true, ...job });
    }

    if (method === "POST" && url.pathname === "/api/cdn/upload-game") {
      const body = await readJson(req);
      const outputRoot = path.resolve(
        String(body.outputRoot || DEFAULT_OUTPUT_ROOT).trim()
      );
      const relPrefix = String(body.relPrefix || "")
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");
      if (!relPrefix) {
        return json(res, 400, { ok: false, error: "missing relPrefix" });
      }
      const uploadOpts = {
        outputRoot,
        relPrefix,
        title: body.title ? String(body.title).trim() : relPrefix,
        bucket: body.bucket ? String(body.bucket).trim() : undefined,
        gcKey: body.gcKey,
        bucketTarget: body.bucketTarget
          ? String(body.bucketTarget).trim()
          : undefined,
        bucketCdnMap:
          body.bucketCdnMap && typeof body.bucketCdnMap === "object"
            ? body.bucketCdnMap
            : undefined,
        configPath: body.configPath ? String(body.configPath).trim() : undefined,
        dev: !!body.dev,
        dryRun: !!body.dryRun
      };

      if (body.async !== false) {
        const jobId = startCdnUploadJob(uploadOpts);
        log("cdn upload job", jobId, relPrefix, "| root:", outputRoot);
        return json(res, 202, { ok: true, jobId, folder: relPrefix });
      }

      log("cdn upload start", relPrefix, "| root:", outputRoot);
      try {
        const r = await uploadGameToCdn(uploadOpts);
        const result = r.result || {};
        if (result.entryUrl) {
          try {
            await patchGameMeta(path.join(outputRoot, relPrefix), {
              cdnEntryUrl: result.entryUrl
            });
          } catch (e) {
            log("cdn upload meta write failed", relPrefix, "|", e.message);
          }
        }
        log(
          "cdn upload done",
          relPrefix,
          "| ok:",
          result.success ?? "?",
          "/",
          result.total ?? "?",
          result.entryUrl || ""
        );
        return json(res, 200, { ok: true, ...result });
      } catch (e) {
        log("cdn upload failed", relPrefix, "|", e.message);
        return json(res, 500, { ok: false, error: e.message });
      }
    }

    if (method === "POST" && url.pathname === "/api/session/start") {
      const body = await readJson(req);
      const gameName = String(body.gameName || "crazygames-game").trim();
      const outputRoot = path.resolve(
        String(body.outputRoot || DEFAULT_OUTPUT_ROOT).trim()
      );
      const relPrefix = String(body.relPrefix || gameName)
        .replace(/\\/g, "/")
        .replace(/^\/+|\/+$/g, "");
      const gameDir = path.join(outputRoot, relPrefix);
      const sessionId = `sess_${randomBytes(8).toString("hex")}`;
      /** @type {Session} */
      const session = {
        sessionId,
        gameName,
        outputRoot,
        relPrefix,
        gameDir,
        pageUrl: String(body.pageUrl || ""),
        referer: String(body.referer || body.pageUrl || ""),
        gameUrl: String(body.gameUrl || ""),
        downloaded: 0,
        skipped: 0,
        failed: 0
      };
      await fs.mkdir(gameDir, { recursive: true });
      sessions.set(sessionId, session);
      log(
        "session start",
        sessionId,
        "| game:",
        gameName,
        "| dir:",
        gameDir
      );
      return json(res, 200, {
        ok: true,
        sessionId,
        gameDir,
        relPrefix,
        outputRoot
      });
    }

    if (method === "POST" && url.pathname === "/api/sw/fallback-ingest") {
      const body = await readJson(req);
      const staticStatus = getStaticServerStatus();
      const outputRoot = path.resolve(
        String(body.outputRoot || staticStatus.outputRoot || DEFAULT_OUTPUT_ROOT).trim()
      );
      const relPrefix = normalizeRelPrefix(body.relPrefix);
      const gameName = String(body.gameName || inferGameNameFromRelPrefix(relPrefix)).trim();
      const gameDir = path.join(outputRoot, relPrefix);
      const session = {
        sessionId: `sw_${randomBytes(8).toString("hex")}`,
        gameName,
        outputRoot,
        relPrefix,
        gameDir,
        pageUrl: String(body.pageUrl || ""),
        referer: String(body.referer || body.pageUrl || body.gameUrl || ""),
        gameUrl: String(body.gameUrl || ""),
        downloaded: 0,
        skipped: 0,
        failed: 0
      };
      const item = {
        sourceUrl: String(body.sourceUrl || ""),
        relPath: String(body.relPath || ""),
        overwrite: body.overwrite !== false
      };
      if (!item.sourceUrl.startsWith("http")) {
        return json(res, 400, { ok: false, error: "missing sourceUrl" });
      }
      if (!item.relPath) {
        return json(res, 400, { ok: false, error: "missing relPath" });
      }

      await fs.mkdir(gameDir, { recursive: true });
      let result;
      try {
        const { relPath: safeRel, abs } = safeResolve(gameDir, item.relPath);
        const overwrite = item.overwrite !== false;
        if (!overwrite && (await fileExists(abs))) {
          const st = await fs.stat(abs);
          session.skipped += 1;
          result = {
            relPath: safeRel,
            status: "skipped",
            reason: "exists",
            bytes: st.size
          };
        } else {
          const bytes = await downloadToFile(session, item.sourceUrl, abs);
          session.downloaded += 1;
          result = {
            relPath: safeRel,
            status: "ok",
            bytes,
            absPath: abs
          };
        }
        logIngestResult(session, item.sourceUrl, path.join(gameDir, result.relPath), result);
        try {
          await appendFallbackToManifest(session, item, result);
        } catch (e) {
          log("sw fallback manifest write failed", relPrefix, item.relPath, "|", e.message);
        }
      } catch (e) {
        session.failed += 1;
        result = {
          relPath: item.relPath,
          status: "failed",
          error: String(e.message || e)
        };
        logIngestResult(session, item.sourceUrl, path.join(gameDir, item.relPath), result);
      }
      return json(res, 200, {
        ok: result.status !== "failed",
        relPrefix,
        gameDir,
        ...result
      });
    }

    if (method === "POST" && url.pathname === "/api/session/finish") {
      const body = await readJson(req);
      const session = sessions.get(body.sessionId);
      if (!session) {
        return json(res, 404, { ok: false, error: "session not found" });
      }
      if (body.manifest) {
        const manifestPath = path.join(session.gameDir, "assets-manifest.json");
        let existing = null;
        try {
          const raw = await fs.readFile(manifestPath, "utf8");
          existing = JSON.parse(raw);
        } catch {
          /* 首次写入 */
        }
        const merged = mergeManifestOnDisk(existing, body.manifest);
        await fs.writeFile(manifestPath, JSON.stringify(merged, null, 2), "utf8");
      }
      const stats = {
        downloaded: session.downloaded,
        skipped: session.skipped,
        failed: session.failed
      };
      sessions.delete(session.sessionId);
      log(
        "session finish",
        body.sessionId,
        "| game:",
        session.gameName,
        "| dir:",
        session.gameDir,
        "| ok:",
        stats.downloaded,
        "skip:",
        stats.skipped,
        "fail:",
        stats.failed
      );
      return json(res, 200, { ok: true, stats, gameDir: session.gameDir });
    }

    if (method === "GET" && url.pathname.startsWith("/api/session/")) {
      const sessionId = url.pathname.split("/")[3];
      const session = sessions.get(sessionId);
      if (!session) return json(res, 404, { ok: false, error: "session not found" });
      return json(res, 200, {
        ok: true,
        sessionId,
        gameDir: session.gameDir,
        stats: {
          downloaded: session.downloaded,
          skipped: session.skipped,
          failed: session.failed
        },
        queue: jobQueue.filter((j) => j.sessionId === sessionId).length
      });
    }

    if (method === "POST" && url.pathname === "/api/file/stat") {
      const body = await readJson(req);
      const session = sessions.get(body.sessionId);
      if (!session) return json(res, 404, { ok: false, error: "session not found" });
      const { relPath: safeRel, abs } = safeResolve(session.gameDir, body.relPath);
      const exists = await fileExists(abs);
      let bytes = 0;
      if (exists) {
        const st = await fs.stat(abs);
        bytes = st.size;
      }
      return json(res, 200, { ok: true, exists, relPath: safeRel, bytes });
    }

    if (method === "POST" && url.pathname === "/api/file/read") {
      const body = await readJson(req);
      const session = sessions.get(body.sessionId);
      if (!session) return json(res, 404, { ok: false, error: "session not found" });
      const { relPath: safeRel, abs } = safeResolve(session.gameDir, body.relPath);
      const file = await readTextFile(abs);
      return json(res, 200, { ok: true, relPath: safeRel, ...file });
    }

    if (method === "POST" && url.pathname === "/api/assets/ingest") {
      const body = await readJson(req);
      const session = sessions.get(body.sessionId);
      if (!session) return json(res, 404, { ok: false, error: "session not found" });
      const result = await ingestOne(session, body);
      return json(res, 200, { ok: true, ...result });
    }

    if (method === "POST" && url.pathname === "/api/assets/ingest/batch") {
      const body = await readJson(req);
      const session = sessions.get(body.sessionId);
      if (!session) return json(res, 404, { ok: false, error: "session not found" });
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length > 0 && LOG_INGEST) {
        log("batch ingest", items.length, "item(s) |", session.gameName);
      }
      const results = [];
      for (const item of items) {
        results.push(await ingestOne(session, item));
      }
      const stats = {
        downloaded: results.filter((r) => r.status === "ok").length,
        skipped: results.filter((r) => r.status === "skipped").length,
        failed: results.filter((r) => r.status === "failed").length
      };
      return json(res, 200, {
        ok: true,
        results,
        stats,
        sessionStats: {
          downloaded: session.downloaded,
          skipped: session.skipped,
          failed: session.failed
        }
      });
    }

    return json(res, 404, { ok: false, error: "not found" });
  } catch (e) {
    log("error", e);
    return json(res, 500, { ok: false, error: String(e.message || e) });
  }
}

const server = http.createServer((req, res) => {
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    });
    return res.end();
  }
  void handleRequest(req, res);
});

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") {
    console.error(
      `[cg-dl-server] 端口 ${PORT} 已被占用。可选方案：\n` +
        `  1) 服务可能已在运行，直接访问 http://${HOST}:${PORT}/health\n` +
        `  2) 结束旧进程: lsof -i :${PORT} 然后 kill <PID>\n` +
        `  3) 换端口: CG_DL_PORT=22224 npm run cg-server`
    );
    process.exit(1);
  }
  throw err;
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
  log(`default output root: ${DEFAULT_OUTPUT_ROOT}`);
});
