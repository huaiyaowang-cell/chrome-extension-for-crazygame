/**
 * 解析本机 Python 可执行文件：优先 CG_PYTHON / PYTHON，其次 python3、python。
 */

import { spawnSync } from "node:child_process";

/** @type {string | null} */
let cached = null;

function tryPython(cmd) {
  if (!cmd || typeof cmd !== "string") return null;
  const r = spawnSync(cmd, ["--version"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"]
  });
  if (r.status !== 0) return null;
  const ver = `${r.stdout || ""}${r.stderr || ""}`.trim();
  if (!/python\s+3\./i.test(ver)) return null;
  return cmd;
}

/**
 * @returns {string} python 命令名或路径
 */
export function resolvePython() {
  if (cached) return cached;
  const candidates = [
    process.env.CG_PYTHON,
    process.env.PYTHON,
    "python3",
    "python"
  ];
  for (const cmd of candidates) {
    const ok = tryPython(cmd);
    if (ok) {
      cached = ok;
      return ok;
    }
  }
  throw new Error(
    "未找到 Python 3。请安装 python3，或将 CG_PYTHON 指向你的 Python 可执行文件（例如 export CG_PYTHON=python）"
  );
}

export function resetPythonCache() {
  cached = null;
}
