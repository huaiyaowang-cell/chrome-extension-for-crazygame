#!/usr/bin/env node
/**
 * 使用 resolve-python 选择的解释器执行脚本。
 * 用法: node tools/run-python.mjs tools/upload_game_to_cdn.py --root ... --folder ...
 *       node tools/run-python.mjs -m pip install google-cloud-storage pyyaml
 */

import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePython } from "./resolve-python.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);

if (args.length === 0) {
  console.error("用法: node tools/run-python.mjs <script-or--module> [args...]");
  process.exit(1);
}

const python = resolvePython();
const r = spawnSync(python, args, {
  cwd: REPO_ROOT,
  stdio: "inherit",
  env: { ...process.env, PYTHONUNBUFFERED: "1" }
});

process.exit(r.status ?? 1);
