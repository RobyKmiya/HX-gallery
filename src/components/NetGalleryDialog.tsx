import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { api } from "../api";
import { notifyModalOpen, notifyModalClose } from "../modalBus";
import ContextMenu, { SEP, item as menuItem, type MenuEntry } from "./ContextMenu";
import type { Collection, DownloadIntent, DownloadIntentTag, NetDlStatus } from "../types";
import { CloseIcon, PlayIcon, PauseIcon, TrashIcon } from "./Icons";

/**
 * 链接下载下载管理器。
 *
 * 管理员 2026-11-26：多链接下载时画匣卡死、操作不了；要能「细看每项、预览内容、
 * 启停各项、并行下载」。后端已改成多任务（每项独立状态/取消/暂停 + 全局闸门），
 * 这里做对应的任务卡片面板：一次轮询拉回所有任务，每项自己有 暂停/继续/取消/移除。
 */
interface NetGalleryDialogProps {
  onClose: () => void;
  onDone?: () => void;
  embedded?: boolean;
}

interface DownloadItem {
  id: string;
  url: string;
  status: NetDlStatus;
  /** 预览元数据（解析后填，下载中也会随状态更新标题/标签）。 */
  previewed: boolean;
}

const EMPTY: NetDlStatus = {
  running: false,
  finished: false,
  error: "",
  stage: "",
  done: 0,
  total: 0,
  pack_done: 0,
  pack_total: 0,
  title: "",
  tags: [],
  path: "",
  cover: "",
  site: "",
};

function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.hostname + (u.pathname.length > 1 ? u.pathname.slice(0, 42) : "");
  } catch {
    return url.length > 46 ? `${url.slice(0, 46)}…` : url;
  }
}

/** 1.3.5 M7-A2：把「作者:Leonat, 中文」解析成意图标签。
 *  不写分类的按普通 tag 处理；分类名限 6 字内，避免把带冒号的标题误判。 */
