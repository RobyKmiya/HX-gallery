# 画匣 UI 设计档案（主题色单一来源）

> 1.3.0 建档。目标：以后换主题色只改一处，主窗 React、引擎工具栏 webview、设置浮层、下载面板不走样。
> 历史参考：`docs/UI-PROPOSAL-2026-11-19.md`（布局与信息密度提案）。

## 1. 真源

| 层 | 真源 | 读取方式 |
| --- | --- | --- |
| 落盘配置 | `%LOCALAPPDATA%\com.archivegallery.desktop\browser\settings.json` 的 `themeAccent`（默认 `#e8a35c` 橙） | Rust `BrowserSettings`，命令 `browser_settings_get/set` |
| React 主窗 | `src/App.css :root` 的 `--accent / --accent-strong / --accent-deep` | `App.tsx` 启动时把 `themeAccent` 写进 `document.documentElement.style` |
| 引擎 webview | `public/browser-toolbar.html`、`public/browser-settings.html` 的 `:root --accent` | Rust 建 webview 时 `initialization_script` 注入 `window.__xkTheme`；两个 JS 入口在启动时覆盖 CSS 变量；运行中改色由 `browser::apply_theme_accent` 即时 eval |
| 独立页面 | `public/download-panel.html` 已是橙色系 | 后续同样接 `__xkTheme` |

改主题色流程：只改 `settings.json` 的 `themeAccent`（或在 ⚙ / 新页 ⚙ 面板里选），**不要**再手改各 HTML 里的蓝紫色 `#7c93ff`。

## 2. 色板（1.3.0 橙色档案）

- 强调色：`--accent: #e8a35c`，悬停 `#f0b574`，深一档 `#c97a45`
- 工具栏底：`linear-gradient(180deg, #241d16, #17151a)`（新页工具栏与引擎工具栏一致）
- 面板/文字：`--panel #14161b`、`--bg-soft #101216`、`--text #eceae6`、`--muted #8b8a86`
- 功能色：危险 `#e07263`、成功 `#7fbf8f`、拖放提示 `#4c8dff`（功能色不随主题走，避免语义混淆）
- 分组色归档：`src/theme.ts` 的 `GROUP_PALETTE` → `App.css` 的 `--hx-group-*`

## 3. 已落地位置（换主题时逐项核对）

1. `src/App.css` —— 主窗所有控件、`.new-tab-toolbar`、`.net-dl-*`
2. `src/App.tsx` —— 启动应用 `themeAccent`
3. `src/components/NewTab.tsx` —— 新页工具栏 ⚙ 设置面板（含取色器）
4. `public/browser-toolbar.html/.js` —— 引擎工具栏（第二行书签栏同色）
5. `public/browser-settings.html/.js` —— 设置浮层
6. `public/download-panel.html` —— 独立下载面板（待接注入）
7. `src-tauri/src/browser.rs` —— `apply_theme_accent` / 两个 `initialization_script`
8. `src-tauri/src/d2.rs` —— `browser_settings_set` 里检测色值变化并下发

## 4. 右键菜单规范（1.3.2）

- 所有 React 页面统一用 `src/components/ContextMenu.tsx`：面板底 `--panel-raised`、`--accent` 悬停高亮、`--danger` 危险项、11px 圆角 + backdrop blur。
- 右键必须「有指向」：空白区至少给复制/导航/刷新；列表项给该条目的真实动作（打开/编辑/删除/复制链接）。
- 引擎内容页右键由 `CONTEXT_MENU_SCRIPT` 提供，**不许出现原生菜单**（原生菜单含打印会模态堵死主线程）；输入框必须补剪切/复制/粘贴/全选。
- 工具栏 webview（38/66px）里不允许画弹层：书签栏/标签栏右键一律转发宿主 React。

## 5. 快捷键与视频库（1.3.3）

- 浏览器快捷键按 Edge 官方文档补齐：Ctrl+1~8 切标签、Ctrl+9 最后一个、Ctrl+Shift+T 恢复关闭、Ctrl+D 收藏、Ctrl+Shift+B 收藏夹栏、Ctrl+Shift+O 收藏管理；设置 ⚙ 面板内同步列出。
- 视频库沿用同一套橙色档案：卡片 11px 圆角、tag 胶囊 `--accent` 12% 底、时长/已看完/收藏徽标统一深色半透明。

## 6. 下载确认与收藏夹对照（1.3.5）

- 下载前确认卡：深色半透明遮罩 + 13px 圆角卡、列表项 `--bg-soft` 底、站点用既有 `net-dl-site-chip`；
  主按钮仍是橙色，取消走 quiet。
- 库概览「收藏夹对照」：两栏等宽，画匣用收藏夹自定义色点，影匣用统一蓝点；分组名用 `--accent` 小字。

## 7. 约束

- 引擎工具栏 webview 只有 38/66px 高：**任何弹层都不能做在里面**，一律移交宿主 React（历史踩坑见 `docs/匣浏览器经验.md`）。
- 所有浮层挂 `document.documentElement`，不能挂 `body`（站点给 body 设 transform/filter 时 `position:fixed` 会退化）。
- 主题变量只允许覆盖 CSS 变量，不允许 eval 任意 JS 字符串；`apply_theme_accent` 校验 hex 后再下发。
