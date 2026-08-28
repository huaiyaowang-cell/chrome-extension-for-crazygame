/**
 * 读写 {gameDir}/__info_assets__/meta.json
 */

import fs from "node:fs/promises";
import path from "node:path";

/**
 * @param {string} gameDir
 * @param {{ category?: string, cdnEntryUrl?: string }} patch
 */
export async function patchGameMeta(gameDir, patch = {}) {
  const infoDir = path.join(gameDir, "__info_assets__");
  await fs.mkdir(infoDir, { recursive: true });
  const metaPath = path.join(infoDir, "meta.json");

  let meta = {};
  try {
    meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
    if (!meta || typeof meta !== "object" || Array.isArray(meta)) meta = {};
  } catch {
    meta = {};
  }

  const now = new Date().toISOString();

  if ("category" in patch) {
    const cat = String(patch.category ?? "").trim();
    if (cat) meta.category = cat;
    else delete meta.category;
    meta.categoryUpdatedAt = now;
  }

  if ("cdnEntryUrl" in patch) {
    const url = String(patch.cdnEntryUrl ?? "").trim();
    if (url) meta.cdnEntryUrl = url;
    else delete meta.cdnEntryUrl;
    meta.cdnEntryUrlUpdatedAt = now;
  }

  await fs.writeFile(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf8");
  return meta;
}
