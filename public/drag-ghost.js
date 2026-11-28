// 拖拽影子窗口的标题渲染。
// 单独成文件是因为 tauri.conf.json 的 CSP 是 `script-src 'self'`，内联脚本会被挡。
(function () {
  var title = window.__HX_GHOST_TITLE__;
  var el = document.getElementById("title");
  if (el) {
    el.textContent = typeof title === "string" && title ? title : "标签";
  }
})();
