#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
上传单个游戏目录到 GCS（与 downloaded-games/scripts/upload_root_folders_to_bucket.py 同源逻辑）。

用法:
  python3 tools/upload_game_to_cdn.py --root /path/to/output --folder game-slug
  python3 tools/upload_game_to_cdn.py --root ... --folder games-test/foo --dev --dry-run
"""

from __future__ import annotations

import argparse
import fnmatch
import json
import mimetypes
import os
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

import yaml
from google.cloud.storage import Blob, Client
from google.oauth2.service_account import Credentials

DEFAULT_CDN_HOST = "rabigame.fun"
SKIP_DIR_NAMES = {".output", ".git", "__pycache__", "node_modules"}

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent


def _load_yaml(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {}
    with open(path, "r", encoding="utf-8") as f:
        return yaml.safe_load(f) or {}


def _normalize_bucket_cdn_map(raw: Any) -> dict[str, str]:
    if not raw or not isinstance(raw, dict):
        return {}
    out: dict[str, str] = {}
    for k, v in raw.items():
        key = str(k).strip()
        val = str(v).strip().rstrip("/")
        if key and val:
            out[key] = val
    return out


def _cdn_base_url(bucket_name: str, bucket_cdn_map: dict[str, str] | None) -> str:
    host = (bucket_cdn_map or {}).get(bucket_name)
    if host:
        if host.startswith("http://") or host.startswith("https://"):
            return host.rstrip("/")
        return f"https://{host}"
    return f"https://{DEFAULT_CDN_HOST}"


def _merge_bucket_cdn_map_from_repo(file_cfg: dict[str, Any]) -> dict[str, Any]:
    if file_cfg.get("BUCKET_CDN_MAP"):
        return file_cfg
    for p in (
        REPO_ROOT / "conf.rabigame.yaml",
        Path.home() / "Downloads/downloaded-games/conf.rabigame.yaml",
    ):
        if p.exists():
            extra = _load_yaml(p)
            if extra.get("BUCKET_CDN_MAP"):
                merged = dict(file_cfg)
                merged["BUCKET_CDN_MAP"] = extra["BUCKET_CDN_MAP"]
                return merged
    return file_cfg


def _parse_gc_key(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str):
        raw = raw.strip()
        if not raw:
            raise ValueError("GC_KEY 为空")
        if raw.startswith("{"):
            return json.loads(raw)
        p = Path(raw)
        if p.exists() and p.is_file():
            with open(p, "r", encoding="utf-8") as f:
                return json.load(f)
    raise ValueError("GC_KEY 格式不正确")


def _config_value(key: str, file_cfg: dict[str, Any], default: Any = None) -> Any:
    env_val = os.getenv(key)
    if env_val is not None and env_val != "":
        if isinstance(default, list):
            try:
                parsed = json.loads(env_val)
                if isinstance(parsed, list):
                    return parsed
            except json.JSONDecodeError:
                return [v.strip() for v in env_val.split(",") if v.strip()]
        return env_val
    if key in file_cfg and file_cfg[key] is not None:
        return file_cfg[key]
    return default


def _match_file(filename: str, include: list[str], exclude: list[str]) -> bool:
    if exclude and any(fnmatch.fnmatch(filename, pat) for pat in exclude):
        return False
    if not include:
        return True
    return any(fnmatch.fnmatch(filename, pat) for pat in include)


def _content_type(file_path: Path) -> str:
    suffixes = [s.lower() for s in file_path.suffixes]
    if suffixes and suffixes[-1] in (".br", ".gz"):
        return _content_type(file_path.with_suffix(""))
    guessed, _ = mimetypes.guess_type(str(file_path))
    ext = file_path.suffix.lower()
    if ext == ".js" or guessed in ("text/javascript", "application/x-javascript"):
        return "application/javascript"
    if guessed:
        return guessed
    fallback = {
        ".css": "text/css",
        ".svg": "image/svg+xml",
        ".json": "application/json",
        ".wasm": "application/wasm",
        ".data": "application/octet-stream",
    }
    return fallback.get(ext, "application/octet-stream")


def _content_encoding(file_path: Path) -> str | None:
    if file_path.suffix.lower() == ".gz":
        return "gzip"
    return None


def _upload_one(bucket, local_path: Path, remote_path: str) -> str | None:
    try:
        blob = Blob(remote_path, bucket)
        if local_path.suffix.lower() == ".html":
            blob.cache_control = "public, max-age=360"
        else:
            blob.cache_control = "public, max-age=31536000, immutable"
        blob.content_type = _content_type(local_path)
        enc = _content_encoding(local_path)
        if enc:
            blob.content_encoding = enc
        with open(local_path, "rb") as f:
            blob.upload_from_file(f)
        return blob.public_url or f"gs://{bucket.name}/{remote_path}"
    except Exception as e:
        print(f"    ❌ {e}", file=sys.stderr)
        return None


def _load_cdn_from_json(json_path: Path) -> dict[str, Any]:
    with open(json_path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError("cdn-config-json 必须是 JSON 对象")
    bucket = str(data.get("bucket") or data.get("BUCKET") or "").strip()
    gc_key_raw = data.get("gcKey") if data.get("gcKey") is not None else data.get("GC_KEY")
    bucket_target = str(
        data.get("bucketTarget") or data.get("BUCKET_TARGET") or "r_game"
    ).strip()
    if not bucket:
        raise ValueError("cdn 配置缺少 bucket")
    if gc_key_raw is None or (isinstance(gc_key_raw, str) and not gc_key_raw.strip()):
        raise ValueError("cdn 配置缺少 gcKey")
    return {
        "BUCKET": bucket,
        "GC_KEY": gc_key_raw,
        "BUCKET_TARGET": bucket_target or "r_game",
        "UPLOAD_INCLUDE_FILES": data.get("uploadIncludeFiles")
        or data.get("UPLOAD_INCLUDE_FILES")
        or [],
        "UPLOAD_EXCLUDE_FILES": data.get("uploadExcludeFiles")
        or data.get("UPLOAD_EXCLUDE_FILES")
        or [],
        "BUCKET_CDN_MAP": _normalize_bucket_cdn_map(
            data.get("bucketCdnMap") or data.get("BUCKET_CDN_MAP")
        ),
    }


def _find_config(explicit: str | None, output_root: Path) -> Path:
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit).expanduser())
    candidates.extend(
        [
            REPO_ROOT / "conf.rabigame.yaml",
            output_root / "conf.rabigame.yaml",
            Path.home() / "Downloads/downloaded-games/conf.rabigame.yaml",
        ]
    )
    for p in candidates:
        if p.exists():
            return p.resolve()
    raise FileNotFoundError(
        "未找到 conf.rabigame.yaml，请 cp conf.rabigame.yaml.example conf.rabigame.yaml 并填写，"
        "或指定 --config"
    )


def _collect_files(
    local_dir: Path,
    rel_prefix: str,
    bucket_target: str,
    include_files: list[str],
    exclude_files: list[str],
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    prefix = rel_prefix.strip().strip("/")
    for cur_dir, subdirs, files in os.walk(local_dir):
        subdirs[:] = [
            d
            for d in subdirs
            if d not in SKIP_DIR_NAMES and not d.startswith(".")
        ]
        cur = Path(cur_dir)
        for fn in files:
            if fn.startswith("."):
                continue
            if not _match_file(fn, include_files, exclude_files):
                continue
            local_path = cur / fn
            rel_in_game = local_path.relative_to(local_dir).as_posix()
            remote = f"{bucket_target.rstrip('/')}/{prefix}/{rel_in_game}".replace(
                "//", "/"
            )
            out.append(
                {
                    "local_path": local_path,
                    "remote_path": remote,
                    "relative_path": f"{prefix}/{rel_in_game}",
                }
            )
    return out


def main() -> int:
    parser = argparse.ArgumentParser(description="上传单个游戏目录到 GCS CDN")
    parser.add_argument("--root", required=True, help="输出根目录（绝对路径）")
    parser.add_argument(
        "--folder",
        required=True,
        help="相对输出根的游戏目录，如 stickman-hook 或 games-test/foo",
    )
    parser.add_argument("--config", help="conf.rabigame.yaml 路径（CLI 备用）")
    parser.add_argument(
        "--cdn-config-json",
        help="插件 CDN 配置 JSON 文件（bucket / gcKey / bucketTarget）",
    )
    parser.add_argument("--dev", action="store_true", help="上传到 r_game/dev 前缀")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    output_root = Path(args.root).expanduser().resolve()
    rel_prefix = args.folder.replace("\\", "/").strip("/")
    local_dir = (output_root / rel_prefix).resolve()

    if not local_dir.is_dir():
        raise FileNotFoundError(f"游戏目录不存在: {local_dir}")

    if args.cdn_config_json:
        file_cfg = _load_cdn_from_json(Path(args.cdn_config_json).expanduser().resolve())
        file_cfg = _merge_bucket_cdn_map_from_repo(file_cfg)
        conf_path = Path(args.cdn_config_json)
    else:
        conf_path = _find_config(args.config, output_root)
        file_cfg = _load_yaml(conf_path)

    bucket_name = _config_value("BUCKET", file_cfg)
    bucket_cdn_map = _normalize_bucket_cdn_map(
        _config_value("BUCKET_CDN_MAP", file_cfg, {}) or {}
    )
    cdn_base_url = _cdn_base_url(str(bucket_name), bucket_cdn_map)
    if str(bucket_name) not in bucket_cdn_map:
        print(
            f"⚠️ BUCKET_CDN_MAP 未配置 bucket「{bucket_name}」，"
            f"入口域名使用默认 {DEFAULT_CDN_HOST}",
            file=sys.stderr,
        )
    gc_key_raw = _config_value("GC_KEY", file_cfg)
    if not bucket_name:
        raise ValueError("缺少 BUCKET")
    if gc_key_raw is None:
        raise ValueError("缺少 GC_KEY")

    bucket_target = (_config_value("BUCKET_TARGET", file_cfg, "r_game") or "r_game").strip(
        "/"
    )
    if args.dev:
        bucket_target = f"{bucket_target}/dev"
    include_files = _config_value("UPLOAD_INCLUDE_FILES", file_cfg, []) or []
    exclude_files = _config_value("UPLOAD_EXCLUDE_FILES", file_cfg, []) or []

    files = _collect_files(local_dir, rel_prefix, bucket_target, include_files, exclude_files)
    if not files:
        print("⚠️ 没有可上传的文件")
        print(
            "CDN_UPLOAD_JSON="
            + json.dumps(
                {
                    "ok": False,
                    "error": "no files",
                    "folder": rel_prefix,
                    "localDir": str(local_dir),
                },
                ensure_ascii=False,
            )
        )
        return 1

    print(f"📋 配置: {conf_path}")
    print(f"📋 本地: {local_dir}")
    print(f"📋 Bucket: {bucket_name} / {bucket_target}/")
    print(f"📋 CDN 域名: {cdn_base_url}")
    print(f"📋 文件数: {len(files)}")

    def _emit_progress(**kwargs: Any) -> None:
        payload = {"folder": rel_prefix, **kwargs}
        print(
            "CDN_UPLOAD_PROGRESS=" + json.dumps(payload, ensure_ascii=False),
            flush=True,
        )

    if args.dry_run:
        for i, item in enumerate(files[:30], 1):
            print(f"  {i}. {item['remote_path']}")
        if len(files) > 30:
            print(f"  ... 另有 {len(files) - 30} 个")
        print(
            "CDN_UPLOAD_JSON="
            + json.dumps(
                {
                    "ok": True,
                    "dryRun": True,
                    "total": len(files),
                    "folder": rel_prefix,
                },
                ensure_ascii=False,
            )
        )
        return 0

    creds = Credentials.from_service_account_info(
        _parse_gc_key(gc_key_raw),
        scopes=["https://www.googleapis.com/auth/devstorage.read_write"],
    )
    client = Client(credentials=creds)
    bucket = client.bucket(bucket_name)

    success = 0
    failed = 0
    entry_url = None

    _emit_progress(
        status="running",
        phase="uploading",
        current=0,
        total=len(files),
        success=0,
        failed=0,
        currentFile="",
    )

    for idx, item in enumerate(files, 1):
        rp = item["remote_path"]
        lp = item["local_path"]
        print(f"[{idx}/{len(files)}] {rp} ... ", end="", flush=True)
        url = _upload_one(bucket, lp, rp)
        if url:
            print("✅")
            success += 1
            if rp.endswith("/index.html"):
                entry_url = f"{cdn_base_url.rstrip('/')}/{rp.lstrip('/')}"
        else:
            print("❌")
            failed += 1
        _emit_progress(
            status="running",
            phase="uploading",
            current=idx,
            total=len(files),
            success=success,
            failed=failed,
            currentFile=rp,
            entryUrl=entry_url,
        )

    result = {
        "ok": failed == 0,
        "bucket": bucket_name,
        "bucketTarget": bucket_target,
        "folder": rel_prefix,
        "localDir": str(local_dir),
        "total": len(files),
        "success": success,
        "failed": failed,
        "entryUrl": entry_url,
        "cdnBase": cdn_base_url,
        "cdnHost": bucket_cdn_map.get(str(bucket_name)) or DEFAULT_CDN_HOST,
    }
    if entry_url:
        print(f"🎮 CDN 入口: {entry_url}")
    print(
        "CDN_UPLOAD_JSON=" + json.dumps(result, ensure_ascii=False),
        flush=True,
    )
    return 0 if failed == 0 else 2


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:
        print(f"❌ {e}", file=sys.stderr)
        print(
            "CDN_UPLOAD_JSON="
            + json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False),
            flush=True,
        )
        sys.exit(1)
