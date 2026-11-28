// 拖拽影子窗口（新窗等身预览）的渲染脚本。
// 单独成文件是因为 tauri.conf.json 的 CSP 是 `script-src 'self'`，内联脚本会被挡。
(function () {
  // 标题/徽标文案由 Rust 建窗时的 initialization_script 注入（避免中文走 URL 编码）。
  var title = window.__HX_GHOST_TITLE__;
  var hint = window.__HX_GHOST_HINT__;
  var el = document.getElementById("title");
  if (el) {
    el.textContent = typeof title === "string" && title ? title : "标签";
  }
  var hintEl = document.getElementById("hint");
  if (hintEl) {
    hintEl.textContent =
      typeof hint === "string" && hint ? hint : "松手打开新窗口";
  }

  // 虚线框与角标随窗口尺寸摆放。
  function fit() {
    var w = window.innerWidth;
    var h = window.innerHeight;
    var frame = document.getElementById("frame");
    if (frame) {
      frame.setAttribute("width", String(w - 4));
      frame.setAttribute("height", String(h - 4));
    }
    var arm = 26; // 角标臂长
    var inset = 3; // 距窗口边缘
    var paths = {
      "c-tl": "M " + (inset + arm) + " " + inset + " L " + inset + " " + inset + " L " + inset + " " + (inset + arm),
      "c-tr": "M " + (w - inset - arm) + " " + inset + " L " + (w - inset) + " " + inset + " L " + (w - inset) + " " + (inset + arm),
      "c-bl": "M " + inset + " " + (h - inset - arm) + " L " + inset + " " + (h - inset) + " L " + (inset + arm) + " " + (h - inset),
      "c-br": "M " + (w - inset - arm) + " " + (h - inset) + " L " + (w - inset) + " " + (h - inset) + " L " + (w - inset) + " " + (h - inset - arm),
    };
    Object.keys(paths).forEach(function (id) {
      var node = document.getElementById(id);
      if (node) node.setAttribute("d", paths[id]);
    });
  }
  window.addEventListener("resize", fit);
  fit();
})();
