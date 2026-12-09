import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import ErrorBoundary from "./components/ErrorBoundary";
import { installGlobalLogging } from "./applog";
import { installToolbarAlpha } from "./toolbar-alpha";
import { applyMotionLevel } from "./motion";
import { installMotionOrigin } from "./motion-origin";
// 1.5.0：设计标度（间距/字号/圆角/阴影/动效/层级）必须**先于** App.css 加载，
// 这样 App.css 里 `var(--sp-3)` 这类引用才拿得到值。tokens.css 只定义变量、
// 不含任何选择器规则，加载顺序不会影响层叠结果。
import "./design/tokens.css";

// 1.4.12：全局异常钩子要在 React 挂载之前装好——首屏渲染就崩的情况
// 也要能留下记录（以前这种崩法连一条日志都没有）。
installGlobalLogging();
// 1.5.27：工具栏透明度（默认 20%，灰色打底），必须在首屏前写进 :root。
installToolbarAlpha();

// M0.4：动效档位必须在首帧之前落到 <html data-motion>，否则首屏动画已经播完。
applyMotionLevel();
installMotionOrigin();
// M9.9：窗口被呼回（老板键 / 拆窗合并）时内容从中心淡入，不硬切。
window.addEventListener("focus", () => {
  if (document.documentElement.dataset.motion === "off") return;
  document.body.classList.add("is-boss-showing");
  window.setTimeout(() => document.body.classList.remove("is-boss-showing"), 220);
});

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
