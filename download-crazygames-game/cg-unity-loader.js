// cg-unity-loader.js
// 薄包装：由本地 index.html 加载（作为 unity-2020.js）。
// 官方 Build/Build.loader.js 已提供 window.createUnityInstance（自带完整 Module 初始化），
// 这里只负责拿到 canvas、调用 createUnityInstance 并把配置喂给它，离线运行 Unity WebGL。
(function () {
  "use strict";

  var cfg = window.__CG_UNITY_CONFIG__ || {};
  if (!cfg.codeUrl && !cfg.frameworkUrl && !cfg.loaderUrl) {
    console.error("[cg-dl] unity: 缺少构建配置（codeUrl/frameworkUrl/loaderUrl）");
    return;
  }

  function getCanvas() {
    var canvas =
      document.querySelector("canvas") ||
      document.getElementById("unity-canvas") ||
      document.getElementById("gameCanvas");
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.id = "unity-canvas";
      var container = document.getElementById("gameContainer") || document.body;
      container.appendChild(canvas);
    }
    return canvas;
  }

  function start() {
    var canvas = getCanvas();
    if (typeof window.createUnityInstance !== "function") {
      console.error(
        "[cg-dl] createUnityInstance 未找到：请确认 index.html 已先加载 Build/Build.loader.js"
      );
      return;
    }
    window
      .createUnityInstance(
        canvas,
        cfg,
        function (progress) {
          console.log("[cg-dl] unity loading progress:", Math.round(progress * 100) + "%");
        }
      )
      .then(function (instance) {
        window.unityInstance = instance;
        console.log("[cg-dl] unity instance ready");
      })
      .catch(function (e) {
        console.error("[cg-dl] unity 实例化失败:", e && e.message);
      });
  }

  if (document.readyState === "complete" || document.readyState === "interactive") {
    start();
  } else {
    window.addEventListener("DOMContentLoaded", start);
  }
})();
