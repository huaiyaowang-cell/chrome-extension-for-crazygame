# Fix CrazyGames Resources（404 资源补全）

在本地运行 **download-crazygames-game** 下载的 CrazyGames 游戏时，监听页面 **404**，从远程 CDN 拉取缺失文件并写入与下载器相同的目录。

## 与 download-crazygames-game 配合使用

| 配置项 | download-crazygames-game | fix_crazygames_resources |
|--------|--------------------------|--------------------------|
| 本地服务 | `npm run cg-server`（根目录） | **共用** |
| 输出根目录 | 弹窗「输出根目录」 | **共用** `cgSinkSettings` |
| 游戏目录 | `{输出根目录}/<游戏名>/` | 与下载器同一输出根目录，游戏名一致 |

落盘路径：`{输出根目录}/<游戏名>/<相对路径>`

每次成功补全 404 资源后，会**合并写入**同目录下的 `assets-manifest.json`（不覆盖已有条目）。

## 使用步骤

点击工具栏中的扩展图标会打开**独立控制窗口**，并登记当时所在的浏览器标签作为目标页（切换游戏、开始监听等操作都针对该标签）。界面分为 **监听 / 游戏库 / 设置** 三个分页；顶部状态条显示本地服务、预览与绑定标签。

1. **启动本地服务**

```bash
npm run cg-server
```

2. **加载两个扩展**：`download-crazygames-game`、`fix_crazygames_resources`

3. **用 download-crazygames-game 下载游戏**（或已有 `{输出根目录}/<游戏名>/` 目录）

4. **本地游戏库**：打开控制面板后每 **5 秒**自动刷新列表（需已启用本地服务并填写输出根目录）。分类来自 [Rabigame API](https://api.rabigame.fun/api/v1/categories)；「设置分类」写入 `meta.json` 的 `category`。CDN 上传成功后会写入 `meta.json` 的 `cdnEntryUrl`（游戏 CDN 入口地址）。仅有 `index.html` 但缺少 `crazygames-sdk-stub.js` 等配套文件时显示为 🔒 未就绪。

5. **本地预览服务**（二选一）

- 弹窗 **「本地预览服务」** → 填写端口 → **启动服务**（在输出根目录运行 `python3 -m http.server`）
- 或手动：`cd <输出根> && python3 -m http.server 8090`

访问示例：`http://127.0.0.1:8090/<游戏目录>/`

6. **配置 fix_crazygames_resources 弹窗**

   - 勾选「使用本地服务」
   - 输出根目录与 download-crazygames-game **相同**

7. **开始监听**（在本地游戏目录页，如 `http://127.0.0.1:8090/moto-x3m/`）
   - 自动读取该目录下 `assets-manifest.json` 的 `gameUrl`（去掉 `/index.html` 及 query）作为 CDN 根地址
   - 自动填入 `gameName`
   - 监听过程中切换至其他游戏页 URL 时，会再次自动同步
   - 刷新游戏页 → 404 自动补全到本地

## 上传游戏到 CDN

GCS 凭证在 **fix_crazygames_resources 弹窗 →「CDN 上传（GCS）」** 中配置（保存在扩展 `chrome.storage.local`，不会提交到 git）：

| 字段 | 说明 |
|------|------|
| BUCKET | GCS bucket 名称 |
| GC_KEY | service account **JSON 对象**（推荐粘贴整段），或本机 `.json` 文件绝对路径 |
| BUCKET_TARGET | 桶内前缀，默认 `r_game` |
| BUCKET_CDN_MAP | bucket → CDN 域名 JSON，用于生成上传完成后的入口地址 |
| dev 勾选 | 上传到 `r_game/dev` 前缀 |

支持 **导出 / 导入** CDN 配置（JSON 文件，含 GC_KEY，请妥善保管）。上传时弹窗会显示 **进度条**；完成后可查看并复制 **游戏 CDN 入口地址**。也可参考仓库根 `conf.rabigame.yaml.example` 中的字段名，手动填入弹窗。

1. 安装 Python 依赖：`npm run upload:cdn:deps`（自动选用 `python3` 或 `python`；也可用 `CG_PYTHON=python npm run cg-server` 指定解释器）
2. 填写并点击「保存 CDN 配置」
3. 弹窗「本地游戏库」→ **点击头像**上传；**Shift+点击**本地预览
4. 上传进度见 `npm run cg-server` 终端；完成后 CDN 入口按 `BUCKET` 在 `BUCKET_CDN_MAP` 中查域名，例如 `https://rabigame.fun/r_game/<游戏>/index.html` 或 `https://puzzle.rabigame.fun/r_game/...`

## 说明

- 仅处理**本地游戏页**（localhost / 127.0.0.1 / 局域网 / `file:`）上的 404
- **CDN 根地址**：来自 `assets-manifest.json` 的 `gameUrl`（去掉 `/index.html` 及文件名后缀）
- 关闭「使用本地服务」时回退为 `chrome.downloads`（可能弹窗）
- 404 补全对 URL 下载使用 `overwrite: true`，确保能覆盖损坏/占位文件
