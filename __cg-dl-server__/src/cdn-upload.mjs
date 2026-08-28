/**
 * 调用 tools/upload_game_to_cdn.py 上传游戏到 GCS CDN
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { resolvePython } from "../../tools/resolve-python.mjs";
import { patchGameMeta } from "./game-meta.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PYTHON = resolvePython();
const UPLOAD_SCRIPT = path.join(REPO_ROOT, "tools/upload_game_to_cdn.py");
const CDN_UPLOAD_JSON = /^CDN_UPLOAD_JSON=(.+)$/m;
const CDN_UPLOAD_PROGRESS = /^CDN_UPLOAD_PROGRESS=(.+)$/;

/** @param {unknown} raw */
function normalizeGcKey(raw) {
  if (raw == null || raw === "") return undefined;
  if (typeof raw === "object") return raw;
  const s = String(raw).trim();
  if (!s) return undefined;
  if (s.startsWith("{")) {
    try {
      const parsed = JSON.parse(s);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
      /* keep as string */
    }
  }
  return s;
}

/** @type {Promise<unknown> | null} */
let uploadChain = null;

/** @type {Map<string, object>} */
const uploadJobs = new Map();

const JOB_TTL_MS = 60 * 60 * 1000;

function parseUploadJson(stdout) {
  const m = stdout.match(CDN_UPLOAD_JSON);
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

/** @param {string} line @param {(p: object) => void} [onProgress] */
function parseStdoutLine(line, onProgress) {
  const pm = line.match(CDN_UPLOAD_PROGRESS);
  if (pm && onProgress) {
    try {
      onProgress(JSON.parse(pm[1]));
    } catch {
      /* ignore */
    }
  }
}

function runUploadScript(args, onProgress) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(UPLOAD_SCRIPT)) {
      reject(new Error(`上传脚本不存在: ${UPLOAD_SCRIPT}`));
      return;
    }
    const proc = spawn(PYTHON, [UPLOAD_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, PYTHONUNBUFFERED: "1" }
    });
    let stdout = "";
    let stderr = "";
    let lineBuf = "";
    proc.stdout.on("data", (chunk) => {
      const s = String(chunk);
      stdout += s;
      process.stdout.write(s);
      lineBuf += s;
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || "";
      for (const line of lines) {
        parseStdoutLine(line, onProgress);
      }
    });
    proc.stderr.on("data", (chunk) => {
      const s = String(chunk);
      stderr += s;
      process.stderr.write(s);
    });
    proc.on("error", (err) => reject(err));
    proc.on("close", (code) => {
      if (lineBuf) parseStdoutLine(lineBuf, onProgress);
      const parsed = parseUploadJson(stdout);
      if (parsed) {
        if (parsed.ok === false && parsed.error) {
          reject(new Error(parsed.error));
          return;
        }
        resolve({ code, stdout, stderr, result: parsed });
        return;
      }
      if (code === 0) {
        resolve({ code, stdout, stderr, result: { ok: true } });
        return;
      }
      reject(
        new Error(
          stderr.trim() || stdout.trim().slice(-500) || `upload exit ${code}`
        )
      );
    });
  });
}

/**
 * @param {{
 *   outputRoot: string,
 *   relPrefix: string,
 *   bucket?: string,
 *   gcKey?: string | Record<string, unknown>,
 *   bucketTarget?: string,
 *   bucketCdnMap?: Record<string, string>,
 *   configPath?: string,
 *   dev?: boolean,
 *   dryRun?: boolean
 * }} opts
 */
async function buildUploadArgs(opts) {
  const outputRoot = path.resolve(String(opts.outputRoot || "").trim());
  const relPrefix = String(opts.relPrefix || "")
    .replace(/\\/g, "/")
    .replace(/^\/+|\/+$/g, "");
  if (!outputRoot) throw new Error("缺少 outputRoot");
  if (!relPrefix) throw new Error("缺少 relPrefix（游戏目录）");

  const bucket = String(opts.bucket || "").trim();
  const gcKey = normalizeGcKey(opts.gcKey);
  const bucketTarget = String(opts.bucketTarget || "r_game").trim() || "r_game";
  const bucketCdnMap =
    opts.bucketCdnMap && typeof opts.bucketCdnMap === "object"
      ? opts.bucketCdnMap
      : undefined;
  const gcKeyReady =
    gcKey != null &&
    (typeof gcKey === "object" ||
      (typeof gcKey === "string" && gcKey.length > 0));

  const args = ["--root", outputRoot, "--folder", relPrefix];
  let tmpJson = null;

  if (bucket && gcKeyReady) {
    tmpJson = path.join(
      os.tmpdir(),
      `cg-cdn-config-${randomBytes(6).toString("hex")}.json`
    );
    await fsPromises.writeFile(
      tmpJson,
      JSON.stringify({
        bucket,
        gcKey,
        bucketTarget,
        ...(bucketCdnMap && Object.keys(bucketCdnMap).length
          ? { bucketCdnMap }
          : {})
      }),
      "utf8"
    );
    args.push("--cdn-config-json", tmpJson);
  } else if (opts.configPath) {
    args.push("--config", opts.configPath);
  }

  if (opts.dev) args.push("--dev");
  if (opts.dryRun) args.push("--dry-run");

  return { args, tmpJson, relPrefix };
}

