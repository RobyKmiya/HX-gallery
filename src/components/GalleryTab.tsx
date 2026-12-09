import { useCallback, useEffect, useState } from "react";
import { api } from "../api";
import type { ArchiveCardData, Collection } from "../types";
import type { ToastData, ToastKind } from "./Toast";
import Toast from "./Toast";
import Reader from "./Reader";
import DetailDrawer from "./DetailDrawer";

/**
 * 画廊单开标签的内容：按 archiveId 独立加载画集，直接渲染 Reader。
 *
 * 与主页的 `readerCard` 完全解耦——每个 gallery 标签一个 Reader 实例，
 * 关标签 = 调 Reader 的 onClose（内部已写进度），主页不受影响。
 *
 * 2026-11-27 管理员验收反馈「点进画廊了没法开详情编辑」：gallery 标签里的
 * Reader 原先没接 onOpenDetail → 详情按钮/浮动按钮/右键菜单全都不渲染。
 * 现在本组件自挂 DetailDrawer 并实现编辑回调（评分/收藏夹/封面/备注/删除），
 * 回调只改本标签局部状态 + 写库，不惊动主页。
 */
export default function GalleryTab({
  archiveId,
  onClose,
  onBack,
  initialDetail,
}: {
  archiveId: number;
  onClose: () => void;
  /** 1.6.12：进标签就展开详情（合集里点某一话）。 */
  initialDetail?: boolean;
  /** 鼠标侧键返回：回主页 + 展示详情（与普通关闭区分开）。 */
  onBack?: () => void;
}) {
  const [card, setCard] = useState<ArchiveCardData | null>(null);
  /** 1.6.1：当前正在读的是哪一话（标签内切本用，不等同于归档的 archiveId）。 */
  const [activeId, setActiveId] = useState(archiveId);
  /** 1.6.1：这本所属合集的集数顺序；不属于任何合集时为 null。 */
  const [seriesIds, setSeriesIds] = useState<number[] | null>(null);
  const [collections, setCollections] = useState<Collection[]>([]);
  const [detailOpen, setDetailOpen] = useState(initialDetail ?? false);
  const [toast, setToast] = useState<ToastData | null>(null);
  const [error, setError] = useState("");

  const notify = useCallback((message: string, kind: ToastKind = "info") => {
    setToast({ id: Date.now(), message, kind });
  }, []);

  const reloadCard = useCallback(async () => {
    try {
      const page = await api.queryArchives({ archiveIds: [activeId], pageSize: 12 });
      const found = page.items.find((item) => item.id === activeId) ?? page.items[0] ?? null;
      if (found) setCard(found);
      else setError("画集不存在或已删除");
    } catch (err) {
      setError(String(err));
    }
  }, [activeId]);

  useEffect(() => {
    void reloadCard();
  }, [reloadCard]);

  // 详情编辑需要收藏夹列表（成员勾选/设封面）。
  useEffect(() => {
    let cancelled = false;
    void api
      .listCollections()
      .then((list) => {
        if (!cancelled) setCollections(list);
      })
      .catch(() => {
        /* 拉不到就空列表：详情仍可看，只是收藏夹勾选为空 */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  /** 标签的 archiveId 变了（外部重开同一标签）就跟著走。 */
  useEffect(() => {
    setActiveId(archiveId);
  }, [archiveId]);

  /**
   * 1.6.1（主人：「合集连续阅读是不是没做」）：标签式阅读以前根本没接合集连读——
   * 连读只做在主页那套整屏 Reader 上。这里按当前这一话反查它属于哪个合集，
   * 拿到集数顺序后，阅读器翻到最后一页会自动接下一话。
   */
  useEffect(() => {
    let cancelled = false;
    setSeriesIds(null);
    void api
      .listSeries()
      .then((list) => {
        if (cancelled) return;
        const owner = list.find((entry) =>
          entry.items.some((item) => item.archiveId === activeId),
        );
        setSeriesIds(owner ? owner.items.map((item) => item.archiveId) : null);
      })
      .catch(() => {
        if (!cancelled) setSeriesIds(null);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId]);

  const seriesIndex = seriesIds ? seriesIds.indexOf(activeId) : -1;
  const prevId =
    seriesIds && seriesIndex > 0 ? seriesIds[seriesIndex - 1] : null;
  const nextId =
    seriesIds && seriesIndex >= 0 && seriesIndex < seriesIds.length - 1
      ? seriesIds[seriesIndex + 1]
      : null;
  const switchArchive = useCallback(
    (direction: -1 | 1) => {
      setActiveId((current) => {
        if (!seriesIds) return current;
        const index = seriesIds.indexOf(current);
        const target = index + direction;
        if (index < 0 || target < 0 || target >= seriesIds.length) return current;
        return seriesIds[target];
      });
    },
    [seriesIds],
  );
  if (error) {
    return (
      <div className="gallery-tab-state">
        <p>{error}</p>
        <button type="button" className="btn btn-quiet btn-compact" onClick={onClose}>
          关闭标签
        </button>
      </div>
    );
  }

  if (!card) {
    return <div className="gallery-tab-state">正在打开画集…</div>;
  }

  return (
    <div className="gallery-tab">
      <Reader
        key={card.id}
        card={card}
        onClose={onClose}
        onSideBack={onBack}
        onNotify={notify}
        enterMode="normal"
        onSwitchArchive={seriesIds ? switchArchive : undefined}
        hasPrevArchive={prevId != null}
        hasNextArchive={nextId != null}
        continuousNext={seriesIds != null}
        onOpenDetail={() => setDetailOpen(true)}
        detailOpen={detailOpen}
        onCloseDetail={() => setDetailOpen(false)}
      />

      {detailOpen && (
        <DetailDrawer
          card={card}
          collections={collections}
          embeddedInReader
          dock="float"
          onClose={() => setDetailOpen(false)}
          onRead={() => setDetailOpen(false)}
          onNotify={notify}
          onRatingChange={async (id, rating) => {
            await api.setRating(id, rating);
            setCard((current) => (current && current.id === id ? { ...current, rating } : current));
          }}
          onFavoriteChange={async (id, favorite) => {
            await api.setFavorite(id, favorite);
            setCard((current) => (current && current.id === id ? { ...current, favorite } : current));
          }}
          onCollectionToggle={async (id, collectionId, member) => {
            await api.setArchiveCollection(id, collectionId, member);
            setCollections(await api.listCollections());
          }}
          onCollectionCover={async (collectionId, id) => {
            await api.setCollectionCover(collectionId, id);
            setCollections(await api.listCollections());
          }}
          onNoteChange={(id, note) => {
            setCard((current) => (current && current.id === id ? { ...current, note } : current));
          }}
          onTagsChanged={() => reloadCard()}
          onDelete={async (id) => {
            await api.deleteArchive(id);
            setDetailOpen(false);
            onClose();
          }}
        />
      )}

      {toast && <Toast toast={toast} onClose={() => setToast(null)} />}
    </div>
  );
}
