import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import ErrorBoundary from "./components/ErrorBoundary";
import { installGlobalLogging } from "./applog";

// 1.4.12：全局异常钩子要在 React 挂载之前装好——首屏渲染就崩的情况
// 也要能留下记录（以前这种崩法连一条日志都没有）。
installGlobalLogging();

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
