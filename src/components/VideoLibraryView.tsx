/**
 * 1.3.3 M7-B：影匣视频库（同源只读）。
 *
 * 铁律：视频仍在影匣库原位（F:\...\Supervideo），这里只读同一份 vault.db，
 * 不复制、不转码、不另建库。条目信息管理继续由影匣负责；画匣只负责
 * 「下过的视频在哪、是什么、带什么 tag」一眼看清。
 *
 * tag 以影匣 tag_text 为准（旧数据 tag 跑进备注时后端兜底解析），备注单独展示。
 */
import { useEffect, useMemo, useState } from "react";
import { api, vhumbUrl } from "../api";
import { notifyModalClose, notifyModalOpen } from "../modalBus";
import ContextMenu, { SEP, item as menuItem } from "./ContextMenu";

interface VideoItem {
  id: number;
  path: string;
  name: string;
  duration: number;
  width: number;
  height: number;
  bytes: number;
  rating: number;
  progress: number;
  completed: boolean;
  favorite: boolean;
  note: string;
  tags: string[];
  thumb: string;
  added_at: number;
}

function humanBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`;
  return `${(bytes / 1024).toFixed(0)} KB`;
}

function humanDuration(seconds: number): string {
  if (!seconds || seconds <= 0) return "—";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

export default function VideoLibraryView({
  active,
  initialCollection = 0,
}: {
  active: boolean;
  /** 1.3.6 M7-B3：从库概览带进来的影匣收藏夹 id（0 = 全部）。 */
  initialCollection?: number;
}) {
  const [items, setItems] = useState<VideoItem[]>([]);
  const [total, setTotal] = useState(0);
  const [root, setRoot] = useState("");
  const [tagged, setTagged] = useState(0);
  const [withThumb, setWithThumb] = useState(0);
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState("added");
  /** 1.3.6 M7-B3：按影匣收藏夹筛选（0 = 全部）。 */
  const [collection, setCollection] = useState(initialCollection);
  const [collections, setCollections] = useState<
    { id: number; name: string; group: string; count: number }[]
  >([]);
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [ctx, setCtx] = useState<{ x: number; y: number; item: VideoItem } | null>(null);
  const pageSize = 48;

  const load = async (nextPage: number, replace: boolean, overrideSearch?: string) => {
    setLoading(true);
    setError("");
    try {
      const data = await api.videoLibraryPage({
        search: overrideSearch ?? search,
        sort,
        collection,
        page: nextPage,
        pageSize,
      });
      setTotal(data.total);
      setRoot(data.root);
      setTagged(data.tagged);
      setWithThumb(data.with_thumb);
      setItems((prev) => (replace ? data.items : [...prev, ...data.items]));
      setPage(nextPage);
    } catch (e) {
      setError(String(e));
      if (replace) setItems([]);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!active) return;
    notifyModalOpen();
    // 收藏夹只读列表：掉盘时返回 error，筛选里就只剩「全部」。
    void api
      .videoCollections()
      .then((data) => setCollections(data.items))
      .catch(() => setCollections([]));
    return () => notifyModalClose();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active]);

  useEffect(() => {
    if (!active) return;
    void load(1, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sort, collection]);

  const runSearch = () => void load(1, true);

  const play = (item: VideoItem) => void api.videoOpen(item.path).catch((e) => setError(String(e)));
  const reveal = (item: VideoItem) => void api.videoReveal(item.path).catch(() => {});

  const cards = useMemo(
    () =>
      items.map((item) => (
        <div
          className="vl-card"
          key={item.id}
          onDoubleClick={() => play(item)}
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setCtx({ x: event.clientX, y: event.clientY, item });
          }}
          title={`${item.name}\n双击播放 · 右键更多`}
        >
          <div className="vl-thumb">
            {item.thumb ? (
              <img src={vhumbUrl(item.thumb)} alt="" loading="lazy" />
            ) : (
              <div className="vl-thumb-fallback">
                <span>{item.name.slice(0, 1).toUpperCase()}</span>
              </div>
            )}
            <span className="vl-duration">{humanDuration(item.duration)}</span>
            {item.completed ? <span className="vl-badge is-done">已看完</span> : null}
            {item.favorite ? <span className="vl-badge is-fav">★</span> : null}
          </div>
          <div className="vl-meta">
            <strong className="vl-name">{item.name}</strong>
            <span className="vl-sub">
              {item.width > 0 ? `${item.width}×${item.height}` : "分辨率未知"} · {humanBytes(item.bytes)}
              {item.rating > 0 ? ` · 评分 ${item.rating}` : ""}
            </span>
            {item.tags.length > 0 ? (
              <div className="vl-tags">
                {item.tags.slice(0, 7).map((tag) => (
                  <span className="vl-tag" key={tag}>
                    {tag}
                  </span>
                ))}
                {item.tags.length > 7 ? <span className="vl-tag">+{item.tags.length - 7}</span> : null}
              </div>
            ) : (
              <span className="vl-sub is-dim">没有 tag</span>
            )}
            {item.note ? <span className="vl-note">{item.note}</span> : null}
          </div>
        </div>
      )),
    [items],
  );

  return (
    <div className="vl-wrap">
      <header className="vl-head">
        <div>
          <h2>视频库</h2>
          <p className="vl-root" title={root}>
            同源只读：{root || "影匣库"} · 共 {total} 个视频 · {tagged} 个有 tag · {withThumb} 个有缩略图
          </p>
        </div>
        <div className="vl-tools">
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") runSearch();
            }}
            placeholder="搜索文件名 / tag / 备注，回车"
            spellCheck={false}
          />
          <select
            value={collection}
            onChange={(e) => setCollection(Number(e.target.value))}
            title="只看影匣的某个收藏夹（同源只读）"
          >
            <option value={0}>全部收藏夹</option>
            {collections.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.group ? `${entry.group} / ` : ""}
                {entry.name}（{entry.count}）
              </option>
            ))}
          </select>
          <select value={sort} onChange={(e) => setSort(e.target.value)}>
            <option value="added">最近入库</option>
            <option value="duration">时长</option>
            <option value="rating">评分</option>
            <option value="name">文件名</option>
          </select>
          <button type="button" className="btn btn-primary btn-compact" onClick={runSearch}>
            搜索
          </button>
        </div>
      </header>

      {error ? <p className="vl-error">{error}</p> : null}
      {!loading && !error && items.length === 0 ? (
        <div className="vl-empty">
          <p>没有查到视频。</p>
          <p className="vl-sub">先在影匣里下载/入库视频，这里读的是同一个库，不会复制文件。</p>
        </div>
      ) : null}

      <div className="vl-grid">{cards}</div>

      {items.length < total ? (
        <div className="vl-more">
          <button type="button" className="btn" disabled={loading} onClick={() => void load(page + 1, false)}>
            {loading ? "加载中…" : `加载更多（${items.length}/${total}）`}
          </button>
        </div>
      ) : null}

      {ctx ? (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          entries={[
            menuItem("播放（系统默认播放器）", () => play(ctx.item)),
            menuItem("在资源管理器中定位", () => reveal(ctx.item)),
            SEP,
            menuItem("复制文件路径", () => {
              void navigator.clipboard?.writeText(ctx.item.path).catch(() => {});
            }),
            menuItem(
              "复制全部 tag",
              () => {
                void navigator.clipboard?.writeText(ctx.item.tags.join(", ")).catch(() => {});
              },
              { disabled: ctx.item.tags.length === 0 },
            ),
            menuItem(
              "只筛这个 tag",
              () => {
                const tag = ctx.item.tags[0] ?? "";
                setSearch(tag);
                void load(1, true, tag);
              },
              { disabled: ctx.item.tags.length === 0 },
            ),
          ]}
          onClose={() => setCtx(null)}
        />
      ) : null}
    </div>
  );
}
