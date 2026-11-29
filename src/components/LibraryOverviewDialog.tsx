/**
 * 1.3.2 M7-B：库管理概览（只读）。
 *
 * 目标不是再做一个统计页，而是「融合」的第一块见面礼：把画匣库里到底有什么
 * 一眼说清——画集数 / 总页数 / 占用 / 标签 / 合集 + 最近入库。全部只读 SQL，
 * 不扫描目录、不改任何文件，打开即用。
 */
import { useEffect, useState } from "react";
import { api } from "../api";
import { notifyModalClose, notifyModalOpen } from "../modalBus";

interface Overview {
  archives: number;
  pages: number;
  bytes: number;
  tags: number;
  collections: number;
  recent: { id: number; title: string; pages: number; bytes: number }[];
}

function human(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

export default function LibraryOverviewDialog({ onClose }: { onClose: () => void }) {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    notifyModalOpen();
    void api.libraryOverview().then(setData).catch((e) => setError(String(e)));
    return () => notifyModalClose();
  }, []);

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal library-overview" onClick={(e) => e.stopPropagation()}>
        <header className="modal-title-row">
          <div>
            <h2>库概览</h2>
            <p className="modal-hint">只读统计，不会扫描或修改任何文件。</p>
          </div>
          <button type="button" className="icon-button" onClick={onClose} aria-label="关闭">
            ×
          </button>
        </header>
        {error ? <p className="net-dl-error">{error}</p> : null}
        {!data ? (
          <p className="lo-loading">正在统计…</p>
        ) : (
          <>
            <div className="lo-cards">
              {[
                ["画集", data.archives.toLocaleString(), "本"],
                ["总页数", data.pages.toLocaleString(), "页"],
                ["占用空间", human(data.bytes), ""],
                ["标签", data.tags.toLocaleString(), "个"],
                ["合集", data.collections.toLocaleString(), "个"],
              ].map(([label, value, unit]) => (
                <div className="lo-card" key={label}>
                  <span className="lo-card-label">{label}</span>
                  <strong className="lo-card-value">{value}</strong>
                  {unit ? <span className="lo-card-unit">{unit}</span> : null}
                </div>
              ))}
            </div>
            <section className="lo-recent">
              <h3>最近入库</h3>
              {data.recent.length === 0 ? (
                <p className="modal-hint">库里还没有画集。</p>
              ) : (
                data.recent.map((row) => (
                  <div className="lo-recent-row" key={row.id}>
                    <span className="lo-recent-title">{row.title}</span>
                    <span className="lo-recent-meta">
                      {row.pages} 页 · {human(row.bytes)}
                    </span>
                  </div>
                ))
              )}
            </section>
          </>
        )}
        <footer className="modal-actions">
          <button type="button" className="btn" onClick={onClose}>
            关闭
          </button>
        </footer>
      </div>
    </div>
  );
}
