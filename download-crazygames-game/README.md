# download-crazygames-game

Chrome 插件（Manifest V3），用于在 CrazyGames 游戏页面实时监听并下载：

- `index.html`（本地可离线运行的入口页）
- 入口页引用的核心资源（js / css / data / wasm / unityweb / bundle 等）

## 工作原理

CrazyGames 游戏分三层：

1. **门户页**：`https://www.crazygames.com/game/<slug>`
2. **壳页**：`https://games.crazygames.com/<locale>/<slug>/index.html`，内含 `var options = {...}`
3. **真实入口**：
   - html5：`options.loaderOptions.url`（如 `https://<slug>.game-files.crazygames.com/<slug>/<ver>/index.html`）
   - unity2022：`options.loaderOptions.unityLoaderUrl` + `options.unityConfigOptions`（在 `files.crazygames.com`）

插件通过 CDP 抓取的壳页 HTML 解析 `var options`，**直接得到 loader 类型与真实游戏入口**，无需轮询 iframe。

- html5：把真实入口 HTML 重写（剥离 CrazyGames SDK、改写资源为本地相对路径、注入 `crazygames-sdk-stub.js`）后写入 `index.html`。
- unity2022：根据 `unityConfigOptions` 生成 `index.html`，由 `unity-2020.js` 调用 `createUnityInstance` 离线运行。

`crazygames-sdk-stub.js` 注入 `window.CrazyGames.SDK`（v3）与 `window.CrazySDK`（v2 兼容），让游戏离线时广告 / 加载接口静默可用。

## 使用方法

点击扩展图标打开**弹出窗口**。

### 本地写盘服务（推荐，无下载弹窗）

1. 启动本地服务（只需一次，保持运行）：

```bash
# 在仓库根目录（推荐）
npm run cg-server

# 或
cd __cg-dl-server__ && npm start
```

2. 在弹窗中勾选「使用本地服务写盘」，填写：
   - **服务地址**：`http://127.0.0.1:22223`（默认）
   - **输出根目录**：例如 `/Users/you/work/chajian`（绝对路径）
3. 点击「检测本地服务」确认连接正常。

服务写盘前检查文件是否已存在：**已存在则跳过**，不存在才从 CDN 下载。

### 抓取游戏

1. 打开 `chrome://extensions/`，开启「开发者模式」，加载已解压的扩展程序，选中本目录
2. 打开游戏页，例如：<https://www.crazygames.com/game/moto-x3m>
3. 点击插件按钮，选择「开始监听当前标签页」
4. 刷新页面并正常进入游戏（壳页加载后插件会自动解析入口）
5. 插件实时监听当前标签页的核心请求并持续下载
6. 检测到入口 HTML 后**自动生成** `index.html`（本地已有则跳过）
7. 完成后点击「停止监听并写入清单」

## 输出目录

资源写到 `{输出根目录}/{游戏名}/`（由 slug 决定目录名）。例如 `moto-x3m`：

- `{游戏名}/index.html`
- `{游戏名}/crazygames-sdk-stub.js`
- `{游戏名}/master-loader.js`
- `{游戏名}/unity-2020.js`（unity 游戏）
- `{游戏名}/assets-manifest.json`
- `{游戏名}/__info_assets__/meta.json` 等门户元数据

`assets-manifest.json` 在下载过程中**自动合并写入**（约每 3 秒，或停止监听时）；多次写入会按 `localPath` / `sourceUrl` 合并，不会整文件覆盖。`gameUrl` 顶层字段为游戏 CDN 根地址，供 **fix_crazygames_resources** 补全 404 使用。

## 404 资源补全

本地运行游戏后若仍有 404，请配合 **fix_crazygames_resources** 扩展：共用同一 `npm run cg-server` 与输出根目录，弹窗点「读 manifest」填充 CDN 地址后开始监听即可。详见 `../fix_crazygames_resources/README.md`。

## 监听范围

优先下载更接近游戏核心的资源：`index.html`、js / mjs / css、json / wasm / data / unityweb / bundle / mem，以及路径含 `Build/`、`loader`、SDK 的请求。默认过滤广告、统计、追踪类请求。
