/**
 * 在输出根目录启动 python3 -m http.server，供本地预览游戏
 */

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolvePython } from "../../tools/resolve-python.mjs";

const PYTHON = resolvePython();

/** @type {{
 *   running: boolean,
 *   port: number | null,
 *   outputRoot: string | null,
 *   pid: number | null,
 *   proc: import("node:child_process").ChildProcess | null,
 *   startedAt: number | null,
 *   lastError: string | null,
 *   log: string[]
 * }} */
const state = {
  running: false,
  port: null,
  outputRoot: null,
  pid: null,
  proc: null,
  startedAt: null,
  lastError: null,
  log: []
};

const MAX_LOG = 40;

function appendLog(line) {
  const s = String(line || "")
    .trim()
    .replace(/\r/g, "");
  if (!s) return;
  for (const part of s.split("\n")) {
    if (part.trim()) state.log.push(part.trim());
  }
  if (state.log.length > MAX_LOG) {
    state.log = state.log.slice(-MAX_LOG);
  }
}

function syncRunningFlag() {
  if (!state.proc) {
    state.running = false;
    state.pid = null;
    return;
  }
  if (state.proc.exitCode != null || state.proc.signalCode != null) {
    state.running = false;
    state.pid = null;
    state.proc = null;
  } else {
    state.running = true;
    state.pid = state.proc.pid ?? null;
  }
}

export function getStaticServerStatus() {
  syncRunningFlag();
  const running = state.running && !!state.proc;
  return {
    running,
    port: state.port,
    outputRoot: state.outputRoot,
    pid: state.pid,
    startedAt: state.startedAt,
    url: running && state.port ? `http://127.0.0.1:${state.port}/` : null,
    lastError: state.lastError,
    log: [...state.log]
  };
}

/**
 * @param {string} outputRoot
 * @param {number} port
 */
export async function startStaticServer(outputRoot, port) {
  const root = path.resolve(String(outputRoot || "").trim());
  if (!root) throw new Error("缺少 outputRoot");
  if (!fs.existsSync(root)) {
    throw new Error(`输出根目录不存在: ${root}`);
  }
  const p = Number(port);
  if (!Number.isInteger(p) || p < 1024 || p > 65535) {
    throw new Error("端口须为 1024–65535 的整数");
  }

  syncRunningFlag();
  if (state.running && state.proc) {
    if (state.outputRoot === root && state.port === p) {
      return getStaticServerStatus();
    }
    await stopStaticServer();
  }

  state.lastError = null;
  state.log = [];
  appendLog(
    `启动: ${PYTHON} -m http.server ${p} --bind 127.0.0.1 | cwd=${root}`
  );

  const proc = spawn(
    PYTHON,
    ["-m", "http.server", String(p), "--bind", "127.0.0.1"],
    {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, PYTHONUNBUFFERED: "1" }
    }
  );

  state.proc = proc;
  state.port = p;
  state.outputRoot = root;
  state.pid = proc.pid ?? null;
  state.startedAt = Date.now();
  state.running = true;

  proc.stdout?.on("data", (chunk) => appendLog(String(chunk)));
  proc.stderr?.on("data", (chunk) => appendLog(String(chunk)));
  proc.on("error", (err) => {
    state.lastError = err.message || String(err);
    appendLog(`错误: ${state.lastError}`);
    state.running = false;
  });
  proc.on("exit", (code, signal) => {
    appendLog(`进程结束 code=${code ?? "?"} signal=${signal || "-"}`);
    state.running = false;
    state.proc = null;
    state.pid = null;
    if (code && code !== 0 && !state.lastError) {
      state.lastError = `http.server 退出码 ${code}`;
    }
  });

  await new Promise((r) => setTimeout(r, 400));
  syncRunningFlag();
  if (!state.running) {
    throw new Error(state.lastError || "静态服务启动失败，请查看日志");
  }
  appendLog(`就绪: http://127.0.0.1:${p}/`);
  return getStaticServerStatus();
}

export async function stopStaticServer() {
  syncRunningFlag();
  if (!state.proc) {
    state.running = false;
    state.pid = null;
    appendLog("服务未在运行");
    return getStaticServerStatus();
  }

  const proc = state.proc;
  appendLog("正在停止…");
  proc.kill("SIGTERM");

  await new Promise((r) => setTimeout(r, 300));
  if (proc.exitCode == null && !proc.killed) {
    proc.kill("SIGKILL");
    await new Promise((r) => setTimeout(r, 150));
  }

  state.running = false;
  state.proc = null;
  state.pid = null;
  appendLog("已停止");
  return getStaticServerStatus();
}