function parseIntentTags(raw: string): DownloadIntentTag[] {
  return raw
    .split(/[,，;；\n]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .slice(0, 24)
    .map((entry) => {
      const matched = entry.match(/^([^:：]{1,6})[:：](.+)$/);
      if (matched) {
        return { category: matched[1].trim(), name: matched[2].trim() };
      }
      return { category: "tag", name: entry };
    })
    .filter((tag) => tag.name.length > 0);
}

function itemPercent(s: NetDlStatus): number {
  // A6：下载占 0→90，打包占 90→100，进度条只前进不倒退；
  // 配合扫光提示打包阶段在动，不再「下载 100% → 卡住 → 突然完成」。
  if (s.pack_total > 0) {
    return 90 + Math.min(10, Math.round((s.pack_done / s.pack_total) * 10));
  }
  const download = s.total > 0 ? s.done / s.total : 0;
  return Math.min(90, Math.round(download * 90));
}

function itemState(s: NetDlStatus): "idle" | "running" | "paused" | "done" | "failed" | "canceled" {
  if (s.stage === "已暂停") return "paused";
  if (s.stage === "已取消") return "canceled";
  if (s.finished) return "done";
  if (s.error) return "failed";
  if (s.running) return "running";
  return "idle";
}

/** 解析态：阶段文案带「解析」（含预览的「已解析：N 页」）且还没开始下载张数。 */
function isParsing(s: NetDlStatus): boolean {
  return s.stage.includes("解析") && s.done === 0;
}

/** 礼炮配色：金 / 橙 / 粉 / 青 / 紫。 */
const FIREWORK_COLORS = ["#ffd76a", "#ff9d5c", "#ff7ba9", "#5ce1e6", "#c9a7ff"];

const STATE_LABEL: Record<ReturnType<typeof itemState>, string> = {
  idle: "等待",
  running: "下载中",
  paused: "已暂停",
  done: "已完成",
  failed: "失败",
  canceled: "已取消",
};

export default function NetGalleryDialog({
  onClose,
  onDone,
  embedded = false,
}: NetGalleryDialogProps) {
  const [url, setUrl] = useState("");
  const [items, setItems] = useState<DownloadItem[]>([]);
  const [error, setError] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  /** 1.3.2：下载项/空白区右键菜单。 */
  const [ctx, setCtx] = useState<{ x: number; y: number; item: DownloadItem | null } | null>(null);
  /** 1.3.0：下载项缩略图预览开关（settings.json 唯一真源）。 */
  const [previewOn, setPreviewOn] = useState(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const hasItems = items.length > 0;
  const doneNotified = useRef(false);
  /** 本轮任务里至少有一项下载完成过（关对话框时据此补刷库）。 */
  const completedRef = useRef(false);
  /** 刚完成、正在放礼炮的项；1.6 秒后自动移除。 */
  const [celebratingIds, setCelebratingIds] = useState<Set<string>>(() => new Set());
  const prevStatesRef = useRef<Map<string, ReturnType<typeof itemState>>>(new Map());
  const celebrationTimersRef = useRef<Map<string, number>>(new Map());
  /** 1.3.0：已自动补过封面预览的任务（避免轮询反复解析同一作品页）。 */
  const autoPreviewedRef = useRef<Set<string>>(new Set());

  /** 1.3.5 M7-A2：下载前确认层。默认开启，可在面板里勾「以后不再确认」。 */
  const [confirmOpen, setConfirmOpen] = useState(false);
  /** 1.4.9：影/画分类决策（auto = 按站点与类型自动判断）。 */
  const [confirmKind, setConfirmKind] = useState<"auto" | "gallery" | "video">(
    () => {
      try {
        const raw = window.localStorage.getItem("huaxia.dl.confirmKind");
        if (raw === "gallery" || raw === "video") return raw;
        return "auto";
      } catch {
        return "auto";
      }
    },
  );
  const [confirmTargets, setConfirmTargets] = useState<string[]>([]);
  const [confirmRows, setConfirmRows] = useState<
    { url: string; title: string; site: string; tags: string[]; error: string }[]
  >([]);
  const [confirmLoading, setConfirmLoading] = useState(false);
  const [confirmTags, setConfirmTags] = useState("");
  const [confirmCollection, setConfirmCollection] = useState<number | "">("");
  const [collections, setCollections] = useState<Collection[]>([]);
  const [confirmOff, setConfirmOff] = useState(
    () => localStorage.getItem("hx-dl-confirm") === "0",
  );

  useEffect(() => {
    if (!embedded) notifyModalOpen();
    return () => {
      if (!embedded) notifyModalClose();
    };
  }, [embedded]);

  // 1.3.0：完成的任务自动补一次封面解析（只一次），这样默认就是第一张缩略图，
  // 而不是一串 URL。解析失败也不影响已入库的文件。
  useEffect(() => {
    if (!previewOn) return;
    for (const item of items) {
      if (!item.status.finished || item.status.cover || autoPreviewedRef.current.has(item.id)) {
        continue;
      }
      autoPreviewedRef.current.add(item.id);
      void api.netDlPreview(item.url)
        .then((info) => {
          if (!info.cover && !info.title) return;
          setItems((prev) =>
            prev.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    previewed: true,
                    status: {
                      ...it.status,
                      cover: info.cover || it.status.cover,
                      site: it.status.site || info.site,
                      title: it.status.title || info.title,
                      tags: it.status.tags.length ? it.status.tags : info.tags,
                    },
                  }
                : it,
            ),
          );
        })
        .catch(() => {});
    }
  }, [items, previewOn]);

  // 1.3.0：读一次「下载项缩略图预览」设置；用户可在 ⚙ 浏览器设置里关。
  useEffect(() => {
    void api.browserSettingsGet().then((settings) => {
      setPreviewOn(settings.downloadPreview !== false);
    }).catch(() => {});
  }, []);

  // 卸载时清掉未放完的礼炮定时器。
  useEffect(
    () => () => {
      celebrationTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    },
    [],
  );

  // 每项从「非完成」变成「完成」时放一次礼炮；轮询刷新 items 不会重复触发。
  useEffect(() => {
    const prev = prevStatesRef.current;
    const next = new Map<string, ReturnType<typeof itemState>>();
    const justDone: string[] = [];
    for (const item of items) {
      const state = itemState(item.status);
      next.set(item.id, state);
      if (state === "done" && prev.get(item.id) !== "done") justDone.push(item.id);
    }
    prevStatesRef.current = next;
    if (justDone.length === 0) return;
    completedRef.current = true;

    setCelebratingIds((old) => {
      const updated = new Set(old);
      justDone.forEach((id) => updated.add(id));
      return updated;
    });
    for (const id of justDone) {
      const oldTimer = celebrationTimersRef.current.get(id);
      if (oldTimer !== undefined) window.clearTimeout(oldTimer);
      const timer = window.setTimeout(() => {
        celebrationTimersRef.current.delete(id);
        setCelebratingIds((old) => {
          const updated = new Set(old);
          updated.delete(id);
          return updated;
        });
      }, 1600);
      celebrationTimersRef.current.set(id, timer);
    }
  }, [items]);

  // 一次轮询拉回所有任务进度；这是唯一的定时器，不会再每项各开一个。
  useEffect(() => {
    if (!hasItems) return;
    let alive = true;
    let busy = false;
    let timer = 0;
    const tick = async () => {
      if (!alive || busy || document.hidden) return;
      busy = true;
      let delay = 1500;
      try {
        const all = await api.netDlStatusAll();
        if (!alive) return;
        const map = new Map(all);
        // 1.6.19：状态没变就不换对象，避免每轮轮询把整个列表重渲染一遍（下载时尤其卡）。
        setItems((prev) => {
          let changed = false;
          const next = prev.map((item) => {
            const status = map.get(item.id);
            if (!status) return item;
            const same =
              item.status.running === status.running &&
              item.status.done === status.done &&
              item.status.total === status.total &&
              item.status.finished === status.finished &&
              item.status.pack_done === status.pack_done &&
              item.status.pack_total === status.pack_total &&
              item.status.stage === status.stage &&
              item.status.title === status.title &&
              item.status.path === status.path &&
              item.status.cover === status.cover &&
              item.status.site === status.site &&
              item.status.error === status.error;
            if (same) return item;
            changed = true;
            return {
              ...item,
              status,
              previewed: item.previewed || Boolean(status.title),
            };
          });
          return changed ? next : prev;
        });
        const allDone = all.length > 0 && all.every(([, s]) => !s.running);
        if (allDone) delay = 5000;
        if (allDone && !doneNotified.current && all.some(([, status]) => status.finished && !status.error)) {
          doneNotified.current = true;
          onDoneRef.current?.();
        }
        if (!allDone) doneNotified.current = false;
      } catch {
        delay = 3000;
      } finally {
        busy = false;
        if (alive && !document.hidden) timer = window.setTimeout(tick, delay);
      }
    };
    const resume = () => {
      window.clearTimeout(timer);
      if (!document.hidden) void tick();
    };
    document.addEventListener("visibilitychange", resume);
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", resume);
    };
  }, [hasItems]);

  /** 关闭：本轮有下载完成过、且轮询还没来得及触发刷新 → 先补刷一次库再关。
   *  管理员 2026-11-27：下好了画廊、直接点返回主页，看到的还是旧库。 */
  const closeDialog = () => {
    if (completedRef.current && !doneNotified.current) {
      doneNotified.current = true;
      onDone?.();
    }
    onClose();
  };

  /** 真正提交任务（确认层与「不再确认」两条路共用）。 */
  const submitTargets = async (targets: string[], intent?: DownloadIntent | null) => {
    doneNotified.current = false;
    const newItems: DownloadItem[] = targets.map((target) => ({
      id: crypto.randomUUID(),
      url: target,
      status: { ...EMPTY, running: true, stage: "准备中…" },
      previewed: false,
    }));
    setItems((prev) => [...prev, ...newItems]);
    setUrl("");
    for (const item of newItems) {
      try {
        await api.netDlStartTask(item.id, item.url, intent ?? null);
      } catch (e) {
        setError(`提交失败：${String(e)}`);
        setItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? { ...it, status: { ...EMPTY, error: String(e), stage: "提交失败" } }
              : it,
          ),
        );
      }
    }
  };

  /** 开始：默认先弹「下载前确认」，让用户核标题/站点、补标签、选收藏夹；
   *  勾过「以后不再确认」就直接提交（保留原来的快路径）。 */
  const startAll = async () => {
    const targets = url
      .split(/\r?\n+/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (!targets.length) {
      setError("先把作品页链接贴进来");
      return;
    }
    setError("");
    if (confirmOff) {
      await submitTargets(targets);
      return;
    }

    setConfirmTargets(targets);
    setConfirmRows(
      targets.map((target) => ({ url: target, title: "", site: "", tags: [], error: "" })),
    );
    setConfirmTags("");
    setConfirmCollection("");
    setConfirmOpen(true);
    setConfirmLoading(true);
    if (!collections.length) {
      void api.listCollections().then(setCollections).catch(() => {});
    }
    // 并行预解析：用户看得到「下的是什么」，解析失败也不拦下载。
    const rows = await Promise.all(
      targets.map(async (target) => {
        try {
          const info = await api.netDlPreview(target);
          return {
            url: target,
            title: info.title || shortUrl(target),
            site: info.site || "",
            tags: info.tags.map((pair) => pair[1]).filter(Boolean),
            error: "",
          };
        } catch (e) {
          return { url: target, title: shortUrl(target), site: "", tags: [], error: String(e) };
        }
      }),
    );
    setConfirmRows(rows);
    setConfirmLoading(false);
  };

  /** 确认层「确认下载」：意图随任务带下去，入库时补标签 / 进收藏夹。 */
  const confirmSubmit = async () => {
    // 1.4.9：记住影/画分类选择，下次沿用。
    try {
      window.localStorage.setItem("huaxia.dl.confirmKind", confirmKind);
    } catch {
      // 存不了就只在本次生效
    }
    const intent: DownloadIntent = {
      tags: parseIntentTags(confirmTags),
      collectionId: confirmCollection === "" ? null : Number(confirmCollection),
      kind: confirmKind,
    };
    const targets = confirmTargets;
    setConfirmOpen(false);
    await submitTargets(targets, intent);
  };

  /** 预览单项：解析标题/标签/页数，填进卡片（不下载）。 */
  const previewOne = async (item: DownloadItem) => {
    try {
      const info = await api.netDlPreview(item.url);
      setItems((prev) =>
        prev.map((it) =>
          it.id === item.id
            ? { ...it, status: { ...it.status, ...info, stage: info.stage || "已解析" }, previewed: true }
            : it,
        ),
      );
      setExpanded(item.id);
    } catch (e) {
      setError(`解析失败：${String(e)}`);
    }
  };

  const togglePause = useCallback(async (item: DownloadItem) => {
    const paused = itemState(item.status) !== "paused";
    try {
      await api.netDlPauseTask(item.id, paused);
    } catch (e) {
      setError(`操作失败：${String(e)}`);
    }
  }, []);

  const cancelOne = useCallback(async (id: string) => {
    try {
      await api.netDlCancelTask(id);
    } catch (e) {
      setError(`取消失败：${String(e)}`);
    }
  }, []);

  const removeOne = useCallback(async (id: string) => {
    try {
      await api.netDlRemoveTask(id);
    } catch {
      /* 移除本地项即可 */
    }
    setItems((prev) => prev.filter((it) => it.id !== id));
  }, []);

  /** 单项重试：换一个新任务 id，原地重排（后端不认旧 id 的残留状态）。 */
  const retryOne = useCallback(async (item: DownloadItem) => {
    const nextId = crypto.randomUUID();
    setItems((prev) =>
      prev.map((it) =>
        it.id === item.id
          ? { ...it, id: nextId, status: { ...EMPTY, running: true, stage: "重新排队…" } }
          : it,
      ),
    );
    try {
      await api.netDlStartTask(nextId, item.url);
    } catch (e) {
      setError(`重试失败：${String(e)}`);
    }
  }, []);

  /** 1.3.0：一键清理已完成/失败任务，只动任务列表，源文件与入库记录不碰。 */
  const clearFinished = async () => {
    try {
      const removed = await api.netDlClearFinished();
      setItems((prev) =>
        prev.filter((item) => {
          const state = itemState(item.status);
          return state === "running" || state === "paused" || state === "idle";
        }),
      );
      setError(removed > 0 ? `已清理 ${removed} 条任务记录（源文件保留）` : "");
    } catch (e) {
      setError(`清理任务列表失败：${String(e)}`);
    }
  };

  /** 1.3.2：右键菜单内容——每项都指向真实动作。 */
  const ctxEntries = (target: DownloadItem | null): MenuEntry[] => {
    if (!target) {
      return [
        menuItem("一键清理已完成/失败", () => void clearFinished(), {
          disabled: clearableCount === 0,
        }),
        menuItem("重试全部失败项", () => void retryAllFailed(), {
          disabled: failedCount === 0,
        }),
        SEP,
        menuItem("全部取消", () => void cancelAll(), { disabled: activeCount === 0, danger: true }),
      ];
    }
    const state = itemState(target.status);
    const rows: MenuEntry[] = [
      menuItem("展开/收起详情", () => setExpanded(expanded === target.id ? null : target.id)),
      menuItem("复制作品页链接", () => {
        void navigator.clipboard?.writeText(target.url).catch(() => {});
      }),
      menuItem("预览解析", () => void previewOne(target), {
        disabled: state === "running" || target.previewed,
      }),
    ];
    if (state === "running" || state === "paused") {
      rows.push(
        menuItem(state === "paused" ? "继续下载" : "暂停下载", () => void togglePause(target)),
        menuItem("取消这一项", () => void cancelOne(target.id), { danger: true }),
      );
    } else {
      rows.push(
        menuItem("重试这一项", () => void retryOne(target), {
          disabled: state !== "failed" && state !== "canceled",
        }),
        menuItem("从列表移除", () => void removeOne(target.id), { danger: true }),
      );
    }
    return rows;
  };

  const cancelAll = async () => {
    for (const item of items) {
      if (item.status.running) await cancelOne(item.id);
    }
  };

  const activeCount = items.filter((it) => itemState(it.status) === "running" || itemState(it.status) === "paused").length;
  const failedItems = items.filter((it) => {
    const state = itemState(it.status);
    return state === "failed" || state === "canceled";
  });
  const failedCount = failedItems.length;
  const clearableCount = items.filter((item) => {
    const state = itemState(item.status);
    return state === "done" || state === "failed" || state === "canceled";
  }).length;

  /** 一键重试所有失败/取消项：逐个换新 id 重排，失败的继续留在列表里。 */
  const retryAllFailed = async () => {
    for (const item of failedItems) {
      await retryOne(item);
    }
  };

  return (
    <div
      className={embedded ? "panel-embedded" : "modal-backdrop"}
      onClick={embedded ? undefined : closeDialog}
    >
      <div
        className={`modal net-dl-dialog${embedded ? " is-embedded" : ""}`}
        style={embedded ? undefined : { width: "min(760px, 94vw)" }}
        onClick={(event) => event.stopPropagation()}
      >
        <header className="modal-title-row">
          <div>
            <h2>链接下载</h2>
            <p className="modal-hint">
              贴作品页链接，解析标题 / 标签 / 页数，下载整本打包入库。多项并行，每项可单独启停。
            </p>
          </div>
          <div className="net-dl-head-right">
            {activeCount > 0 && (
              <span className="status-chip net-dl-active">
                <span className="net-dl-pulse" />
                {activeCount} 项进行中
              </span>
            )}
            {!embedded && (
              <button type="button" className="icon-button" onClick={closeDialog} aria-label="关闭">
                <CloseIcon />
              </button>
            )}
          </div>
        </header>

        <section className="net-dl-compose">
          <textarea
            value={url}
            onChange={(event) => setUrl(event.target.value)}
            placeholder={
              "一行一个作品页链接，例如：\nhttps://18comic.vip/photo/1492995\nhttps://exhentai.org/g/1234567/abcdef1234/\nhttps://nhentai.net/g/615034/\nhttps://hanime1.me/user/293055/uploaded（作者主页：整页按顺序下载）"
            }
            spellCheck={false}
            rows={3}
            className="net-dl-input"
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                void startAll();
              }
            }}
          />
          <div className="net-dl-compose-bar">
            <p className="net-dl-tip">
              支持 exhentai / e-hentai / nhentai / 18comic（单章 /photo/）/ hanime1（视频页或作者主页
              <code>{"/user/<id>/uploaded"}</code>，整页按顺序下、默认最高画质、可断点续传）。
              需要登录时，在内置浏览器登录后到「设置 → 浏览器数据 → 登录态」保存站点域名。
            </p>
            <button type="button" className="btn btn-primary" onClick={() => void startAll()}>
              <span className="net-dl-btn-icon">＋</span> 加入下载
            </button>
          </div>
        </section>

        {confirmOpen ? (
          <div className="net-confirm">
            <div className="net-confirm-card">
              <header className="net-confirm-head">
                <div>
                  <h3>下载前确认</h3>
                  <p>
                    先看清是哪一本。作品页标签仍会自动带上，这里只补额外的分类/标签；
                    下完可直接进收藏夹。
                  </p>
                </div>
                <button
                  type="button"
                  className="icon-button"
                  aria-label="取消"
                  onClick={() => setConfirmOpen(false)}
                >
                  <CloseIcon />
                </button>
              </header>

              <ul className="net-confirm-list">
                {confirmRows.map((row) => (
                  <li key={row.url}>
                    <span className="net-confirm-title" title={row.url}>
                      {row.title || shortUrl(row.url)}
                    </span>
                    {row.site ? <span className="net-dl-site-chip">{row.site}</span> : null}
                    <span className="net-confirm-tags">
                      {row.tags.length
                        ? row.tags.slice(0, 8).join(" / ")
                        : row.error
                          ? "解析失败（仍可下载）"
                          : confirmLoading
                            ? "解析中…"
                            : "无标签"}
                    </span>
                  </li>
                ))}
              </ul>

              <label className="net-confirm-field">
                <span>追加标签</span>
                <input
                  value={confirmTags}
                  onChange={(event) => setConfirmTags(event.target.value)}
                  placeholder="逗号分隔；指定分类写成 作者:Leonat、作品:公主連結"
                  spellCheck={false}
                />
              </label>
              {/*
                1.4.9（设计5）：影/画分类决策。
                下载器统一后，同一批链接里可能既有画集也有视频。
                这里给一个分类选择，默认「自动判断」（按解析出的站点/类型走），
                也可以强制全部当画集或全部当视频。
              */}
              <label className="net-confirm-field">
                <span>影画分类</span>
                <select
                  value={confirmKind}
                  onChange={(event) =>
                    setConfirmKind(event.target.value as "auto" | "gallery" | "video")
                  }
                >
                  <option value="auto">自动判断（按站点与类型）</option>
                  <option value="gallery">全部当画集（进画匣库）</option>
                  <option value="video">全部当视频（进影匣库）</option>
                </select>
              </label>
              <label className="net-confirm-field">
                <span>放入收藏夹</span>
                <select
                  value={confirmCollection}
                  onChange={(event) =>
                    setConfirmCollection(
                      event.target.value === "" ? "" : Number(event.target.value),
                    )
                  }
                >
                  <option value="">不加入</option>
                  {collections.map((collection) => (
                    <option key={collection.id} value={collection.id}>
                      {collection.name}
                    </option>
                  ))}
                </select>
              </label>

              <footer className="net-confirm-foot">
                <label className="net-confirm-skip">
                  <input
                    type="checkbox"
                    checked={confirmOff}
                    onChange={(event) => {
                      const off = event.target.checked;
                      setConfirmOff(off);
                      localStorage.setItem("hx-dl-confirm", off ? "0" : "1");
                    }}
                  />
                  以后不再确认
                </label>
                <div className="net-confirm-actions">
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={() => setConfirmOpen(false)}
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={confirmLoading}
                    onClick={() => void confirmSubmit()}
                  >
                    {confirmLoading ? "解析中…" : `确认下载 ${confirmTargets.length} 项`}
                  </button>
                </div>
              </footer>
            </div>
          </div>
        ) : null}

        {error ? <p className="net-dl-error">{error}</p> : null}

        <div className="net-dl-list-head">
          <span>下载项</span>
          <span className="net-dl-count">{items.length} 项</span>
        </div>
        <div
          className="net-dl-list"
          onContextMenu={(event) => {
            if ((event.target as HTMLElement).closest(".net-dl-item")) return;
            event.preventDefault();
            setCtx({ x: event.clientX, y: event.clientY, item: null });
          }}
        >
          {items.length === 0 ? (
            <div className="empty-state net-dl-empty">
              <div className="net-dl-empty-icon">⬇</div>
              <p>还没有下载项</p>
              <p className="net-dl-empty-sub">把作品页链接贴到上面，一行一个，点「加入下载」</p>
            </div>
          ) : (
            items.map((item) => {
              const state = itemState(item.status);
              const percent = itemPercent(item.status);
              const parsing = isParsing(item.status);
              const isOpen = expanded === item.id;
              return (
                <div
                  className={`net-dl-item is-${state}`}
                  key={item.id}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    setCtx({ x: event.clientX, y: event.clientY, item });
                  }}
                >
                  {celebratingIds.has(item.id) ? (
                    <div className="net-dl-fireworks" aria-hidden="true">
                      {Array.from({ length: 4 }, (_, burstIdx) => (
                        <div
                          className="fw-burst"
                          key={burstIdx}
                          style={
                            {
                              "--fw-x": `${22 + burstIdx * 19}%`,
                              "--fw-y": `${32 + (burstIdx % 2) * 16}%`,
                              "--fw-delay": `${burstIdx * 0.08}s`,
                              "--fw-color": FIREWORK_COLORS[burstIdx % FIREWORK_COLORS.length],
                            } as CSSProperties
                          }
                        >
                          {Array.from({ length: 8 }, (_, sparkIdx) => (
                            <span
                              className="fw-spark"
                              key={sparkIdx}
                              style={{ "--fw-angle": `${sparkIdx * 45}deg` } as CSSProperties}
                            />
                          ))}
                        </div>
                      ))}
                      {Array.from({ length: 8 }, (_, confIdx) => (
                        <span
                          className="fw-confetti"
                          key={`c${confIdx}`}
                          style={
                            {
                              "--fw-cx": `${8 + confIdx * 11}%`,
                              "--fw-cdelay": `${0.08 + confIdx * 0.01}s`,
                              "--fw-color": FIREWORK_COLORS[confIdx % FIREWORK_COLORS.length],
                            } as CSSProperties
                          }
                        />
                      ))}
                    </div>
                  ) : null}
                  <div className="net-dl-item-main">
                    <button
                      type="button"
                      className="net-dl-item-toggle"
                      onClick={() => setExpanded(isOpen ? null : item.id)}
                      title={isOpen ? "收起" : "细看 / 预览"}
                    >
                      {isOpen ? "▾" : "▸"}
                    </button>
                    <div className="net-dl-item-body">
                      {previewOn && item.status.cover ? (
                        <img
                          className="net-dl-item-cover"
                          src={item.status.cover}
                          alt="作品预览"
                          loading="lazy"
                          onError={(event) => {
                            event.currentTarget.style.display = "none";
                          }}
                        />
                      ) : null}
                      <div className="net-dl-item-text">
                        <div className="net-dl-item-line1">
                        <span className="net-dl-item-title">
                          {item.status.title || shortUrl(item.url)}
                        </span>
                        <span className={`net-dl-state net-dl-state-${state}`}>
                          {STATE_LABEL[state]}
                        </span>
                      </div>
                      {item.status.site ? (
                        <div className="net-dl-item-site">
                          <span className="net-dl-site-chip">{item.status.site}</span>
                          {item.status.tags.some(([ns]) => ns === "language") ? (
                            <span className="net-dl-site-hint">
                              语言：{item.status.tags.filter(([ns]) => ns === "language").map(([, v]) => v).join(" / ")}
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                      <div className="net-dl-item-url">{shortUrl(item.url)}</div>
                      <div className="net-dl-progress-row">
                        <div className={`progress-track net-dl-track${parsing ? " is-parsing" : ""}`}>
                          <div
                            className={`progress-fill net-dl-fill${state === "paused" ? " is-paused" : ""}${parsing ? " is-parsing" : ""}`}
                            style={{ width: `${state === "done" ? 100 : percent}%` }}
                          />
                        </div>
                        <span className="net-dl-percent">{percent}%</span>
                      </div>
                      <div className="net-dl-item-stage">
                        {item.status.stage}
                        {item.status.pack_total > 0
                          ? ` · 打包 ${item.status.pack_done}/${item.status.pack_total} 张`
                          : item.status.total > 0
                            ? ` · ${item.status.done}/${item.status.total} 页`
                            : ""}
                      </div>
                      </div>
                    </div>
                    <div className="net-dl-item-actions">
                      {!item.previewed && state !== "running" && (
                        <button type="button" className="btn btn-quiet btn-compact" onClick={() => void previewOne(item)}>
                          预览
                        </button>
                      )}
                      {state === "running" || state === "paused" ? (
                        <>
                          <button
                            type="button"
                            className="btn btn-quiet btn-compact"
                            onClick={() => void togglePause(item)}
                            title={state === "paused" ? "继续" : "暂停"}
                          >
                            {state === "paused" ? <PlayIcon /> : <PauseIcon />}
                          </button>
                          <button
                            type="button"
                            className="btn btn-quiet btn-compact net-dl-danger"
                            onClick={() => void cancelOne(item.id)}
                            title="取消"
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <>
                          {(state === "failed" || state === "canceled") && (
                            <button
                              type="button"
                              className="btn btn-quiet btn-compact"
                              onClick={() => void retryOne(item)}
                              title="重试这一项"
                            >
                              重试
                            </button>
                          )}
                          <button
                            type="button"
                            className="btn btn-quiet btn-compact net-dl-danger"
                            onClick={() => void removeOne(item.id)}
                            title="移除"
                          >
                            <TrashIcon />
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {isOpen ? (
                    <div className="net-dl-item-detail">
                      <div className="net-dl-detail-url">{item.url}</div>
                      {item.status.tags.length > 0 ? (
                        <div className="tag-list net-dl-tags">
                          {item.status.tags.slice(0, 60).map(([namespace, value]) => (
                            <span className="tag-chip" key={`${namespace}:${value}`}>
                              {namespace}: {value}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <p className="net-dl-detail-hint">还没有标签，点「预览」解析作品页。</p>
                      )}
                      {item.status.error ? (
                        <p className="net-dl-error">{item.status.error}</p>
                      ) : null}
                      {item.status.path && item.status.path !== "已取消" ? (
                        <p className="net-dl-detail-hint">已入库：{item.status.path}</p>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>

        <footer className="modal-actions net-dl-footer">
          <button type="button" className="btn" onClick={closeDialog}>
            关闭
          </button>
          {activeCount > 0 ? (
            <button type="button" className="btn" onClick={() => void cancelAll()}>
              全部取消
            </button>
          ) : null}
          {failedCount > 0 ? (
            <button type="button" className="btn" onClick={() => void retryAllFailed()}>
              重试失败项（{failedCount}）
            </button>
          ) : null}
          {clearableCount > 0 ? (
            <button
              type="button"
              className="btn net-dl-clear"
              onClick={() => void clearFinished()}
              title="只清任务列表，已下载的文件和入库记录不受影响"
            >
              一键清理已完成（{clearableCount}）
            </button>
          ) : null}
          <span className="net-dl-footer-hint">
            Ctrl + Enter 快速加入 · 下载在后台进行，关掉本页也会继续
          </span>
        </footer>
      </div>
      {ctx ? (
        <ContextMenu
          x={ctx.x}
          y={ctx.y}
          entries={ctxEntries(ctx.item)}
          onClose={() => setCtx(null)}
        />
      ) : null}
    </div>
  );
}
