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

/** 1.3.5 M7-B2：画匣 / 影匣收藏夹并排对照（只读）。 */
interface MergedCollections {
  picture: {
    id: number;
    name: string;
    count: number;
    isDefault: boolean;
    icon: string;
    color: string;
  }[];
  video: {
    root: string;
    error: string;
    items: { id: number; name: string; group: string; kind: string; count: number }[];
  };
}

function human(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${bytes} B`;
}

/** 影匣收藏夹按 group_name 分组（空分组归到「未分组」）。 */
function groupVideo(items: MergedCollections["video"]["items"]) {
  const groups: { name: string; items: MergedCollections["video"]["items"] }[] = [];
  for (const item of items) {
    const name = item.group.trim() || "未分组";
    const bucket = groups.find((entry) => entry.name === name);
    if (bucket) bucket.items.push(item);
    else groups.push({ name, items: [item] });
  }
  return groups;
}

export default function LibraryOverviewDialog({ onClose }: { onClose: () => void }) {
  const [data, setData] = useState<Overview | null>(null);
  const [merged, setMerged] = useState<MergedCollections | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    notifyModalOpen();
    void api.libraryOverview().then(setData).catch((e) => setError(String(e)));
    // 影匣侧独立失败不影响画匣统计，错误只落在 merged.video.error 里。
    void api.collectionsOverview().then(setMerged).catch(() => {});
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
            <section className="lo-collections">
              <h3>收藏夹对照</h3>
              <p className="modal-hint">
                两边各存各的库，这里只做并排对照，不合并、不复制条目。
              </p>
              {!merged ? (
                <p className="lo-loading">正在读取收藏夹…</p>
              ) : (
                <>
                  <div className="lo-col-pair">
                    <div className="lo-col-pane">
                      <header>
                        <span>画匣</span>
                        <em>{merged.picture.length} 个</em>
                      </header>
                      {merged.picture.length === 0 ? (
                        <p className="modal-hint">还没有收藏夹。</p>
                      ) : (
                        merged.picture.map((collection) => (
                          <div className="lo-col-row" key={collection.id}>
                            <span
                              className="lo-col-dot"
                              style={{ background: collection.color }}
                            />
                            <span className="lo-col-name">
                              {collection.name}
                              {collection.isDefault ? <em>默认</em> : null}
                            </span>
                            <span className="lo-col-count">{collection.count}</span>
                          </div>
                        ))
                      )}
                    </div>
                    <div className="lo-col-pane">
                      <header>
                        <span>影匣</span>
                        <em>{merged.video.items.length} 个</em>
                      </header>
                      {merged.video.error ? (
                        <p className="lo-col-error">{merged.video.error}</p>
                      ) : null}
                      {groupVideo(merged.video.items).map((group) => (
                        <div className="lo-col-group" key={group.name}>
                          <span className="lo-col-group-name">{group.name}</span>
                          {group.items.map((collection) => (
                            <div className="lo-col-row" key={collection.id}>
                              <span className="lo-col-dot is-video" />
                              <button
                                type="button"
                                className="lo-col-name lo-col-link"
                                title="在视频库中打开这个收藏夹"
                                onClick={() => {
                                  window.dispatchEvent(
                                    new CustomEvent("huaxia:open-video-collection", {
                                      detail: collection.id,
                                    }),
                                  );
                                  onClose();
                                }}
                              >
                                {collection.name}
                              </button>
                              <span className="lo-col-count">{collection.count}</span>
                            </div>
                          ))}
                        </div>
                      ))}
                    </div>
                  </div>
                  {merged.video.root ? (
                    <p className="lo-col-root">影匣库：{merged.video.root}</p>
                  ) : null}
                </>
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
