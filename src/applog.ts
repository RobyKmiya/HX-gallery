/**
 * 1.4.12：前端日志桥（管理员点名「没有日志补充日志方便调试修改」）。
 *
 * 白屏闪退发生在 WebView 里，Rust 侧的 `crash.log` 一条都收不到——
 * 因为 release 是 `panic=abort`，前端崩根本走不到 Rust。所以这里把
 * 前端能观察到的异常全部回传到同一个 `app.log`：
 *
 * - `window.onerror`：未捕获异常（含文件名、行号、列号）；
 * - `unhandledrejection`：没 catch 的 Promise（IPC 失败最常见）；
 * - 白屏探针：主界面挂载后定时检查根节点是否还有内容，空了就记一条；
 * - `log()` / `warn()` / `error()`：业务代码主动记关键交互。
 *
 * 纪律：日志本身绝不能拖慢界面——回传是 fire-and-forget，
 * 失败静默吞掉（日志发不出去不该再引发一次异常）。
 */
import { invoke } from "@tauri-apps/api/core";

type Level = "info" | "warn" | "error";

/** 回传一条日志。永不抛错、永不 await。 */
export function log(level: Level, tag: string, message: string): void {
  void invoke("log_frontend", { level, tag, message }).catch(() => {
    // IPC 还没就绪（首屏极早期）时静默丢弃——日志发不出去不该再引发异常。
  });
}

export const info = (tag: string, message: string) => log("info", tag, message);
export const warn = (tag: string, message: string) => log("warn", tag, message);
export const error = (tag: string, message: string) => log("error", tag, message);

/** 记一段操作的耗时（超过阈值才记，避免刷屏）。 */
export function timed<T>(tag: string, op: () => T, thresholdMs = 200): T {
  const started = performance.now();
  const result = op();
  const elapsed = performance.now() - started;
  if (elapsed >= thresholdMs) {
    warn(tag, `耗时 ${Math.round(elapsed)}ms（超过 ${thresholdMs}ms 阈值）`);
  }
  return result;
}

/** 异步版本：失败时记 ERROR。 */
export async function timedAsync<T>(
  tag: string,
  op: () => Promise<T>,
  thresholdMs = 200,
): Promise<T> {
  const started = performance.now();
  try {
    const result = await op();
    const elapsed = performance.now() - started;
    if (elapsed >= thresholdMs) {
      warn(tag, `耗时 ${Math.round(elapsed)}ms（超过 ${thresholdMs}ms 阈值）`);
    }
    return result;
  } catch (failure) {
    const elapsed = performance.now() - started;
    error(tag, `失败（${Math.round(elapsed)}ms）：${String(failure)}`);
    throw failure;
  }
}

/**
 * 等 Tauri IPC 就绪再发日志。
 *
 * `installGlobalLogging()` 在 React 挂载前调用，那时 `window.__TAURI_INTERNALS__`
 * 可能还没注入（WebView2 的初始化脚本比我们的模块晚一点跑），
 * 直接 invoke 会抛「window.__TAURI_INTERNALS__ is undefined」并被 catch 吞掉。
 * 这里轮询等它就绪，最多等 5 秒。
 */
function whenIpcReady(callback: () => void): void {
  const ready = () =>
    typeof (window as unknown as { __TAURI_INTERNALS__?: unknown })
      .__TAURI_INTERNALS__ !== "undefined";
  if (ready()) {
    callback();
    return;
  }
  let attempts = 0;
  const timer = window.setInterval(() => {
    attempts += 1;
    if (ready()) {
      window.clearInterval(timer);
      callback();
    } else if (attempts > 50) {
      // 5 秒还没就绪：放弃（不是 Tauri 环境，或 IPC 真的坏了）。
      window.clearInterval(timer);
    }
  }, 100);
}

let installed = false;

/**
 * 装上全局异常钩子。`main.tsx` 里调一次即可。
 *
 * 白屏探针：主界面挂载后每 3 秒看一眼 `#root` 有没有子节点。
 * 空了说明 React 树整个崩了（渲染异常被吞、或 WebView 重载），
 * 这时记一条 ERROR——下次闪退至少知道「什么时候、崩之前最后在干什么」。
 */
export function installGlobalLogging(): void {
  if (installed) return;
  installed = true;

  window.addEventListener("error", (event) => {
    const target = event.target as HTMLElement | null;
    // 资源加载失败（img/script）也走 error 事件，但 target 不是 window。
    if (target && target !== (window as unknown as HTMLElement)) {
      const src = (target as HTMLImageElement).src ?? "";
      // 图片加载失败太常见（封面缺失），只记 warn 且不带堆栈。
      warn("resource", `${target.tagName} 加载失败：${src.slice(0, 200)}`);
      return;
    }
    error(
      "window.onerror",
      `${event.message} @ ${event.filename}:${event.lineno}:${event.colno}`,
    );
  });

  window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    const text =
      reason instanceof Error
        ? `${reason.name}: ${reason.message}\n${reason.stack ?? ""}`
        : String(reason);
    error("unhandledrejection", text.slice(0, 2000));
  });

  // 白屏探针：只在主界面出现后开始盯。
  let blankStreak = 0;
  window.setInterval(() => {
    const root = document.getElementById("root");
    if (!root) return;
    const hasContent = root.childElementCount > 0;
    if (hasContent) {
      if (blankStreak > 0) {
        info("blank-probe", `界面已恢复（连续空白 ${blankStreak} 次）`);
        blankStreak = 0;
      }
      return;
    }
    blankStreak += 1;
    if (blankStreak === 2) {
      error("blank-probe", "主界面连续 6 秒没有内容——疑似白屏");
    }
  }, 3000);

  /*
    首屏日志延迟发：等 IPC 就绪 + 主界面挂载后再发第一条，
    确认日志链路是通的（以前直接发会因 IPC 未就绪被静默丢弃）。
  */
  whenIpcReady(() => {
    window.setTimeout(() => {
      info("boot", `前端已加载 ${location.href}`);
    }, 800);
  });
}
