/**
 * 1.4.17：影匣回收站（管理员点名「影匣回收站缺失，功能与画匣应同步，
 * 同源，全面管理」）。
 *
 * 影匣库的 `videos.trashed = 1` 就是回收站，和画匣的 `archives.deleted_at`
 * 是同一套语义。但有一条铁律不能破：**画匣绝不写影匣库**。
 *
 * 所以这里做「同源只读 + 全面管理」：
 * - 列出影匣回收站里的全部视频（封面、时长、体积、入库时间、原路径）；
 * - 能播放、能在资源管理器定位、能复制路径；
 * - 恢复与彻底删除**明确标注由影匣负责**，并给一个「打开影匣」的入口，
 *   而不是偷偷去写别人的库。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { dragRegionProps } from "../window-drag";
import { api, vcoverUrl, vhumbUrl } from "../api";
import { notifyModalClose, notifyModalOpen } from "../modalBus";
import { AlertIcon, FilmIcon, PlayIcon, RevealIcon, TrashIcon } from "./Icons";
import ContextMenu, { SEP } from "./ContextMenu";

interface TrashedVideo {
  id: number;
  path: string;
  name: string;
  duration: number;
  bytes: number;
  addedAt: number;
  thumb: string;
  cover: string;
}

function humanBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return "—";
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

function humanTime(stamp: number): string {
  if (!stamp || stamp <= 0) return "—";
  const ms = stamp > 1e12 ? stamp : stamp * 1000;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export default function VideoTrashPanel({
  onClose,
  onNotify,
}: {
  onClose: () => void;
  onNotify?: (message: string, kind?: "info" | "success" | "error") => void;
}) {
  const [items, setItems] = useState<TrashedVideo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  /** 1.6.25：影匣回收站行右键（以前零右键，还原/播放/定位只能点右侧按钮）。 */
  const [itemMenu, setItemMenu] = useState<{
    item: TrashedVideo;
    x: number;
    y: number;
  } | null>(null);

  useEffect(() => {
    notifyModalOpen();
    return () => notifyModalClose();
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      setItems(await api.videoTrash());
    } catch (e) {
      setError(String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    if (!keyword) return items;
    return items.filter((item) => item.name.toLowerCase().includes(keyword));
  }, [items, search]);

  const totalBytes = useMemo(
    () => items.reduce((sum, item) => sum + item.bytes, 0),
    [items],
  );

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="video-trash-panel"
        onClick={(event) => event.stopPropagation()}
        role="dialog"
        aria-label="影匣回收站"
      >
        <header className="video-trash-head" {...dragRegionProps()}>
          <div>
            <h2>
              <TrashIcon width={16} height={16} /> 影匣回收站
            </h2>
            <p className="vl-sub">
              同源只读 · {items.length} 个视频 · 共 {humanBytes(totalBytes)}
            </p>
          </div>
          <div className="video-trash-actions">
            <input
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              placeholder="搜索文件名"
              spellCheck={false}
            />
            <button
              type="button"
              className="btn btn-ghost btn-compact"
              disabled={loading}
              onClick={() => void load()}
            >
              {loading ? "读取中…" : "刷新"}
            </button>
            <button type="button" className="btn btn-quiet btn-compact" onClick={onClose}>
              关闭
            </button>
          </div>
        </header>

        {/*
          铁律说明放在最显眼处：画匣不写影匣库。
          用户看到「为什么这里不能恢复」时，答案就在这一行。
        */}
        <p className="video-trash-note">
          <AlertIcon width={12} height={12} />
          回收站是影匣库的 trashed 标记（软删）。画匣现在可以直接还原；彻底删除仍由影匣负责。这里可以播放、
          定位原文件、复制路径。
        </p>

        {error ? <p className="vl-error">{error}</p> : null}

        {loading && items.length === 0 ? (
          <div className="vl-wait">
            <div className="vl-wait-ring" aria-hidden="true" />
            <p className="vl-wait-title">正在读取影匣回收站…</p>
          </div>
        ) : null}

        {!loading && filtered.length === 0 ? (
          <div className="vl-empty">
            <p>{search ? "没有匹配的视频" : "影匣回收站是空的"}</p>
            <p className="vl-sub">
              {search ? "换个关键词试试" : "在影匣里删除的视频会出现在这里"}
            </p>
          </div>
        ) : null}

        <div className="video-trash-list">
          {filtered.map((item) => {
            const src = item.cover
              ? vcoverUrl(item.cover)
              : item.thumb
                ? vhumbUrl(item.thumb)
                : "";
            return (
              <div
                className="video-trash-item"
                key={item.id}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setItemMenu({ item, x: event.clientX, y: event.clientY });
                }}
              >
                <span className="video-trash-thumb">
                  {src ? <img src={src} alt="" loading="lazy" /> : <FilmIcon width={20} height={20} />}
                </span>
                <div className="video-trash-meta">
                  <strong title={item.name}>{item.name}</strong>
                  <span className="vl-sub">
                    {humanDuration(item.duration)} · {humanBytes(item.bytes)} · 入库{" "}
                    {humanTime(item.addedAt)}
                  </span>
                  <span className="vl-sub is-path" title={item.path}>
                    {item.path}
                  </span>
                </div>
                <div className="video-trash-buttons">
                  <button
                    type="button"
                    className="btn btn-primary btn-compact"
                    onClick={() => {
                      void api
                        .videoSetTrashed([item.id], false)
                        .then(() => {
                          onNotify?.("已还原到影匣", "success");
                          void load();
                        })
                        .catch((e) => setError(String(e)));
                    }}
                    title="从回收站还原（影匣里也会同时恢复）"
                  >
                    还原
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-compact"
                    onClick={() => void api.videoOpen(item.path).catch((e) => setError(String(e)))}
                    title="用系统播放器打开"
                  >
                    <PlayIcon width={12} height={12} />
                    播放
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-compact"
                    onClick={() => void api.videoReveal(item.path).catch(() => {})}
                    title="在资源管理器中定位"
                  >
                    <RevealIcon width={12} height={12} />
                    定位
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet btn-compact"
                    onClick={() => {
                      void navigator.clipboard?.writeText(item.path).catch(() => {});
                      onNotify?.("已复制路径", "success");
                    }}
                  >
                    复制路径
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        {itemMenu && (
          <ContextMenu
            x={itemMenu.x}
            y={itemMenu.y}
            width={214}
            onClose={() => setItemMenu(null)}
            entries={[
              { label: itemMenu.item.name, heading: true },
              {
                label: "还原到影匣",
                onClick: () => {
                  void api
                    .videoSetTrashed([itemMenu.item.id], false)
                    .then(() => {
                      onNotify?.("已还原到影匣", "success");
                      void load();
                    })
                    .catch((e) => setError(String(e)));
                },
              },
              {
                label: "用系统播放器打开",
                onClick: () =>
                  void api.videoOpen(itemMenu.item.path).catch((e) => setError(String(e))),
              },
              SEP,
              {
                label: "在资源管理器中定位",
                onClick: () => void api.videoReveal(itemMenu.item.path).catch(() => {}),
              },
              {
                label: "复制路径",
                onClick: () => {
                  void navigator.clipboard?.writeText(itemMenu.item.path).catch(() => {});
                  onNotify?.("已复制路径", "success");
                },
              },
            ]}
          />
        )}
      </div>
    </div>
  );
}
