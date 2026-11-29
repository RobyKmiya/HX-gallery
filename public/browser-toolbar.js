// 匣浏览器 · 工具栏逻辑
//
// 独立成外部文件而不是内联 <script>：正式包 CSP 是 script-src 'self'，
// 内联脚本会被整段拦掉（开发模式 devCsp 带 'unsafe-inline' 所以看不出问题）。
// 2026-11-23 管理员反馈「刷新和地址栏看不见」的根因就在这里：JS 没执行，
// render() 不跑、按钮事件没绑定。
//
// 2026-11-24：动作改「数组队列」。原来单槽 `window.__xkReq = {...}`，两下
// 连点（连点放大、切标签后立刻刷新）后一次会直接覆盖前一次，表现就是
// 「点了没反应」；现在 push 到 `__xkReqQ`，引擎一次取走整批。
(function () {
  // 内嵌模式（工作台统一标签条接管）：内层标签条收掉，只留地址栏/导航/缩放/设置。
  if (location.search.indexOf("embedded=1") >= 0) {
    var inner = document.getElementById("tabs");
    if (inner) inner.style.display = "none";
  }

  var state = null;
  var lastStateJson = "";
  var addrFocused = false;
  var toastTimer = null;
  var bootAt = Date.now();
  var stalled = false;
  // M5①：内层标签按域名分组 + 折叠态（工具栏 webview 同源 localStorage）。
  var COLLAPSE_KEY = "hxToolbarCollapsedGroups";
  var collapsedGroups = {};
  try {
    collapsedGroups = JSON.parse(localStorage.getItem(COLLAPSE_KEY) || "{}") || {};
  } catch (e) { collapsedGroups = {}; }

  var $ = function (id) { return document.getElementById(id); };

  function req(action, extra) {
    var payload = Object.assign({ action: action }, extra || {});
    (window.__xkReqQ = window.__xkReqQ || []).push(payload);
  }

  // 引擎执行动作失败/下载入库完成时调这个（Rust 侧 eval
  // `window.__xkToast("...", "ok"|"bad")`）。
  // 工具栏只有 38px 高，弹层会被裁掉，所以提示直接显示在地址栏里：
  // bad 闪红、ok 闪绿，锁标跟着换成 ⚠ / ✓。
  window.__xkToast = function (text, kind) {
    var wrap = $("addrWrap");
    if (!wrap) return;
    var ok = kind === "ok";
    wrap.classList.remove("bad", "ok");
    wrap.classList.add(ok ? "ok" : "bad");
    var addr = $("addr");
    var lock = $("lock");
    addr.title = String(text || (ok ? "完成" : "操作失败"));
    // 锁图标换成标记：地址栏有输入时不能顶掉用户正在敲的内容，
    // 但至少要让人看见「刚才那下有结果」。
    lock.textContent = ok ? "✓" : "⚠";
    lock.style.color = ok ? "var(--ok)" : "var(--danger)";
    if (!addrFocused) addr.value = String(text || (ok ? "完成" : "操作失败"));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      wrap.classList.remove("bad", "ok");
      lock.style.color = "";
      lock.textContent = /^https:/i.test((state && state.activeUrl) || "") ? "🔒" : "◉";
      addr.title = "输入网址或搜索词，回车前往（Ctrl+L 聚焦）";
      if (!addrFocused && state) addr.value = state.activeUrl || "";
      toastTimer = null;
    }, 2400);
  };

  function domainOf(url) {
    var m = /^[a-z]+:\/\/([^/]+)/i.exec(url || "");
    return m ? m[1].replace(/^www\./i, "") : (url || "空白页");
  }

  function setTabsWidth(pct) {
    var tabs = $("tabs");
    var value = Math.round((Number(pct) || 0.44) * 100);
    tabs.style.maxWidth = Math.max(20, Math.min(70, value)) + "vw";
  }

  function render() {
    if (!state) return;
    var settings = state.settings || {};
    setTabsWidth(settings.tabsWidth);
    // M6：☆ 呼出态高亮（书签栏开着时），收藏态语义已挪到书签栏右键
    var bm = $("bookmark");
    if (bm) {
      bm.classList.toggle("bar-on", !!state.barVisible);
      bm.title = state.barVisible ? "收起收藏夹栏" : "呼出收藏夹栏";
    }
    // M6：书签栏跟随状态渲染；首次状态到达时顺手拉一次全量收藏数据
    if (bmStore.__notLoaded) {
      bmStore.__notLoaded = false;
      req("bookmark-list");
    }
    renderBookmarkBar();

    // 标签条（M5①：按域名分组 + 折叠；M5②：拖拽重排保持原 reorder action）
    var tabs = $("tabs");
    tabs.textContent = "";
    var allTabs = state.tabs || [];
    // 按域名归组，保持各标签在原数组中的相对位置；组按首次出现顺序排列。
    var groupOrder = [];
    var grouped = {};
    allTabs.forEach(function (tab) {
      var g = domainOf(tab.url);
      if (!grouped[g]) { grouped[g] = []; groupOrder.push(g); }
      grouped[g].push(tab);
    });
    // 超过一个分组才显示折叠头，避免单组时多占 38px 工具栏空间。
    var multiGroup = groupOrder.length > 1;
    groupOrder.forEach(function (groupName) {
      var members = grouped[groupName];
      if (multiGroup) {
        var head = document.createElement("div");
        var isCollapsed = collapsedGroups[groupName] === true;
        head.className = "tab-group-head" + (isCollapsed ? " is-collapsed" : "");
        head.title = (isCollapsed ? "展开" : "折叠") + "「" + groupName + "」组（" + members.length + "）";
        head.textContent = (isCollapsed ? "▸" : "▾") + " " + groupName;
        head.addEventListener("click", function () {
          collapsedGroups[groupName] = !isCollapsed;
          try { localStorage.setItem(COLLAPSE_KEY, JSON.stringify(collapsedGroups)); } catch (e) {}
          render();
        });
        tabs.appendChild(head);
        if (isCollapsed) return;
      }
      members.forEach(function (tab) {
      var index = allTabs.indexOf(tab);
      var chip = document.createElement("div");
      chip.className = "tab" + (tab.active ? " active" : "");
      chip.title = (tab.title ? tab.title + "\n" : "") + (tab.url || "");
      chip.draggable = true;

      if (tab.active && state.loading) {
        var sp = document.createElement("span");
        sp.className = "spinner";
        chip.appendChild(sp);
      }

      var label = document.createElement("span");
      label.className = "t";
      // 窄标签只显示域名：一整排「Loading…」比域名更难认。
      label.textContent = settings.showTitles === false
        ? domainOf(tab.url)
        : (tab.title || tab.url || "空白页");
      chip.appendChild(label);

      var x = document.createElement("span");
      x.className = "x";
      x.textContent = "×";
      x.title = "关闭标签";
      x.addEventListener("click", function (e) {
        e.stopPropagation();
        req("close", { tabId: tab.id });
      });
      chip.appendChild(x);

      chip.addEventListener("click", function () { req("switch", { tabId: tab.id }); });
      // 拖拽排序（类似 Edge）：拖到目标芯片上松手即换位
      chip.addEventListener("dragstart", function (e) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/plain", tab.id);
        chip.classList.add("dragging");
      });
      chip.addEventListener("dragend", function () { chip.classList.remove("dragging"); });
      chip.addEventListener("dragover", function (e) {
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        chip.classList.add("drop-target");
      });
      chip.addEventListener("dragleave", function () { chip.classList.remove("drop-target"); });
      chip.addEventListener("drop", function (e) {
        e.preventDefault();
        e.stopPropagation();
        chip.classList.remove("drop-target");
        var dragged = e.dataTransfer.getData("text/plain") || tab.id;
        if (dragged && dragged !== tab.id) req("reorder", { tabId: dragged, index: index });
      });
      tabs.appendChild(chip);
      }); // members.forEach
    }); // groupOrder.forEach

    // 地址栏：聚焦时不打断输入
    if (!addrFocused && $("addr") !== document.activeElement && !toastTimer) {
      $("addr").value = state.activeUrl || "";
      $("addr").title = state.activeUrl || "当前页面地址";
    }
    if (!addrFocused && !toastTimer) {
      $("lock").textContent = /^https:/i.test(state.activeUrl || "") ? "🔒" : "◉";
    }

    // M5③ 逃生舱：内嵌模式（引擎挂在工作台标签里）才显示「弹出为窗口」，
    // 点了让 Rust 把这批内容标签搬回独立原生窗口；独立窗口模式本就是窗口，隐藏。
    var detachBtn = $("detach");
    if (detachBtn) detachBtn.style.display = state.embedded ? "" : "none";

    // 缩放：值来自引擎状态，切换标签自动跟着变（以前工具栏自己记 zoomPct，
    // 切到另一个标签后还显示上一个标签的百分比，看着像「缩放键坏了」）。
    var pct = Math.round((Number(state.zoom) || 1) * 100);
    $("zoom").textContent = pct + "%";
    $("zoom").title = "重置 100%（当前 " + pct + "%）";

    // 刷新按钮在加载中变成停止
    var reload = $("reload");
    if (state.loading) {
      reload.textContent = "✕";
      reload.title = "停止加载";
      reload.classList.add("busy");
    } else {
      reload.textContent = "⟳";
      reload.title = "刷新（Ctrl+R / F5）";
      reload.classList.remove("busy");
    }
  }

  // 兼容两种注入形态：Rust 侧 eval("window.__xkState = {...}") 给的是对象，
  // 历史上也有过字符串形态。原来只认 string，对象被直接跳过 → state 恒 null，
  // 地址栏和标签条永远空白（2026-11-23 修）。
  function tick() {
    var raw = window.__xkState;
    var normalized = null;
    if (raw && typeof raw === "object") normalized = JSON.stringify(raw);
    else if (typeof raw === "string" && raw) normalized = raw;
    if (normalized && normalized !== lastStateJson) {
      lastStateJson = normalized;
      try {
        state = typeof raw === "object" ? raw : JSON.parse(normalized);
      } catch (e) {
        state = null;
      }
      render();
    }
    // 内容页按 Ctrl+L：引擎把焦点交给工具栏并置这个标记。
    if (window.__xkFocusAddr) {
      window.__xkFocusAddr = false;
      focusAddr();
    }
    // 引擎心跳：工具栏是唯一始终可见的窗格，通道真的死掉时必须看得见。
    // （2026-11-24 的教训：状态表没初始化，整台引擎哑掉，界面却毫无反应，
    //  从外面看就是「按钮全坏了」。）
    if (!state && Date.now() - bootAt > 3000) {
      if (!stalled) {
        stalled = true;
        var wrap = $("addrWrap");
        if (wrap) wrap.classList.add("stalled");
        if (!addrFocused) {
          $("addr").value = "引擎无响应 · 点这里重连";
          $("addr").title = "工具栏与浏览器引擎的通道没通，点一下重新握手";
        }
      }
    } else if (state && stalled) {
      stalled = false;
      var wrap2 = $("addrWrap");
      if (wrap2) wrap2.classList.remove("stalled");
      if (!addrFocused) $("addr").value = state.activeUrl || "";
    }
    window.requestAnimationFrame(function () { setTimeout(tick, 120); });
  }
  setTimeout(tick, 120);
  // 页面就绪后握手，主动拉一次全量状态（避免首帧早于注入导致空白）。
  setTimeout(function () { req("__pull"); }, 200);

  function focusAddr() {
    var addr = $("addr");
    addrFocused = true;
    addr.value = (state && state.activeUrl) || "";
    addr.focus();
    setTimeout(function () { addr.select(); }, 0);
  }

  $("back").addEventListener("click", function () { req("back"); });
  $("forward").addEventListener("click", function () { req("forward"); });
  $("reload").addEventListener("click", function () {
    // 加载中再点是「停止」，符合浏览器直觉。
    req(state && state.loading ? "stop" : "reload");
  });
  $("home").addEventListener("click", function () { req("home"); });
  // ☆ = 呼出/收起收藏夹栏（管理员 2026-11-29 拍板的新语义）；
  // 「收藏当前页」在书签栏右键菜单里。
  $("bookmark").addEventListener("click", function () { req("bar-toggle"); });
  // 新建标签不传 url：由引擎按设置决定（主页 / 空白页）。
  // 以前传的是当前页地址，点一下「+」等于复制当前标签，看着像按钮坏了。
  $("newtab").addEventListener("click", function () { req("new"); });
  $("zoomIn").addEventListener("click", function () { req("zoomIn"); });
  $("zoomOut").addEventListener("click", function () { req("zoomOut"); });
  $("zoom").addEventListener("click", function () { req("zoomReset"); });
  $("settings").addEventListener("click", function () { req("openSettings"); });

  // =====================================================================
  // M6 收藏夹栏（书签栏第二行）：文件夹折叠 + favicon + 右键管理 + 编辑面板
  // + Edge 收藏 HTML 导入导出。数据统一在 Rust browser-bookmarks.json v2，
  // 新页 React 卡片与这里是同一份数据源。
  // =====================================================================

  var bmStore = { folders: [], items: [], __notLoaded: true };
  var editTarget = null; // 正在编辑的条目

  function iconSrc(icon, url) {
    if (icon) return icon;
    // 没有图标就用域名首字母兜底（dataURL SVG，不用外网服务）
    var host = "";
    try { host = new URL(url).hostname.replace(/^www\./, ""); } catch (e) {}
    var ch = (host[0] || "?").toUpperCase();
    return "data:image/svg+xml;utf8," + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="15" height="15">' +
      '<rect width="15" height="15" rx="3" fill="#39415a"/>' +
      '<text x="7.5" y="11" font-size="9" text-anchor="middle" fill="#c9d1ee" font-family="Segoe UI">' +
      ch + '</text></svg>');
  }

  window.__xkBookmarksReady = function () {
    bmStore = window.__xkBookmarks || { folders: [], items: [] };
    renderBookmarkBar();
    refreshOpenPops();
  };

  function renderBookmarkBar() {
    var bar = $("bookmarkBar");
    if (!bar) return;
    bar.style.display = (state && state.barVisible) ? "flex" : "none";
    bar.textContent = "";
    // 文件夹 chip（点击弹下拉）
    (bmStore.folders || []).slice().sort(function (a, b) { return a.order - b.order; })
      .forEach(function (folder) {
        var chip = document.createElement("button");
        chip.className = "bm-chip folder";
        chip.innerHTML = '<span>📁</span><span class="t"></span>';
        chip.querySelector(".t").textContent = folder.name;
        chip.addEventListener("click", function (e) {
          e.stopPropagation();
          toggleFolderPop(chip, folder);
        });
        bar.appendChild(chip);
      });
    // 根条目 chip
    (bmStore.items || []).filter(function (it) { return !it.folder_id; })
      .forEach(function (it) {
        bar.appendChild(bmChip(it));
      });
    // 尾部 ＋：新建文件夹（也放进了右键菜单，这里给个快捷点）
    var add = document.createElement("button");
    add.className = "bm-add";
    add.textContent = "＋";
    add.title = "新建文件夹（右键书签栏：导入 / 导出）";
    add.addEventListener("click", function (e) {
      e.stopPropagation();
      var name = prompt("文件夹名称：");
      if (name && name.trim()) req("bookmark-add-folder", { name: name.trim() });
    });
    bar.appendChild(add);
  }

  function bmChip(item) {
    var chip = document.createElement("button");
    chip.className = "bm-chip";
    chip.title = item.url;
    var ico = document.createElement("img");
    ico.className = "ico";
    ico.src = iconSrc(item.icon, item.url);
    var t = document.createElement("span");
    t.className = "t";
    t.textContent = item.title || item.url;
    chip.appendChild(ico);
    chip.appendChild(t);
    chip.addEventListener("click", function () {
      req("open-url", { url: item.url });
    });
    chip.addEventListener("contextmenu", function (e) {
      e.preventDefault();
      e.stopPropagation();
      openItemMenu(e.clientX, e.clientY, item);
    });
    return chip;
  }

  // ---- 弹出面板（文件夹下拉 / 条目右键 / 书签栏右键共用容器） ----

  function closePops() {
    document.querySelectorAll(".bm-pop").forEach(function (pop) { pop.remove(); });
    document.removeEventListener("mousedown", popOutside, true);
  }
  function popOutside(e) {
    if (!e.target.closest || !e.target.closest(".bm-pop")) closePops();
  }
  function armPopOutside() {
    setTimeout(function () {
      document.addEventListener("mousedown", popOutside, true);
    }, 0);
  }
  function makePop(anchor) {
    closePops();
    var pop = document.createElement("div");
    pop.className = "bm-pop";
    document.body.appendChild(pop);
    var rect = anchor.getBoundingClientRect();
    pop.style.left = Math.max(4, Math.min(rect.left, window.innerWidth - 280)) + "px";
    pop.style.top = (rect.bottom + 4) + "px";
    armPopOutside();
    return pop;
  }
  // 已开着的项目弹出（数据刷新后重绘）
  function refreshOpenPops() { /* 数据更新由各处主动重渲染，这里不做强刷 */ }

  function toggleFolderPop(anchor, folder) {
    var existed = document.querySelector(".bm-pop[data-folder]");
    if (existed && existed.dataset.folder === folder.id) { closePops(); return; }
    var pop = makePop(anchor);
    pop.dataset.folder = folder.id;
    var head = document.createElement("div");
    head.className = "bm-head";
    head.innerHTML = "<span></span>";
    head.querySelector("span").textContent = "📁 " + folder.name;
    pop.appendChild(head);
    var items = (bmStore.items || []).filter(function (it) { return it.folder_id === folder.id; });
    if (!items.length) {
      var empty = document.createElement("div");
      empty.className = "bm-empty";
      empty.textContent = "这个文件夹还没有收藏";
      pop.appendChild(empty);
      return;
    }
    items.forEach(function (it) { pop.appendChild(bmRow(it)); });
  }

  function bmRow(item) {
    var row = document.createElement("div");
    row.className = "bm-row";
    var ico = document.createElement("img");
    ico.className = "ico";
    ico.src = iconSrc(item.icon, item.url);
    var t = document.createElement("span");
    t.className = "t";
    t.textContent = item.title || item.url;
    row.appendChild(ico);
    row.appendChild(t);
    row.addEventListener("mousedown", function (e) {
      e.preventDefault(); e.stopPropagation();
      closePops();
      req("open-url", { url: item.url });
    });
    return row;
  }

  function openItemMenu(x, y, item) {
    closePops();
    var pop = document.createElement("div");
    pop.className = "bm-pop";
    document.body.appendChild(pop);
    pop.style.left = Math.max(4, Math.min(x, window.innerWidth - 220)) + "px";
    pop.style.top = y + "px";
    armPopOutside();
    function act(label, fn) {
      var el = document.createElement("div");
      el.className = "bm-act";
      el.textContent = label;
      el.addEventListener("mousedown", function (e) {
        e.preventDefault(); e.stopPropagation(); closePops(); fn();
      });
      pop.appendChild(el);
    }
    act("在新标签打开", function () { req("open-url", { url: item.url }); });
    act("编辑…", function () { openEdit(item); });
    act("删除", function () { req("bookmark-remove", { key: item.id }); });
  }

  function openBarMenu(x, y) {
    closePops();
    var pop = document.createElement("div");
    pop.className = "bm-pop";
    document.body.appendChild(pop);
    pop.style.left = Math.max(4, Math.min(x, window.innerWidth - 220)) + "px";
    pop.style.top = y + "px";
    armPopOutside();
    function act(label, fn) {
      var el = document.createElement("div");
      el.className = "bm-act";
      el.textContent = label;
      el.addEventListener("mousedown", function (e) {
        e.preventDefault(); e.stopPropagation(); closePops(); fn();
      });
      pop.appendChild(el);
    }
    act("收藏当前页", function () { req("bookmark-toggle"); });
    act("新建文件夹…", function () {
      var name = prompt("文件夹名称：");
      if (name && name.trim()) req("bookmark-add-folder", { name: name.trim() });
    });
    act("导入收藏（Edge 导出的 HTML）…", pickImportFile);
    act("导出收藏（Edge 兼容 HTML）", function () { req("bookmark-export"); });
  }

  $("bookmarkBar").addEventListener("contextmenu", function (e) {
    // 条目自己的右键已 stopPropagation；走到这里就是空白处
    if (e.target.closest(".bm-chip")) return;
    e.preventDefault();
    openBarMenu(e.clientX, e.clientY);
  });

  // ---- 编辑收藏弹层 ----

  function openEdit(item) {
    editTarget = item;
    var mask = document.createElement("div");
    mask.className = "bm-edit";
    mask.id = "hxBmEdit";
    var folders = (bmStore.folders || []).slice().sort(function (a, b) { return a.order - b.order; });
    var options = ['<option value="">收藏夹栏（根）</option>'];
    folders.forEach(function (f) {
      var sel = item.folder_id === f.id ? " selected" : "";
      options.push('<option value="' + f.id + '"' + sel + "></option>");
    });
    mask.innerHTML =
      '<div class="card"><h3>编辑收藏</h3>' +
      '<label>名称</label><input id="hxBmName" />' +
      '<label>URL</label><input id="hxBmUrl" spellcheck="false" />' +
      '<label>文件夹</label><select id="hxBmFolder">' + options.join("") + "</select>" +
      '<div class="btns"><button id="hxBmCancel">取消</button>' +
      '<button id="hxBmSave" class="primary">保存</button></div></div>';
    document.body.appendChild(mask);
    mask.querySelector("#hxBmName").value = item.title || "";
    mask.querySelector("#hxBmUrl").value = item.url || "";
    // option 文本在 DOM 属性里不好内联（含 <>），逐个补
    var select = mask.querySelector("#hxBmFolder");
    folders.forEach(function (f, i) { select.options[i + 1].textContent = f.name; });
    mask.querySelector("#hxBmCancel").addEventListener("click", function () { mask.remove(); });
    mask.addEventListener("mousedown", function (e) { if (e.target === mask) mask.remove(); });
    mask.querySelector("#hxBmSave").addEventListener("click", function () {
      req("bookmark-update", {
        id: editTarget.id,
        title: mask.querySelector("#hxBmName").value.trim(),
        url: mask.querySelector("#hxBmUrl").value.trim(),
        folderId: select.value,
      });
      mask.remove();
    });
  }

  // ---- Edge 收藏 HTML 导入（Netscape 格式，前端解析后提交） ----

  var importInput = null;
  function pickImportFile() {
    if (!importInput) {
      importInput = document.createElement("input");
      importInput.type = "file";
      importInput.accept = ".html,.htm,text/html";
      importInput.style.display = "none";
      importInput.addEventListener("change", function () {
        var file = importInput.files && importInput.files[0];
        if (!file) return;
        var reader = new FileReader();
        reader.onload = function () { importNetscape(String(reader.result || "")); };
        reader.readAsText(file);
        importInput.value = "";
      });
      document.body.appendChild(importInput);
    }
    importInput.click();
  }

  function importNetscape(html) {
    try {
      var doc = new DOMParser().parseFromString(html, "text/html");
      var folders = [];
      var standalone = [];
      var topDl = doc.querySelector("dl");
      if (!topDl) { window.__xkToast && window.__xkToast("没解析到收藏数据", "bad"); return; }
      function parseDt(dlEl, intoFolder) {
        var children = dlEl.children;
        var pendingFolderName = null;
        for (var i = 0; i < children.length; i++) {
          var node = children[i];
          var tag = node.tagName ? node.tagName.toLowerCase() : "";
          if (tag === "h3") {
            pendingFolderName = (node.textContent || "").trim();
          } else if (tag === "a") {
            var url = node.getAttribute("href") || "";
            if (!/^https?:/i.test(url)) continue;
            var item = {
              id: "",
              url: url,
              title: (node.textContent || "").trim().slice(0, 120) || url,
              folder_id: null,
              icon: node.getAttribute("icon") || null,
              ts: Number(node.getAttribute("add_date")) || 0,
            };
            if (intoFolder) { intoFolder.items.push(item); }
            else { standalone.push(item); }
          } else if (tag === "dl") {
            // H3 后面紧跟的子 DL：开一个文件夹收进去
            var folder = { name: pendingFolderName || "导入文件夹", items: [] };
            pendingFolderName = null;
            parseDt(node, folder);
            if (folder.items.length) folders.push(folder);
          } else if (tag === "p") {
            continue;
          }
        }
      }
      parseDt(topDl, null);
      if (!folders.length && !standalone.length) {
        window.__xkToast && window.__xkToast("HTML 里没有可导入的链接", "bad");
        return;
      }
      req("bookmark-import", { folders: folders, standalone: standalone });
    } catch (err) {
      window.__xkToast && window.__xkToast("解析失败：" + err.message, "bad");
    }
  }

  // 导出：Rust 拼 Netscape HTML 推回，这里触发下载
  window.__xkExportHtml = function (html) {
    try {
      var blob = new Blob([html], { type: "text/html" });
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "favorites_" + new Date().toISOString().slice(0, 10).replace(/-/g, "_") + ".html";
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { a.remove(); }, 200);
    } catch (e) {}
  };
  // M5③ 逃生舱：内嵌引擎一键弹出为独立原生窗口。
  var detachBtn = $("detach");
  if (detachBtn) detachBtn.addEventListener("click", function () { req("detach"); });

  var addr = $("addr");
  addr.addEventListener("focus", function () {
    // 通道卡住时点地址栏 = 手动重握手（引擎 __pull 会无条件重推全量状态）。
    if (stalled) {
      stalled = false;
      bootAt = Date.now();
      var wrap = $("addrWrap");
      if (wrap) wrap.classList.remove("stalled");
      req("__pull");
    }
    addrFocused = true;
    addr.value = (state && state.activeUrl) || "";
    setTimeout(function () { addr.select(); }, 0);
  });
  addr.addEventListener("blur", function () {
    addrFocused = false;
    addr.value = (state && state.activeUrl) || "";
  });
  addr.addEventListener("keydown", function (e) {
    if (e.key === "Enter") {
      e.preventDefault();
      var v = addr.value.trim();
      if (!v) return;
      addrFocused = false;
      // 不再前端拼 https://：引擎会判断是网址还是搜索词（搜索走设置里的模板）。
      req("nav", { url: v });
      addr.blur();
    } else if (e.key === "Escape") {
      addrFocused = false;
      addr.value = (state && state.activeUrl) || "";
      addr.blur();
    }
  });

  // 焦点在工具栏上时的快捷键（焦点在网页里由内容页脚本接管）。
  document.addEventListener("keydown", function (e) {
    var ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && !e.altKey) {
      var k = (e.key || "").toLowerCase();
      if (k === "t") { e.preventDefault(); req("new"); return; }
      if (k === "w") { e.preventDefault(); req("close"); return; }
      if (k === "r") { e.preventDefault(); req("reload"); return; }
      if (k === "l") { e.preventDefault(); focusAddr(); return; }
      if (k === "=" || k === "+") { e.preventDefault(); req("zoomIn"); return; }
      if (k === "-") { e.preventDefault(); req("zoomOut"); return; }
      if (k === "0") { e.preventDefault(); req("zoomReset"); return; }
      if (k === ",") { e.preventDefault(); req("openSettings"); return; }
      // Ctrl+Tab：循环切换标签（管理员 2026-11-28：单键循环，Ctrl+Shift 组合全砍）
      if (k === "tab") { e.preventDefault(); req("nextTab"); return; }
    }
    if (e.altKey && !e.ctrlKey && e.key === "ArrowLeft") { e.preventDefault(); req("back"); return; }
    if (e.altKey && !e.ctrlKey && e.key === "ArrowRight") { e.preventDefault(); req("forward"); return; }
    // Alt+E：元素屏蔽（工具栏这边转给页面执行，见引擎 pickElement）
    if (e.altKey && !e.ctrlKey && !e.shiftKey && (e.key || "").toLowerCase() === "e") {
      e.preventDefault(); req("pickElement"); return;
    }
    // Alt+H：回主页
    if (e.altKey && !e.ctrlKey && !e.shiftKey && (e.key || "").toLowerCase() === "h") {
      e.preventDefault(); req("home"); return;
    }
    // F12 / Ctrl+Shift+I：开发者工具
    if (e.key === "F12" || (e.ctrlKey && e.shiftKey && (e.key || "").toLowerCase() === "i")) {
      e.preventDefault(); req("devtools"); return;
    }
    if (e.key === "F5") { e.preventDefault(); req("reload"); }
  });

  render();
})();