function applyProgressToJob(job, progress) {
  if (!progress || typeof progress !== "object") return;
  if (progress.current != null) job.current = progress.current;
  if (progress.total != null) job.total = progress.total;
  if (progress.success != null) job.success = progress.success;
  if (progress.failed != null) job.failed = progress.failed;
  if (progress.currentFile != null) job.currentFile = progress.currentFile;
  if (progress.entryUrl != null) job.entryUrl = progress.entryUrl;
  if (progress.phase != null) job.phase = progress.phase;
}

/**
 * 直接执行上传（不入队，供异步 job 调用，避免与 uploadChain 死锁）
 * @param {object} opts
 * @param {(p: object) => void} [onProgress]
 */
async function executeUpload(opts, onProgress) {
  const { args, tmpJson } = await buildUploadArgs(opts);
  try {
    return await runUploadScript(args, onProgress);
  } finally {
    if (tmpJson) {
      await fsPromises.unlink(tmpJson).catch(() => {});
    }
  }
}

/**
 * @param {object} opts
 * @param {(p: object) => void} [onProgress]
 */
export async function uploadGameToCdn(opts, onProgress) {
  const run = () => executeUpload(opts, onProgress);
  if (onProgress) {
    return run();
  }
  uploadChain = (uploadChain || Promise.resolve()).then(run, run);
  return uploadChain;
}

/**
 * @param {object} opts
 * @returns {string} jobId
 */
export function startCdnUploadJob(opts) {
  const jobId = randomBytes(8).toString("hex");
  const job = {
    jobId,
    status: "pending",
    phase: "queued",
    folder: String(opts.relPrefix || "").trim(),
    title: String(opts.title || opts.relPrefix || "").trim(),
    current: 0,
    total: 0,
    success: 0,
    failed: 0,
    currentFile: "",
    entryUrl: null,
    cdnBase: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: null
  };
  uploadJobs.set(jobId, job);

  const run = async () => {
    job.status = "running";
    job.phase = "starting";
    try {
      const r = await executeUpload(opts, (p) => {
        applyProgressToJob(job, p);
        if (p?.status === "running") job.status = "running";
        else if (job.status === "pending") job.status = "running";
      });
      const result = r.result || {};
      const failed = Number(result.failed) || 0;
      job.status = result.ok === false ? "error" : "done";
      job.phase = job.status === "done" ? "done" : "error";
      job.current = result.total ?? job.current;
      job.total = result.total ?? job.total;
      job.success = result.success ?? job.success;
      job.failed = failed;
      job.entryUrl = result.entryUrl ?? job.entryUrl;
      job.cdnBase = result.cdnBase ?? null;
      if (job.status === "done" && job.entryUrl && opts.outputRoot && opts.relPrefix) {
        try {
          const gameDir = path.join(
            path.resolve(String(opts.outputRoot).trim()),
            String(opts.relPrefix).trim()
          );
          await patchGameMeta(gameDir, { cdnEntryUrl: job.entryUrl });
        } catch (e) {
          console.warn("[cdn-upload] 写入 meta.json cdnEntryUrl 失败:", e.message);
        }
      }
      if (result.error) job.error = result.error;
      else if (job.status === "error" && failed > 0) {
        job.error = `${failed} 个文件上传失败`;
      }
    } catch (e) {
      job.status = "error";
      job.phase = "error";
      job.error = e?.message || String(e);
    } finally {
      job.finishedAt = Date.now();
      setTimeout(() => uploadJobs.delete(jobId), JOB_TTL_MS);
    }
  };

  uploadChain = (uploadChain || Promise.resolve()).then(run, run);
  return jobId;
}

/** @param {string} jobId */
export function getCdnUploadJob(jobId) {
  return uploadJobs.get(jobId) || null;
}

export function getUploadScriptPath() {
  return UPLOAD_SCRIPT;
}
