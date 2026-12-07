import { AlertIcon, FolderIcon, ImportIcon, LogoIcon, StarIcon } from "./Icons";

interface WelcomeProps {
  lastLibraryPath: string | null;
  error: string | null;
  busy: boolean;
  onChoose: () => void;
}

export default function Welcome({
  lastLibraryPath,
  error,
  busy,
  onChoose,
}: WelcomeProps) {
  return (
    <div className="welcome-shell">
      <div className="welcome-glow welcome-glow-a" />
      <div className="welcome-glow welcome-glow-b" />

      <main className="welcome-card">
        <div className="welcome-brand hx-beat-1">
          <span className="brand-mark brand-mark-large">
            <LogoIcon width={22} height={22} />
          </span>
          <span>影画匣</span>
        </div>

        <p className="welcome-eyebrow hx-beat-1">LOCAL ARCHIVE GALLERY</p>
        <h1 className="hx-beat-1">
          把散落的压缩包，
          <br />
          收进一座本地画廊。
        </h1>
        <p className="welcome-lead hx-beat-3">
          选择或新建一个库目录。画集会以原始压缩包保存在其中，封面、评分和索引都会跟着库一起走。
        </p>

        <div className="welcome-features hx-beat-3">
          <div className="welcome-feature">
            <ImportIcon />
            <div>
              <strong>复制入库</strong>
              <span>源文件保留，自动去重</span>
            </div>
          </div>
          <div className="welcome-feature">
            <FolderIcon />
            <div>
              <strong>本地索引</strong>
              <span>不联网，不上传任何文件</span>
            </div>
          </div>
          <div className="welcome-feature">
            <StarIcon />
            <div>
              <strong>封面与评分</strong>
              <span>百分制评分，默认 60 分</span>
            </div>
          </div>
        </div>

        {error && (
          <div className="welcome-alert" role="alert">
            <AlertIcon />
            <span>{error}</span>
          </div>
        )}

        {lastLibraryPath && (
          <div className="welcome-last hx-beat-3" title={lastLibraryPath}>
            上次的库：<code>{lastLibraryPath}</code>
          </div>
        )}

        <button
          className="btn btn-primary btn-large welcome-action hx-beat-2"
          onClick={onChoose}
          disabled={busy}
        >
          {busy ? <span className="spinner spinner-light" /> : <FolderIcon />}
          {busy ? "正在打开…" : "选择画廊库目录"}
        </button>

        <div className="welcome-steps hx-beat-3">
          <span><b>1</b> 选库目录</span>
          <span className="welcome-steps-sep">→</span>
          <span><b>2</b> 拖入压缩包</span>
          <span className="welcome-steps-sep">→</span>
          <span><b>3</b> 双击开看</span>
        </div>

        <p className="welcome-foot hx-beat-3">
          完全离线 · 压缩包只读 · 元数据保存在库目录的 .gallery 中 · 详细说明见「设置 → 新手教程」
        </p>
      </main>
    </div>
  );
}
