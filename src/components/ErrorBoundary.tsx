import { Component, type ErrorInfo, type ReactNode } from "react";

/**
 * 白屏兜底（1.4.25）。
 *
 * 之前渲染期抛异常 = 整个界面变白，只能强杀进程；日志里只剩一条 unhandled error，
 * 用户看不到任何可操作的东西。这里把「崩在哪、怎么自救」直接摆到屏幕上：
 * 展示错误摘要 + 组件栈首行 + 三个出口（重试渲染 / 重新加载 / 复制错误）。
 *
 * 刻意不自动 reload：白屏往往由坏数据触发，自动重载会变成死循环；
 * 交给人决定，重试一次仍崩再看日志。
 */
interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
  info: ErrorInfo | null;
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null, info: null };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    this.setState({ info });
    // 全局日志钩子已装（applog.installGlobalLogging），这里补一条带组件栈的记录
    try {
      console.error("[白屏兜底]", error, info.componentStack);
    } catch {
      // 日志系统自身崩了也不该二次抛
    }
  }

  private copyDetail = () => {
    const { error, info } = this.state;
    const text = [
      `时间：${new Date().toLocaleString()}`,
      `错误：${error?.name ?? "Error"}: ${error?.message ?? "未知"}`,
      `栈：${error?.stack ?? "（无）"}`,
      `组件栈：${info?.componentStack ?? "（无）"}`,
    ].join("\n");
    void navigator.clipboard.writeText(text).catch(() => {});
  };

  render() {
    const { error, info } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="crash-screen" role="alert">
        <div className="crash-card">
          <p className="crash-eyebrow">界面渲染出错</p>
          <h1>画匣刚才没画出来</h1>
          <p className="crash-hint">
            你的库和文件都没动，这只是界面这一层崩了。先试「重试」；还不行就「重新加载」；
            反复出现的话点「复制错误」发给维护者，日志在 设置 → 诊断 里能看。
          </p>
          <pre className="crash-detail">
            {error.name}: {error.message}
            {info?.componentStack
              ? `\n${info.componentStack.split("\n").slice(1, 6).join("\n")}`
              : ""}
          </pre>
          <div className="crash-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => this.setState({ error: null, info: null })}
            >
              重试
            </button>
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => window.location.reload()}
            >
              重新加载
            </button>
            <button type="button" className="btn btn-quiet" onClick={this.copyDetail}>
              复制错误
            </button>
          </div>
        </div>
      </div>
    );
  }
}
