import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent as ReactSyntheticEvent,
} from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api, readerPageUrl, readerStreamUrl } from "../api";
import ReaderMenu, { type ReaderMenuEntry } from "./ReaderMenu";
import {
  SHORTCUT_LABELS,
  SHORTCUTS_CHANGED_EVENT,
  describeBinding,
  loadShortcuts,
  matchShortcut,
  type ShortcutAction,
} from "../shortcuts";
import {
  DEFAULT_GESTURES,
  GESTURE_LABELS,
  GESTURES_CHANGED_EVENT,
  ZONES_CHANGED_EVENT,
  loadGestures,
  loadZones,
  saveGestures,
  saveZones,
  type GestureAction,
  type GestureSlot,
} from "../gestures";
import { usePersistentFlag, usePersistentSize } from "../layout";
import { inferMediaKind } from "../media-kind";
import { profileForKind, readerProfileEnabled } from "../reader-profile";
import {
  WHEEL_RESET_MS,
  WheelAccumulator,
  readVideoThreshold,
  readWheelAction,
  readWheelHintEnabled,
  isWheelThresholdOff,
  readWheelOpacity,
} from "../wheel-threshold";
import { bindVideoToGlobalMute } from "../global-mute";
import { nextIndex, readPlayOrder } from "../play-order";
import PageOpsPanel from "./PageOpsPanel";
import Splitter from "./Splitter";
import type {
  AnimMeta,
  ArchiveCardData,
  ReaderBookmark,
  ReaderInfo,
  ReaderPage,
} from "../types";
import {
  AlertIcon,
  HeartIcon,
  BookIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  FirstPageIcon,
  FolderIcon,
  GearIcon,
  GridIcon,
  LastPageIcon,
  PauseIcon,
  PlayIcon,
  StarIcon,
  StarHalfIcon,
  HeartHalfIcon,
  InfoIcon,
  TrashIcon,
} from "./Icons";

/** 齿轮面板里的快捷键速查表（顺序即展示顺序，绑定值取用户当前配置）。 */
const READER_KEY_HINTS: ShortcutAction[] = [
  "openDetail",
  "bookmarkLeft",
  "bookmarkRight",
  "toggleBookmark",
  "openBookmarks",
  "toggleImmersive",
  "toggleThumbs",
  "nextPage",
  "prevPage",
  "toggleSpread",
];

interface ReaderProps {
  card: ArchiveCardData;
  onClose: () => void;
  /** 1.3.4：鼠标侧键/系统后退——画廊标签里应回主页并展示详情，而不是普通关闭。 */
  onSideBack?: () => void;
  onNotify: (message: string, kind?: "info" | "success" | "error") => void;
  onProgress?: (archiveId: number, lastPage: number) => void;
  /**
   * 直接切到列表里的上一本 / 下一本，省掉「关阅读器 → 回列表 → 再点开」。
   * 传 null 表示已经是头/尾。由 LibraryView 按当前列表顺序算出来。
   */
  onSwitchArchive?: (direction: -1 | 1) => void;
  hasPrevArchive?: boolean;
  hasNextArchive?: boolean;
  /** 合集连读：翻到最后一页再往后，直接接下一话（而不是停在末页）。 */
  continuousNext?: boolean;
  /** 在阅读器里打开详情浮层（LibraryView 挂 DetailDrawer）。「详情 (I)」按钮。 */
  onOpenDetail?: () => void;
  /** 详情浮层开着时置真：Esc 交给浮层处理，阅读器不抢。 */
  detailOpen?: boolean;
  /** 详情浮层开着时单击画面：只关详情，不连携翻页。 */
  onCloseDetail?: () => void;
  /** 本次进入直接用的模式（画廊双击卡片时由 LibraryView 指定）。 */
  enterMode?: "immersive" | "normal" | null;
}

type ZoomMode = "fit" | "width" | "actual";

/**
 * 1.4.1：算作「视频页」的扩展名。
 *
 * 滚轮阈值图/影分开配，靠这个集合判断当前页是不是视频。
 * 与后端 is_image_name 的白名单互补——不在图片白名单里的常见视频容器都算。
 */
const VIDEO_PAGE_EXT = new Set([
  "mp4",
  "mkv",
  "webm",
  "mov",
  "avi",
  "wmv",
  "flv",
  "m4v",
  "ts",
  "rmvb",
  "mpg",
  "mpeg",
  "3gp",
]);

/** 1.5.27：按文件名判断是不是视频页（池预热/解压都要跳过它们）。 */
function isVideoEntryName(name: string): boolean {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return VIDEO_PAGE_EXT.has(ext);
}

/** 页元数据缓存上限。条目只有页号/文件名/版本号，没有字节——放开到整包都装得下，
 *  配合「已显示的页不再卸载」（管理员要求随机翻页流畅）：不再 trim 已经看过的页。 */
const CACHE_LIMIT = 4096;
/**
 * 常驻挂载池：当前页前 / 后各留 N 张 <img> 优先准备（隐藏挂载）。
 * 翻页时目标页已经在 DOM 里、字节已经就位——翻页只是显隐切换：不 remount、
 * 不重新走协议拷贝十几 MB、不闪黑。邻页的加载成本在翻到之前就付清了。
 * 已进池的页**常驻不卸载**（管理员明确要求），滑出窗口只是不再优先准备。
 */
const POOL_AHEAD = 3;
const POOL_BEHIND = 1;
/** 加载失败后的静默重试退避：第 n 次失败等 min(500ms·2^(n-1), 8s) 再试，
 *  一直重试到显示为止——绝不亮「加载失败」错误卡（管理员明确要求）。 */
const RETRY_BACKOFF_BASE_MS = 500;
const RETRY_BACKOFF_MAX_MS = 8000;
/** 预解码等待上限；超时说明这张图太大，交给 <img> 自己解码。 */
const PAGE_DECODE_TIMEOUT = 6000;
// 缩放下限 0.1：管理员反馈 0.5 时大图缩不全（「放不全」），放宽到能缩到一成。
const ZOOM_MIN = 0.1;
const ZOOM_MAX = 4;
const ZOOM_STEP = 0.1;
const SPREAD_STORAGE_KEY = "archive-gallery:reader-spread";
const PLAYBACK_STORAGE_KEY = "archive-gallery:reader-playback";
/** 播放模式下静态页的停留时长。 */
const STATIC_PAGE_DWELL_MS = 2000;
/** 播放模式下动图页的停留上下限：太短看不清，太长（几分钟的长动图）会卡住模式。 */
const PLAYBACK_MIN_PAGE_MS = 400;
const PLAYBACK_MAX_PAGE_MS = 30000;
/** 动图翻页缓冲：动画总时长之后多留一小段，让最后一帧安心播完再翻。 */
const PLAYBACK_GRACE_MS = 150;
/** 动图 img 一直等不到 load 事件（如正处在静默重试）时的兜底时长。 */
const PLAYBACK_LOAD_FALLBACK_MS = 3000;

function isAnimName(name: string): boolean {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return extension === "gif" || extension === "webp";
}

function trimPageCache(cache: Map<number, ReaderPage>, current: number) {
  if (cache.size <= CACHE_LIMIT) return;

  for (const key of [...cache.keys()]) {
    if (cache.size <= CACHE_LIMIT) return;
    if (Math.abs(key - current) > 1) cache.delete(key);
  }

  for (const key of [...cache.keys()]) {
    if (cache.size <= CACHE_LIMIT) return;
    if (key !== current) cache.delete(key);
  }
}

const THUMB_EDGE = 240;

interface ReaderThumbProps {
  archiveId: number;
  index: number;
  active: boolean;
  cache: Map<number, string>;
  onSelect: (index: number) => void;
}

function ReaderThumbView({
  archiveId,
  index,
  active,
  cache,
  onSelect,
}: ReaderThumbProps) {
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [visible, setVisible] = useState(false);
  const [src, setSrc] = useState<string | null>(
    () => cache.get(index) ?? null,
  );
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (visible) return;
    const node = buttonRef.current;
    if (!node) return;
    if (typeof IntersectionObserver === "undefined") {
      setVisible(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisible(true);
          observer.disconnect();
        }
      },
      {
        root: node.closest(".reader-thumbs-list"),
        rootMargin: "320px 0px",
      },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible || src) return;
    let cancelled = false;
    api
      .readReaderThumbnail(archiveId, index, THUMB_EDGE)
      .then((data) => {
        if (cancelled) return;
        cache.set(index, data.dataUrl);
        setSrc(data.dataUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [visible, src, archiveId, index, cache]);

  useEffect(() => {
    if (!active) return;
    buttonRef.current?.scrollIntoView({ block: "nearest" });
  }, [active]);

  return (
    <button
      ref={buttonRef}
      type="button"
      className={`reader-thumb${active ? " is-active" : ""}`}
      style={{ ["--i" as string]: Math.min(index, 20) } as React.CSSProperties}
      onClick={() => onSelect(index)}
      title={`第 ${index + 1} 页`}
      aria-current={active ? "page" : undefined}
    >
      <span className="reader-thumb-frame">
        {src ? (
          <img src={src} alt="" loading="lazy" draggable={false} />
        ) : failed ? (
          <span className="reader-thumb-failed">无法预览</span>
        ) : (
          <span className="spinner reader-thumb-spinner" />
        )}
      </span>
      <span className="reader-thumb-index">{index + 1}</span>
    </button>
  );
}

/**
 * 缩略图侧栏会把整本的每一页都挂出来，翻页时若整列重渲染，
 * 几百个按钮 + 交叉观察器一起抖动。props 全是标量或稳定引用，
 * 浅比较即可把开销压到「只有当前页那张变」。
 */
const ReaderThumb = memo(ReaderThumbView);

/** 阅读器此刻是不是真的在屏幕上（标签被切走时它的容器是 visibility:hidden）。 */
function isReaderVisible(el: Element | null): boolean {
  if (!el) return false;
  return el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true });
}

/**
 * 沉浸态藏标签条：只由「当前真正看得见的沉浸阅读器」决定。
 *
 * 2026-12-06 实机（管理员：「从阅读页返回主页会黑屏」）：原来 body 类由每个
 * Reader 自己的 effect 开关，有两个坑 ——
 * 1. gallery 标签被切走时 Reader 仍然挂载着，标签条却继续被
 *    `body.reader-immersive .workspace-tabs{display:none!important}` 藏着，
 *    回到主页时顶上标签条整条不见了，看着像界面被切掉一截；
 * 2. 多个阅读标签同时挂载时，任何一家的 cleanup 都会把类删掉，哪怕另一个
 *    正全屏沉浸，标签条于是又回来了。
 *
 * 改成扫全文档算一次：只要存在可见的沉浸阅读器就加类。谁可见谁说了算。
 */
function syncImmersiveBodyClass() {
  const visible = Array.from(document.querySelectorAll(".reader")).some(
    (el) => el.classList.contains("is-immersive") && isReaderVisible(el),
  );
  document.body.classList.toggle("reader-immersive", visible);
}

export default function Reader({
  card,
  onClose,
  onSideBack,
  onNotify,
  onProgress,
  onSwitchArchive,
  hasPrevArchive = false,
  hasNextArchive = false,
  continuousNext = false,
  onOpenDetail,
  detailOpen = false,
  onCloseDetail,
  enterMode = null,
}: ReaderProps) {
  const [info, setInfo] = useState<ReaderInfo | null>(null);
  /** 根节点。判断「我是不是当前可见的那个 Reader」要用它（多标签会同时挂载）。 */
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [page, setPage] = useState(0);
  const [pageData, setPageData] = useState<ReaderPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pageInput, setPageInput] = useState("1");
  const [zoomMode, setZoomMode] = useState<ZoomMode>("fit");
  const [zoom, setZoom] = useState(1);
  const [naturals, setNaturals] = useState<
    Record<number, { width: number; height: number }>
  >({});
  const [dragging, setDragging] = useState(false);
  const [reloadToken, setReloadToken] = useState(0);
  /**
   * 取图 URL 的全局版本号。重试已改由单页 token（poolTokens）负责——它只翻动
   * 出错那一页的 URL，不会把整池 <img> 的解码缓存全作废；这个全局值保持 0，
   * 留作将来「整包强制刷新」的逃生口。
   */
  const assetToken = 0;
  const [openToken, setOpenToken] = useState(0);
  const [spread, setSpread] = useState(() => {
    try {
      return window.localStorage.getItem(SPREAD_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [secondData, setSecondData] = useState<ReaderPage | null>(null);
  const [bookmarks, setBookmarks] = useState<ReaderBookmark[]>([]);
  /**
   * 阅读器内的浮层/侧栏面板：**同一时刻只开一个**。
   * 管理员 2026-11-27：图片管理、缩略图、书签、散图选择、阅读设置各开各的会叠在一起，
   * 既看不清也点不准——点哪个按钮就只留那一个。
   */
  const [panel, setPanel] = useState<
    "pageops" | "thumbs" | "bookmarks" | "loose" | "prefs" | "playlist" | null
  >(null);
  const togglePanel = useCallback(
    (
      next: "pageops" | "thumbs" | "bookmarks" | "loose" | "prefs" | "playlist",
    ) => {
      setPanel((current) => (current === next ? null : next));
    },
    [],
  );
  const bookmarksOpen = panel === "bookmarks";
  /** 1.4.1：播放列表（播放详情）。打开时能看整本的页/视频清单并跳转。 */
  const playlistOpen = panel === "playlist";
  /** 阅读设置面板（顶栏齿轮）：手势 + 快捷键速查，就地改就地生效。 */
  const prefsOpen = panel === "prefs";
  /** 沉浸（无框）阅读：顶栏 / 底栏 / 进度条一律不占位、不自动冒头，只留角落一颗淡点还原。 */
  const [immersive, setImmersive] = usePersistentFlag("huaxia.reader.immersive", true);
  /**
   * 1.4.22（管理员点名「画廊的沉浸模式工具栏怎么不隐藏了？沉浸模式我要只有画面！」）：
   *
   * 1.4.19 把默认从 auto 改成了 always，于是沉浸态顶栏一直挂着、
   * 画面被压掉一条。现在默认改回 auto——沉浸就是只有画面，
   * 鼠标靠上/下边缘 60px 才浮出工具栏，移开 1.2 秒收回。
   *
   * 光改默认值不够：1.4.19 那版只要用户动过设置页就会把 "always" 写进
   * localStorage，改默认值救不了已经存下的值。所以加一次性迁移——
   * 1.4.22 之前存下的 "always" 一律视为「旧默认」改回 auto，
   * 迁移标记写进 localStorage，之后用户在设置里主动选常显就不会再被改。
   */
  const [barMode] = useState<"always" | "auto">(() => {
    const MIGRATED_KEY = "huaxia.reader.immersiveBarMigrated";
    try {
      const raw = window.localStorage.getItem("huaxia.reader.immersiveBar");
      const migrated = window.localStorage.getItem(MIGRATED_KEY) === "1";
      if (!migrated) {
        // 旧版本存下的 always 是「默认值」不是「用户选择」，改回 auto。
        if (raw === "always") {
          window.localStorage.setItem("huaxia.reader.immersiveBar", "auto");
        }
        window.localStorage.setItem(MIGRATED_KEY, "1");
        return "auto";
      }
      return raw === "always" ? "always" : "auto";
    } catch {
      return "auto";
    }
  });
  const [barVisible, setBarVisible] = useState(false);
  const barTimerRef = useRef<number | null>(null);
  useEffect(() => {
    // always 模式：顶栏常显，不需要任何鼠标监听。
    if (!immersive || barMode === "always") {
      setBarVisible(false);
      return;
    }
    const onMove = (event: MouseEvent) => {
      // 1.5.19（主人 2026-12-07）：热区改成「下边缘整条 + 上边缘只有右侧 1/4」。
      // 原来上下两条都是整条 60px：鼠标往上一扫就冒顶栏，画面被打断；
      // 而看漫画时手基本在画面中下部活动，上边缘只有想找右上角那簇按钮时才去碰。
      const nearBottom = event.clientY >= window.innerHeight - 60;
      const nearTop =
        event.clientY <= 60 && event.clientX >= window.innerWidth * 0.75;
      if (nearBottom || nearTop) {
        setBarVisible(true);
        if (barTimerRef.current !== null) {
          window.clearTimeout(barTimerRef.current);
          barTimerRef.current = null;
        }
        return;
      }
      // 离开边缘：1.2 秒后收回（给一点缓冲，别一移开就消失）。
      if (barTimerRef.current === null) {
        barTimerRef.current = window.setTimeout(() => {
          barTimerRef.current = null;
          setBarVisible(false);
        }, 1200);
      }
    };
    window.addEventListener("mousemove", onMove, { passive: true });
    return () => {
      window.removeEventListener("mousemove", onMove);
      if (barTimerRef.current !== null) {
        window.clearTimeout(barTimerRef.current);
        barTimerRef.current = null;
      }
    };
  }, [immersive, barMode]);

  /**
   * 1.4.19：双击顶栏切换窗口全屏（管理员点名「无法双击全屏」）。
   *
   * 用 Tauri 的 setFullscreen 而不是 maximize——全屏才是「沉浸」该有的样子，
   * 最大化还留着任务栏。再双击一次退出全屏。
   */
  const toggleWindowFullscreen = useCallback(async () => {
    try {
      const win = getCurrentWindow();
      const isFull = await win.isFullscreen();
      await win.setFullscreen(!isFull);
    } catch {
      // 拿不到窗口（拆窗/异常）就静默，不影响阅读
    }
  }, []);
  // 阅读 HUD（沉浸态的页码 + 2px 进度线）：追求极简沉浸的人可以关掉（设置 → 阅读）。
  const [showPageHud] = usePersistentFlag("huaxia.reader.showPageHud", true);
  // A16 翻页过渡（可选替换，默认关）：翻页时新页按方向轻滑入。
  const peekTimerRef = useRef(0);
  /** M6.11：加书签时从顶部掉落一个书签图形（600ms 后自动消失）。 */
  const [bookmarkDropKey, setBookmarkDropKey] = useState(0);
  /** M6.12：连读切本时整本横向推进。 */
  const [bookSwitching, setBookSwitching] = useState(false);
  /** M6.16：阅读设置面板调值时舞台做一次极轻的呼吸。 */
  const [tuning, setTuning] = useState(false);
  const tuningTimerRef = useRef(0);
  const [progressPeek, setProgressPeek] = useState<{ page: number; left: number } | null>(null);
  const [pageTransition] = usePersistentFlag("huaxia.reader.pageTransition", false);

  /**
   * M6.2：翻页动效三档 —— none（直接）/ slide（滑动）/ book（翻书）。
   * 旧开关 huaxia.reader.pageTransition=true 时默认按 slide 处理。
   */
  const [pageMode, setPageMode] = useState<"none" | "slide" | "book">(() => {
    try {
      const raw = window.localStorage.getItem("huaxia.reader.pageMode");
      if (raw === "none" || raw === "slide" || raw === "book") return raw;
    } catch {
      /* 读不到就走旧开关 */
    }
    return "none";
  });
  useEffect(() => {
    const onMode = (event: Event) => {
      const next = (event as CustomEvent<string>).detail;
      if (next === "none" || next === "slide" || next === "book") setPageMode(next);
    };
    window.addEventListener("huaxia:reader-page-mode", onMode);
    return () => window.removeEventListener("huaxia:reader-page-mode", onMode);
  }, []);
  const effectivePageMode = pageMode === "none" && pageTransition ? "slide" : pageMode;

  /** M6.2 / M6.3：翻页方向（只给新页做进场，旧页立即卸载）。 */
  const prevPageRef = useRef(0);
  const [pageAnim, setPageAnim] = useState<"" | "is-next" | "is-prev">("");
  useEffect(() => {
    setBookSwitching(true);
    const timer = window.setTimeout(() => setBookSwitching(false), 340);
    return () => window.clearTimeout(timer);
  }, [card.id]);
  useEffect(() => {
    if (!prefsOpen) return;
    const onInput = () => {
      window.clearTimeout(tuningTimerRef.current);
      tuningTimerRef.current = window.setTimeout(() => {
        setTuning(true);
        window.setTimeout(() => setTuning(false), 260);
      }, 120);
    };
    document.addEventListener("input", onInput, true);
    document.addEventListener("change", onInput, true);
    return () => {
      document.removeEventListener("input", onInput, true);
      document.removeEventListener("change", onInput, true);
    };
  }, [prefsOpen]);
  /** M6.1 / M6.17：阅读器舞台持有共享元素名，进出阅读时与卡片封面互相变形。 */
  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    stage.style.viewTransitionName = "hx-reader-stage";
    return () => {
      stage.style.viewTransitionName = "";
    };
  }, []);
  useEffect(() => {
    const prev = prevPageRef.current;
    prevPageRef.current = page;
    if (prev === page) return;
    setPageAnim(page > prev ? "is-next" : "is-prev");
    const timer = window.setTimeout(() => setPageAnim(""), 280);
    return () => window.clearTimeout(timer);
  }, [page]);
  const pageOpsOpen = panel === "pageops";

  // 画廊双击卡片进入时由 LibraryView 指定本次模式；不影响下次的默认记忆。
  useEffect(() => {
    if (!enterMode) return;
    setImmersive(enterMode === "immersive");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enterMode, card.id]);

  // 真无边框（管理员 11-23 要「连标题栏都没了」的版本）：
  // 原生标题栏已全局永久去除，这里只在万一被打开时兜底关掉。
  // ⚠️ 卸载时**绝不能**还原成 true：老代码关阅读器时 `setWindowDecorations(true)`
  // 把原生标题栏开了回来，和自绘窗条叠成「两个框」（管理员 2026-11-26 截图）。
  useEffect(() => {
    void api.setWindowDecorations(false).catch(() => {});
    return () => {
      void api.setWindowDecorations(false).catch(() => {});
    };
  }, []);

  // 沉浸态把顶部标签栏整个藏掉（管理员 2026-11-27「不需要顶部栏框」）：
  // 在 body 上切 class 交给 App.css 显隐。这里只负责「触发重算」，真正的开关
  // 交给 syncImmersiveBodyClass —— 多标签同时挂载时才不会互相拆台。
  useEffect(() => {
    syncImmersiveBodyClass();
    const resync = () => syncImmersiveBodyClass();
    // 切标签时容器的 visibility 变了，重新算一次（否则标签条会一直藏着）
    window.addEventListener("huaxia:active-tab-change", resync);
    return () => {
      window.removeEventListener("huaxia:active-tab-change", resync);
      // 卸载这一帧 DOM 还没移除，延后一帧再算，否则仍会把「可见」算进来
      requestAnimationFrame(syncImmersiveBodyClass);
    };
  }, [immersive]);
  const [bookmarkBusy, setBookmarkBusy] = useState(false);
  const thumbsOpen = panel === "thumbs";
  /** 缩略图栏宽度：分界线可拖，缩略图随空余位置自适应（11-23）。 */
  const [thumbsWidth, setThumbsWidth] = usePersistentSize(
    "huaxia.reader.thumbs",
    168,
    110,
    460,
  );
  /** 播放阅读模式（持久化）：开着的书播完自动翻页、翻完自动换下一本。 */
  const [playback, setPlayback] = useState(() => {
    try {
      return window.localStorage.getItem(PLAYBACK_STORAGE_KEY) === "1";
    } catch {
      return false;
    }
  });
  /** 播放是否正在进行（模式开着也可以用空格暂停）。 */
  const [playing, setPlaying] = useState(false);
  /**
   * 1.4.1：当前页是不是视频页。
   *
   * 滚轮阈值图/影分开配，所以这里要能判断。判据是当前页文件名扩展名——
   * 视频页的阈值更重（默认 420 vs 图片 120），免得看视频时被误触跳走。
   */
  const isVideoPage = useMemo(() => {
    const name = pageData?.name ?? "";
    const ext = name.split(".").pop()?.toLowerCase() ?? "";
    return VIDEO_PAGE_EXT.has(ext);
  }, [pageData?.name]);
  /** M7-C2：本次套用的阅读器档案名（null = 没套，不显示）。 */
  const [profileLabel, setProfileLabel] = useState<string | null>(null);
  /** 档案只在每本第一次进时套一次，用 ref 记住已经套过哪本。 */
  const profileAppliedRef = useRef<number | null>(null);
  /**
   * 1.4.3：滚轮里程条状态。
   * position 0~1（0.5 = 中点，位移点从这里出发），progress 是攒到阈值的比例。
   */
  const [wheelHint, setWheelHint] = useState<{
    progress: number;
    position: number;
    direction: -1 | 0 | 1;
  } | null>(null);
  /** 1.4.3：复位定时器（滚轮停 1 秒收回中点）。 */
  const resetTimerRef = useRef<number | null>(null);
  /** 幻灯播放：不看动图帧数，定时翻页。Ctrl+1~9 设每页秒数，Ctrl+0 关闭。 */
  const [slideshow, setSlideshow] = useState(false);
  const [slideSeconds, setSlideSeconds] = useState(3);
  const [slidePaused, setSlidePaused] = useState(false);
  /** 右键菜单：光标位置；null = 关闭。 */
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  /** 快捷键绑定（设置页可改，改完通过自定义事件同步过来）。 */
  const [shortcuts, setShortcuts] = useState(loadShortcuts);
  const shortcutsRef = useRef(shortcuts);
  useEffect(() => {
    shortcutsRef.current = shortcuts;
  }, [shortcuts]);
  useEffect(() => {
    const sync = () => setShortcuts(loadShortcuts());
    window.addEventListener(SHORTCUTS_CHANGED_EVENT, sync);
    return () => window.removeEventListener(SHORTCUTS_CHANGED_EVENT, sync);
  }, []);

  /**
   * 影匣融合 M7-C2：按类别套一次阅读器档案。
   *
   * 只在「本本第一次进」时跑一次（key = card.id）。档案是默认值不是命令：
   * 用户在阅读器里手动改双页/沉浸/播放，当场生效并写回记忆，档案不会
   * 每翻一页把选择顶回去。关掉设置里的开关就整段跳过，行为回到 1.3.8。
   */
  useEffect(() => {
    if (profileAppliedRef.current === card.id) return;
    profileAppliedRef.current = card.id;
    if (!readerProfileEnabled()) {
      setProfileLabel(null);
      return;
    }
    const guess = inferMediaKind(card);
    const profile = profileForKind(guess.kind, card.pageCount ?? 0);
    setSpread(profile.spread);
    setImmersive(profile.immersive);
    setPlayback(profile.playback);
    setZoomMode(profile.zoomMode);
    setProfileLabel(profile.label);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.id]);

  /** 鼠标手势（6 槽位）与点击分区边界，均可在设置里改。 */
  const [gestures, setGestures] = useState(loadGestures);
  const gesturesRef = useRef(gestures);
  useEffect(() => {
    gesturesRef.current = gestures;
  }, [gestures]);
  useEffect(() => {
    const sync = () => setGestures(loadGestures());
    window.addEventListener(GESTURES_CHANGED_EVENT, sync);
    return () => window.removeEventListener(GESTURES_CHANGED_EVENT, sync);
  }, []);

  const [zones, setZones] = useState(loadZones);
  const zonesRef = useRef(zones);
  useEffect(() => {
    zonesRef.current = zones;
  }, [zones]);
  useEffect(() => {
    const sync = () => setZones(loadZones());
    window.addEventListener(ZONES_CHANGED_EVENT, sync);
    return () => window.removeEventListener(ZONES_CHANGED_EVENT, sync);
  }, []);

  /** 分区边界拖动状态：left / right / null。 */
  const [zoneDragging, setZoneDragging] = useState<"left" | "right" | null>(
    null,
  );
  /** 单击延后触发（给双击让路）：220ms 内双击就取消单击。 */
  const pendingClickRef = useRef<number | null>(null);
  /** 拖拽平移过就不算单击。 */
  const dragMovedRef = useRef(false);

  // 卸载时清掉待触发的单击定时器，避免退出后还去跑动作。
  useEffect(() => {
    return () => {
      if (pendingClickRef.current !== null) {
        window.clearTimeout(pendingClickRef.current);
      }
    };
  }, []);


  // 鼠标后退侧键：沉浸态先退出沉浸，再按一次才退出阅读（管理员 11-22）。
  // 事件由 LibraryView 的侧键处理器派发，避免两边抢同一个 mouseup。
  //
  // 2026-12-06：多个 gallery 标签会同时挂着各自的 Reader，而这两个事件是
  // window 级的 —— 不加判断的话一次侧键会让**所有**阅读标签一起退出
  // （管理员反馈「侧键返回后回到主页，界面黑着」）。只有看得见的那个才响应。
  useEffect(() => {
    const exitImmersive = () => {
      if (!isReaderVisible(rootRef.current)) return;
      setImmersive(false);
    };
    const closeReader = () => {
      if (!isReaderVisible(rootRef.current)) return;
      (onSideBack ?? onClose)();
    };
    window.addEventListener("huaxia:exit-immersive", exitImmersive);
    window.addEventListener("huaxia:close-reader", closeReader);
    return () => {
      window.removeEventListener("huaxia:exit-immersive", exitImmersive);
      window.removeEventListener("huaxia:close-reader", closeReader);
    };
  }, [onClose, onSideBack]);
  /** 当前本每页的动画元数据（帧数/总时长），按页号缓存。播放模式用它决定动图页停留多久。 */
  const [animMetas, setAnimMetas] = useState<Record<number, AnimMeta>>({});
  /** 收藏到散图夹的弹层与目标区（null = 关闭）。 */
  const looseOpen = panel === "loose";
  const [looseCollections, setLooseCollections] = useState<
    { id: number; name: string; folder: string; count: number }[]
  >([]);
  const [looseTarget, setLooseTarget] = useState<number | "">("");
  const [looseBusy, setLooseBusy] = useState(false);
  /** 当前页 <img> 真实 load 完成的时刻（0=还没加载好，-1=兜底已触发）。 */
  const [pageShownAt, setPageShownAt] = useState(0);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const pageDataRef = useRef<ReaderPage | null>(null);
  const cacheRef = useRef<Map<number, ReaderPage>>(new Map());
  const thumbCacheRef = useRef<Map<number, string>>(new Map());
  const inflightRef = useRef<Map<number, Promise<ReaderPage>>>(new Map());
  const decodedRef = useRef<Map<number, Promise<void>>>(new Map());
  /** 常驻挂载池：index → 已 fetch+prepare 的页。范围内的页保持挂载（隐藏），翻页零重载。 */
  const [pool, setPool] = useState<Record<number, ReaderPage>>({});
  /** 池内单页重试 token（拼进 URL 的 t= 参数；递增一次 = 强制 webview 重新请求）。 */
  const [poolTokens, setPoolTokens] = useState<Record<number, number>>({});
/** 池内单页已失败次数（只用于重试退避计时；成功一次就清零，失败不设上限）。 */
const poolRetryRef = useRef<Map<number, number>>(new Map());
/** 压缩包纪元：换本时 +1，用来让散落在外的重试定时器感知「这本已经不在了」。 */
const archiveEpochRef = useRef(0);
  const requestSeqRef = useRef(0);
  const infoRef = useRef<ReaderInfo | null>(null);
  const pageRef = useRef(1);
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const playingRef = useRef(playing);
  playingRef.current = playing;
  const playbackRef = useRef(playback);
  playbackRef.current = playback;
  const metaInflightRef = useRef<Set<number>>(new Set());
  const panSamplesRef = useRef<Array<{ t: number; x: number; y: number }>>([]);
  const panRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    left: number;
    top: number;
  } | null>(null);

  infoRef.current = info;
  pageRef.current = page + 1;
  pageDataRef.current = pageData;

  const fetchPageData = useCallback(
    (index: number, current = false): Promise<ReaderPage> => {
      const cached = cacheRef.current.get(index);
      if (cached) return Promise.resolve(cached);
      const inflight = inflightRef.current.get(index);
      if (inflight) return inflight;

      const request = api
        .readReaderPage(card.id, index, current)
        .then((data) => {
          cacheRef.current.set(data.index, data);
          trimPageCache(cacheRef.current, pageRef.current - 1);
          return data;
        })
        .finally(() => {
          inflightRef.current.delete(index);
        });

      inflightRef.current.set(index, request);
      return request;
    },
    [card.id],
  );

  const preparePage = useCallback(
    (data: ReaderPage): Promise<void> => {
      const existing = decodedRef.current.get(data.index);
      if (existing) return existing;

      const promise = new Promise<void>((resolve) => {
        // 动图（gif / 动画 webp）不在 JS 侧逐帧解码：原始字节交给 webview，
        // 由 Chromium 内核原生播放。但这里仍要先把原始字节拉进 webview 缓存，
        // 否则翻到该页时 <img> 是空的，大动图下载期间会闪一下背景（黑屏）。
        // 缓存预热后 <img> 一挂上就能起播，翻页过程里旧页一直可见，不会闪。
        let settled = false;
        let timer = 0;
        // 预解码只是为了「翻到这一页时立刻有图」。静态页解码很快，超时只是保险。
        const bail = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          resolve();
        };
        const finish = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          if (typeof image.decode === "function") {
            image.decode().then(
              () => resolve(),
              () => resolve(),
            );
          } else {
            resolve();
          }
        };
        const image = new Image();
        image.decoding = "sync";
        image.onload = finish;
        image.onerror = () => {
          // 记成「已解码」会让这一页永远停在破图上：把记忆删掉，下次重来时
          // 还能真正重新预热一次。
          decodedRef.current.delete(data.index);
          bail();
        };
        image.src = readerPageUrl(
          card.id,
          data.index,
          assetToken,
          data.version,
        );
        if (image.complete) finish();
        timer = window.setTimeout(bail, PAGE_DECODE_TIMEOUT);
      });

      decodedRef.current.set(data.index, promise);
      return promise;
    },
    [card.id, assetToken],
  );

  const resetStageScroll = () => {
    const stage = stageRef.current;
    if (!stage) return;
    stage.scrollTop = 0;
    stage.scrollLeft = 0;
  };

  useEffect(() => {
    let cancelled = false;
    // 换本：所有跨本存活的定时器/重试都作废（池、重试计数、token 一并清空）。
    archiveEpochRef.current += 1;
    setInfo(null);
    setPageData(null);
    setError(null);
    setLoading(true);
    setNaturals({});
    setSecondData(null);
    setBookmarks([]);
    setPanel(null);
    setAnimMetas({});
    // 换本（含播放模式跨本连播）保留当前播放状态；模式开着且没被暂停就继续播。
    setPlaying(playingRef.current);
    cacheRef.current.clear();
    thumbCacheRef.current.clear();
    inflightRef.current.clear();
    decodedRef.current.clear();
    metaInflightRef.current.clear();
    setPool({});
    setPoolTokens({});
    poolRetryRef.current.clear();

    api
      .openReader(card.id)
      .then((next) => {
        if (cancelled) return;
        setInfo(next);
        setBookmarks(next.bookmarks ?? []);
        const reachedEnd = next.lastPage >= next.pageCount && next.pageCount > 0;
        const start = reachedEnd
          ? 0
          : next.pageCount > 0
            ? Math.min(Math.max(next.lastPage, 1), next.pageCount) - 1
            : 0;
        setPage(start);
        setPageInput(String(start + 1));
        if (reachedEnd) {
          onNotify("这本已经读完，从头开始", "info");
        } else if (next.lastPage > 1 && next.lastPage <= next.pageCount) {
          onNotify(`已从上次第 ${next.lastPage} 页继续`, "info");
        }
      })
      .catch((openError) => {
        if (cancelled) return;
        setError(String(openError));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [card.id, openToken, onNotify]);

  useEffect(() => {
    if (!info || info.pageCount === 0) return;

    const seq = ++requestSeqRef.current;
    setPageInput(String(page + 1));
    // 换页就重置「真实显示时刻」：等新页的 <img> load 事件重新记。
    setPageShownAt(0);

    const secondIndex = spread && page + 1 < info.pageCount ? page + 1 : null;
    const cached = cacheRef.current.get(page);
    const cachedSecond =
      secondIndex !== null ? (cacheRef.current.get(secondIndex) ?? null) : null;

    if (cached && (secondIndex === null || cachedSecond)) {
      Promise.all([
        preparePage(cached),
        cachedSecond ? preparePage(cachedSecond) : Promise.resolve(),
      ]).then(() => {
        if (seq !== requestSeqRef.current) return;
        resetStageScroll();
        setPageData(cached);
        setSecondData(cachedSecond);
        setError(null);
        setLoading(false);
      });
      return;
    }

    setLoading(true);
    setError(null);
    // 取当前页（含双页第二页）。失败**静默退避重试**直到成功：不亮错误卡、
    // 不停 loading——管理员要求「加载失败就一直加载直到显示」。
    // 整个加载体放在 runLoad 里，重试 = 退避后递归整段重跑；seq 过期
    // （用户已翻页/换本）立即作废本次重试链。
    let attempt = 0;
    let retryTimer = 0;
    const runLoad = () => {
      Promise.all([
        fetchPageData(page, true),
        secondIndex !== null
          ? fetchPageData(secondIndex, true)
          : Promise.resolve(null),
      ])
        .then(async ([first, second]) => {
          await Promise.all([
            preparePage(first),
            second ? preparePage(second) : Promise.resolve(),
          ]);
          if (seq !== requestSeqRef.current) return;
          resetStageScroll();
          setPageData(first);
          setSecondData(second);
          setError(null);
          setLoading(false);
        })
        .catch(() => {
          if (seq !== requestSeqRef.current) return;
          attempt += 1;
          const delay = Math.min(
            RETRY_BACKOFF_BASE_MS * 2 ** Math.min(attempt - 1, 4),
            RETRY_BACKOFF_MAX_MS,
          );
          retryTimer = window.setTimeout(runLoad, delay);
        });
    };
    runLoad();

    return () => window.clearTimeout(retryTimer);
  }, [info, page, spread, card.id, reloadToken, fetchPageData, preparePage]);

  useEffect(() => {
    try {
      window.localStorage.setItem(SPREAD_STORAGE_KEY, spread ? "1" : "0");
    } catch {
      // Local storage may be unavailable; the mode still works for this session.
    }
  }, [spread]);

  // —— 常驻挂载池管理 ——
  // 优先确保 [当前页前 1 / 后 3] 的页 fetch + prepare 完并挂进池里；
  // 已进池的页**常驻不卸载**（管理员要求：显示好了就保存好状态，不要翻回去
  // 又重新加载），只有换本时整池清空。滑出窗口只是不再被优先准备。
  useEffect(() => {
    if (!info || info.pageCount === 0) return;

    const step = spread ? 2 : 1;
    const targets: number[] = [];
    for (let i = 0; i <= POOL_AHEAD; i += 1) {
      const idx = page + i * step;
      if (idx >= 0 && idx < info.pageCount) targets.push(idx);
    }
    for (let i = 1; i <= POOL_BEHIND; i += 1) {
      const idx = page - i * step;
      if (idx >= 0 && idx < info.pageCount && !targets.includes(idx)) targets.push(idx);
    }

    let cancelled = false;
    void (async () => {
      for (const idx of targets) {
        if (cancelled) return;
        try {
          const data = cacheRef.current.get(idx) ?? (await fetchPageData(idx));
          if (cancelled) return;
          /*
            1.5.27：视频页不进池、也不预热。
            以前这里对每一页都 preparePage —— 视频条目会被整条解压进内存缓存，
            一本 5GB 的包里 104 个 mp4 等于把整包解一遍，播放时磁盘和 CPU 全被抢光。
          */
          if (isVideoEntryName(data.name)) continue;
          await preparePage(data);
          if (cancelled) return;
          setPool((prev) => (prev[idx] ? prev : { ...prev, [idx]: data }));
        } catch {
          // 单页进池失败不拖累其他页；该页的错误重试兜底会继续尝试。
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [info, page, spread, card.id, reloadToken, fetchPageData, preparePage]);

  // —— 全包后台预热 ——
  // 从头到尾串行把整本每一页 fetch + prepare 进池（一次一页，不与当前页抢）。
  // 几秒后整本就是热的：随机跳到任何一页（拖进度条 / 输页码 / 到底）都直接出图，
  // 管理员要求「整个压缩包随机翻到任何地方都流畅阅读」。
  // 特大包里后端字节缓存按预算淘汰最早的页，但已显示的页在前端池里始终保留。
  useEffect(() => {
    if (!info || info.pageCount === 0) return;
    const epoch = archiveEpochRef.current;
    let cancelled = false;
    void (async () => {
      for (let i = 0; i < info.pageCount; i += 1) {
        if (cancelled) return;
        try {
          const data = cacheRef.current.get(i) ?? (await fetchPageData(i));
          if (cancelled || archiveEpochRef.current !== epoch) return;
          // 1.5.27：视频页不预热（见上：整包预热会把 mp4 全解出来）。
          if (isVideoEntryName(data.name)) continue;
          await preparePage(data);
          if (cancelled || archiveEpochRef.current !== epoch) return;
          setPool((prev) => (prev[i] ? prev : { ...prev, [i]: data }));
        } catch {
          // 单页预热失败不中断；该页被翻到时由静默重试兜底。
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [info, card.id, reloadToken, fetchPageData, preparePage]);

  useEffect(() => {
    try {
      window.localStorage.setItem(PLAYBACK_STORAGE_KEY, playback ? "1" : "0");
    } catch {
      // Local storage may be unavailable; the mode still works for this session.
    }
    // 模式开关直接驱动播放：打开就播，关掉就停。
    setPlaying(playback);
  }, [playback]);

  // 当前页是动图、且开着播放模式时，才去取元数据（帧数 / 总时长）。
  // 元数据只影响播放模式的停留时长；正常阅读时不需要，所以不取——动图多时
  // 「扫一遍帧头」也是开销，能省则省。显示本身完全不依赖它。
  useEffect(() => {
    if (!playback) return;
    if (!pageData || !isAnimName(pageData.name)) return;
    const index = pageData.index;
    if (animMetas[index] || metaInflightRef.current.has(index)) return;

    metaInflightRef.current.add(index);
    let cancelled = false;
    api
      .readAnimMeta(card.id, index)
      .then((meta) => {
        if (cancelled) return;
        setAnimMetas((previous) => ({ ...previous, [index]: meta }));
      })
      .catch(() => {
        // 拿不到元数据就按静态页记下来（播放按 2 秒停留走），否则播放模式会
        // 一直等不到时长而卡在当前页。
        if (!cancelled) {
          setAnimMetas((previous) => ({
            ...previous,
            [index]: {
              animated: false,
              frames: 0,
              totalDurationMs: 0,
              width: 0,
              height: 0,
            },
          }));
        }
      })
      .finally(() => {
        metaInflightRef.current.delete(index);
      });
    return () => {
      cancelled = true;
    };
  }, [playback, pageData, card.id, animMetas]);

  // —— 动图播放 ——
  // 动图页直接把原图（gif / 动画 webp）交给 webview，由 Chromium 内核原生播放：
  // 帧时序、合成、透明都由内核处理，不重编码、不逐帧搬运，所以既流畅也不闪黑。
  // token = 全局重试 token + 单页重试 token：单页自愈只 bump 自己的 token，
  // 邻页重挂不会把所有 <img> 的 URL 全换一遍（换了就会整池重新解码）。
  const pageToken = (index: number) =>
    assetToken + (poolTokens[index] ?? 0);
  const mainSrc = pageData
    ? readerPageUrl(card.id, pageData.index, pageToken(pageData.index), pageData.version)
    : null;

  /**
   * 1.5.27（主人：「画匣阅读模式要能播放视频，压缩包里多种类型文件也要能播」）：
   *
   * 图片走 `gallery://page/...` 没问题，但那一路没有 Range —— 压缩包里的 mp4
   * 常常几十上百兆，`<video>` 拿不到 Range 就拖不动进度条，很多容器直接播不了。
   * 现在视频页先「解压落盘」（readerPrepareVideo），再挂 `gallery://stream/...`，
   * 由协议层按 Range 回字节；没准备好时先给一句「正在解压视频」。
   */
  const [videoSrc, setVideoSrc] = useState<string | null>(null);
  const [videoPreparing, setVideoPreparing] = useState(false);
  useEffect(() => {
    setVideoSrc(null);
    if (!isVideoPage || !pageData) {
      setVideoPreparing(false);
      return;
    }
    let cancelled = false;
    setVideoPreparing(true);
    api
      .readerPrepareVideo(card.id, pageData.index)
      .then(() => {
        if (cancelled) return;
        setVideoSrc(
          readerStreamUrl(
            card.id,
            pageData.index,
            pageToken(pageData.index),
            pageData.version,
          ),
        );
      })
      .catch((error) => {
        if (cancelled) return;
        // 解不出来（加密包 / 超限 / 非视频容器）就走原来的错误路径，别卡在等待态。
        setVideoPreparing(false);
        console.warn("视频预热失败", error);
        handleImageError(pageData.index);
      })
      .finally(() => {
        if (!cancelled) setVideoPreparing(false);
      });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isVideoPage, pageData?.index, pageData?.version, card.id]);

  // 播放模式节拍：动图按真实总时长播一遍再翻页，静态页停 2 秒；
  // 翻到本尾自动换下一本，没有下一本就结束播放。
  // 动图的计时起点 = <img> 真实 load 完成那一刻（pageShownAt）——大动图从
  // pageData 就位到真正起播有几百毫秒差，从就位起算会切在动画中段，
  // 衔接不连贯（管理员反馈）。等 3 秒还等不到 load（如正静默重试）就按
  // 兜底起点计整段时长，宁可稍长也不把播放卡死。
  useEffect(() => {
    if (!playing || !info || info.pageCount === 0 || !pageData) return;
    const looksAnim = isAnimName(pageData.name);
    const meta = animMetas[pageData.index];
    // 动图页等元数据到位再计时：否则长动图会被当成静态页 2 秒翻走。
    // 元数据拿不到时上面的 catch 已把它记成静态页，不会永久等待。
    if (looksAnim && !meta) return;

    if (looksAnim && pageShownAt === 0) {
      const fallback = window.setTimeout(
        () => setPageShownAt(-1),
        PLAYBACK_LOAD_FALLBACK_MS,
      );
      return () => window.clearTimeout(fallback);
    }

    const startedAt = looksAnim && pageShownAt > 0 ? pageShownAt : 0;
    const raw =
      meta?.animated && meta.totalDurationMs > 0
        ? meta.totalDurationMs
        : STATIC_PAGE_DWELL_MS;
    const elapsed = startedAt > 0 ? Date.now() - startedAt : 0;
    const duration = Math.min(
      Math.max(raw - elapsed + PLAYBACK_GRACE_MS, PLAYBACK_MIN_PAGE_MS),
      PLAYBACK_MAX_PAGE_MS,
    );

    const timer = window.setTimeout(() => {
      const count = info.pageCount;
      // 1.4.1：自动推进按播放排序走（队列循环 / 单个 / 随机循环）。
      // 单个模式返回 -1 = 停在当前，不自动走。
      const order = readPlayOrder();
      const target = nextIndex(page, count, order, 1);
      if (target >= 0) {
        setPage(target);
        return;
      }
      if (order === "single") {
        // 单个模式：播完就停，不换本也不报「到最后一页」。
        setPlaying(false);
        return;
      }
      if (onSwitchArchive && hasNextArchive) {
        onSwitchArchive(1);
        return;
      }
      setPlaying(false);
      onNotify("已经到最后一页，播放结束", "info");
    }, duration);
    return () => window.clearTimeout(timer);
  }, [
    playing,
    info,
    pageData,
    animMetas,
    page,
    spread,
    pageShownAt,
    hasNextArchive,
    onSwitchArchive,
    onNotify,
  ]);

  // 幻灯播放：每 slideSeconds 秒翻一页，不看动图帧数。读完换下一本/下一话
  // （与 GIF 播放同一条路，走 onSwitchArchive，所以合集连读在幻灯下也生效）。
  useEffect(() => {
    if (!slideshow || slidePaused) return;
    const timer = window.setTimeout(() => {
      const count = info?.pageCount ?? 0;
      const nextIndex = page + (spread ? 2 : 1);
      if (nextIndex < count) {
        setPage(Math.min(nextIndex, count - 1));
        return;
      }
      if (onSwitchArchive && hasNextArchive) {
        onSwitchArchive(1);
        return;
      }
      setSlideshow(false);
      onNotify("已经到最后一页，幻灯播放结束", "info");
    }, Math.max(1, slideSeconds) * 1000);
    return () => window.clearTimeout(timer);
  }, [
    slideshow,
    slidePaused,
    slideSeconds,
    info,
    page,
    spread,
    hasNextArchive,
    onSwitchArchive,
    onNotify,
  ]);

  useEffect(() => {
    if (!info) return;
    const timer = window.setTimeout(() => {
      void api
        .setReadingProgress(card.id, page + 1)
        .then(() => onProgressRef.current?.(card.id, page + 1))
        .catch(() => {});
    }, 700);
    return () => window.clearTimeout(timer);
  }, [page, info, card.id]);

  useEffect(() => {
    return () => {
      if (infoRef.current && infoRef.current.pageCount > 0) {
        const lastPage = pageRef.current;
        void api
          .setReadingProgress(card.id, lastPage)
          .then(() => onProgressRef.current?.(card.id, lastPage))
          .catch(() => {});
      }
    };
  }, [card.id]);

  const goTo = useCallback(
    (index: number) => {
      const count = info?.pageCount ?? 0;
      if (count === 0) return;
      setPage(Math.min(Math.max(index, 0), count - 1));
    },
    [info],
  );

  const step = spread ? 2 : 1;
  const goNext = useCallback(() => {
    const count = info?.pageCount ?? 0;
    if (count === 0) return;
    const nextIndex = page + step;
    if (nextIndex < count) {
      setPage(Math.min(nextIndex, count - 1));
      return;
    }
    // 已经是最后一页：合集连读时直接接下一话；否则保持原样停在末页。
    if (continuousNext && hasNextArchive && onSwitchArchive) {
      onSwitchArchive(1);
      onNotify("这一话读完，自动接下一话", "info");
    }
  }, [
    info,
    page,
    step,
    continuousNext,
    hasNextArchive,
    onSwitchArchive,
    onNotify,
  ]);
  const goPrev = useCallback(() => goTo(page - step), [goTo, page, step]);

  /** 任何手动操作（翻页/缩放/拖动/跳页）都暂停播放，交给用户接管。 */
  const pausePlayback = useCallback(() => {
    setPlaying(false);
  }, []);

  const togglePlayback = useCallback(() => {
    // 两种播放互斥：开 GIF 播放就关幻灯，反之亦然。
    setSlideshow(false);
    setSlidePaused(false);
    setPlayback((value) => !value);
  }, []);

  const toggleSlideshow = useCallback(() => {
    setPlaying(false);
    setSlidePaused(false);
    setSlideshow((value) => !value);
  }, []);

  const copyCurrentPage = useCallback(() => {
    void api
      .copyReaderPage(card.id, page)
      .then(() => onNotify("当前页已复制到剪贴板", "success"))
      .catch((error) => onNotify(`复制失败：${String(error)}`, "error"));
  }, [card.id, page, onNotify]);

  const revealArchive = useCallback(() => {
    void api
      .revealInExplorer(card.filePath)
      .catch((error) => onNotify(`定位失败：${String(error)}`, "error"));
  }, [card.filePath, onNotify]);

  /**
   * 1.4.18：把当前页设为画集封面（管理员点名「阅读模式工具栏缺失设封面功能」）。
   *
   * 以前封面永远是第一张图，看到喜欢的一页没法设。现在右键菜单里一条就换掉，
   * 后端把这一页缩放到封面尺寸写进缓存并更新 cover_key。
   */
  const setCurrentPageAsCover = useCallback(() => {
    void api
      .setArchiveCover(card.id, page)
      .then(() => onNotify("已把当前页设为封面", "success"))
      .catch((error) => onNotify(`设封面失败：${String(error)}`, "error"));
  }, [card.id, page, onNotify]);

  const wallpaperCurrentPage = useCallback(() => {
    void api
      .setDesktopWallpaper(card.id, page)
      .then(() => onNotify("已设为桌面壁纸", "success"))
      .catch((error) => onNotify(`设置壁纸失败：${String(error)}`, "error"));
  }, [card.id, page, onNotify]);

  const toggleSpread = useCallback(() => {
    setSpread((value) => !value);
  }, []);

  const currentPage = page + 1;
  /** 双页模式下右页页码（单页模式等于当前页）。 */
  const rightPage = spread
    ? Math.min(page + 2, info?.pageCount ?? page + 2)
    : currentPage;
  const currentBookmark = bookmarks.find(
    (bookmark) => bookmark.page === currentPage,
  );
  const rightBookmark = bookmarks.find((bookmark) => bookmark.page === rightPage);

  /** 打开「收藏到散图」弹层：拉散图区列表，默认选最新创建的。 */
  /** 选定散图区：顺手记住，之后按 P / [ / ] 直接收藏不再问。 */
  const pickLooseTarget = useCallback((id: number | "") => {
    setLooseTarget(id);
    try {
      if (id === "") {
        window.localStorage.removeItem("huaxia.reader.looseTarget");
      } else {
        window.localStorage.setItem("huaxia.reader.looseTarget", String(id));
      }
    } catch {
      // 存不了就只在本次会话生效
    }
  }, []);

  const openLoosePicker = useCallback(async () => {
    togglePanel("loose");
    try {
      const list = await api.looseListCollections();
      setLooseCollections(list);
      // 优先用上次选定的那个（还在就用），否则退回第一个。
      const remembered = Number(
        window.localStorage.getItem("huaxia.reader.looseTarget") ?? "",
      );
      const kept = list.find((collection) => collection.id === remembered);
      setLooseTarget(kept?.id ?? list[0]?.id ?? "");
    } catch (error) {
      onNotify(`读取散图区失败：${String(error)}`, "error");
    }
  }, [onNotify, togglePanel]);

  /** 把当前页收进散图夹：mode = pointer（指向源页，零空间）| extract（提取另存）。 */
  const collectToLoose = useCallback(
    async (mode: "pointer" | "extract") => {
      if (!pageData || looseTarget === "" || looseBusy) return;
      setLooseBusy(true);
      try {
        const collectionId = Number(looseTarget);
        if (mode === "pointer") {
          await api.looseCollectPage(collectionId, card.id, pageData.index);
        } else {
          await api.looseExtractPage(collectionId, card.id, pageData.index);
        }
        const target = looseCollections.find((c) => c.id === collectionId);
        onNotify(
          mode === "pointer"
            ? `已收藏到「${target?.name ?? "散图区"}」（指向源页，不占空间）`
            : `已提取到「${target?.name ?? "散图区"}」文件夹`,
          "success",
        );
        setPanel(null);
      } catch (error) {
        onNotify(`收藏失败：${String(error)}`, "error");
      } finally {
        setLooseBusy(false);
      }
    },
    [pageData, looseTarget, looseBusy, looseCollections, card.id, onNotify],
  );

  const toggleBookmark = useCallback(async () => {
    setBookmarkDropKey((key) => key + 1);
    if (!info || bookmarkBusy) return;
    setBookmarkBusy(true);
    try {
      if (currentBookmark) {
        await api.removeReaderBookmark(card.id, currentBookmark.id);
        setBookmarks((previous) =>
          previous.filter((bookmark) => bookmark.id !== currentBookmark.id),
        );
        onNotify(`已移除第 ${currentPage} 页书签`, "info");
      } else {
        const created = await api.addReaderBookmark(card.id, currentPage);
        setBookmarks((previous) =>
          [
            ...previous.filter((bookmark) => bookmark.page !== created.page),
            created,
          ].sort((left, right) => left.page - right.page),
        );
        onNotify(`已收藏第 ${currentPage} 页`, "success");
      }
    } catch (bookmarkError) {
      onNotify(`书签操作失败：${String(bookmarkError)}`, "error");
    } finally {
      setBookmarkBusy(false);
    }
  }, [info, bookmarkBusy, currentBookmark, card.id, currentPage, onNotify]);

  /**
   * 左/右页书签（顶栏两枚半实心星 + `;` `'` + 右键菜单）：
   * 该页没有书签就加，已经有就**移除**（以前只加不删，反复按会一直提示「已有书签」）。
   * 双页模式 left=左页、right=右页；单页模式两者都作用于当前页。
   */
  const toggleBookmarkAt = useCallback(
    async (kind: "left" | "right") => {
      if (!info || bookmarkBusy) return;
      const targetPage =
        kind === "right" && spread
          ? Math.min(page + 2, info.pageCount)
          : currentPage;
      const existing = bookmarks.find((bookmark) => bookmark.page === targetPage);
      setBookmarkBusy(true);
      try {
        if (existing) {
          await api.removeReaderBookmark(card.id, existing.id);
          setBookmarks((previous) =>
            previous.filter((bookmark) => bookmark.id !== existing.id),
          );
          onNotify(`已移除第 ${targetPage} 页书签`, "info");
          return;
        }
        const created = await api.addReaderBookmark(card.id, targetPage);
        setBookmarks((previous) =>
          [
            ...previous.filter((bookmark) => bookmark.page !== created.page),
            created,
          ].sort((left, right) => left.page - right.page),
        );
        onNotify(`已添加第 ${targetPage} 页书签`, "success");
      } catch (bookmarkError) {
        onNotify(`书签操作失败：${String(bookmarkError)}`, "error");
      } finally {
        setBookmarkBusy(false);
      }
    },
    [info, bookmarkBusy, spread, page, currentPage, bookmarks, card.id, onNotify],
  );

  const removeBookmark = useCallback(
    async (bookmark: ReaderBookmark) => {
      setBookmarkBusy(true);
      try {
        await api.removeReaderBookmark(card.id, bookmark.id);
        setBookmarks((previous) =>
          previous.filter((item) => item.id !== bookmark.id),
        );
        onNotify(`已移除第 ${bookmark.page} 页书签`, "info");
      } catch (bookmarkError) {
        onNotify(`删除书签失败：${String(bookmarkError)}`, "error");
      } finally {
        setBookmarkBusy(false);
      }
    },
    [card.id, onNotify],
  );

  const zoomIn = useCallback(() => {
    if (zoomMode !== "actual") {
      setZoomMode("actual");
      setZoom(1);
      return;
    }
    setZoom((value) =>
      Math.min(ZOOM_MAX, Math.round((value + ZOOM_STEP) * 100) / 100),
    );
  }, [zoomMode]);

  const zoomOut = useCallback(() => {
    if (zoomMode !== "actual") {
      setZoomMode("actual");
      setZoom(0.75);
      return;
    }
    setZoom((value) =>
      Math.max(ZOOM_MIN, Math.round((value - ZOOM_STEP) * 100) / 100),
    );
  }, [zoomMode]);

  /** 快捷键收藏：用上次选过的散图区；一次都没选过就弹面板让选。 */
  const quickFavorite = useCallback(
    async (kind: "page" | "left" | "right") => {
      if (!info || looseBusy) return;
      const index =
        kind === "right" && spread
          ? Math.min(page + 1, Math.max(0, (info?.pageCount ?? 1) - 1))
          : page;
      const saved = Number(
        window.localStorage.getItem("huaxia.reader.looseTarget") ?? "",
      );
      if (!Number.isFinite(saved) || saved <= 0) {
        void openLoosePicker();
        onNotify(
          "先在面板里选一个散图区，之后按快捷键就能直接收藏",
          "info",
        );
        return;
      }
      setLooseBusy(true);
      try {
        await api.looseCollectPage(saved, card.id, index);
        onNotify(`已收藏第 ${index + 1} 页到散图夹`, "success");
      } catch (error) {
        onNotify(`收藏失败：${String(error)}`, "error");
      } finally {
        setLooseBusy(false);
      }
    },
    [info, looseBusy, spread, page, openLoosePicker, card.id, onNotify],
  );

  /**
   * 统一动作分发：键盘、鼠标手势、右键菜单共用一套语义。
   * 这样「一个动作」只有一处实现，改键/改手势都不会出现行为不一致。
   */
  const runAction = useCallback(
    (action: ShortcutAction | GestureAction) => {
      switch (action) {
        case "none":
          return;
        case "nextPage":
          pausePlayback();
          goNext();
          break;
        case "prevPage":
          pausePlayback();
          goPrev();
          break;
        case "firstPage":
          pausePlayback();
          goTo(0);
          break;
        case "lastPage":
          pausePlayback();
          goTo(Math.max(0, (info?.pageCount ?? 1) - 1));
          break;
        case "zoomIn":
          pausePlayback();
          zoomIn();
          break;
        case "zoomOut":
          pausePlayback();
          zoomOut();
          break;
        case "fitPage":
          setZoomMode("fit");
          break;
        case "fitWidth":
          setZoomMode("width");
          break;
        case "toggleSpread":
          toggleSpread();
          break;
        case "toggleImmersive":
          setImmersive(!immersive);
          break;
        case "toggleFullscreen":
          void toggleWindowFullscreen();
          break;
        case "togglePlayback":
          togglePlayback();
          break;
        case "toggleBookmark":
          void toggleBookmark();
          break;
        case "openBookmarks":
          setPanel("bookmarks");
          break;
        case "bookmarkLeft":
          void toggleBookmarkAt("left");
          break;
        case "bookmarkRight":
          void toggleBookmarkAt("right");
          break;
        case "openDetail":
          onOpenDetail?.();
          break;
        case "copyPage":
          copyCurrentPage();
          break;
        case "revealArchive":
          revealArchive();
          break;
        case "toggleThumbs":
          togglePanel("thumbs");
          break;
        case "prevArchive":
          pausePlayback();
          onSwitchArchive?.(-1);
          break;
        case "nextArchive":
          pausePlayback();
          onSwitchArchive?.(1);
          break;
        case "favoritePage":
          void quickFavorite("page");
          break;
        case "favoriteLeft":
          void quickFavorite("left");
          break;
        case "favoriteRight":
          void quickFavorite("right");
          break;
      }
    },
    [
      pausePlayback,
      goNext,
      goPrev,
      goTo,
      info,
      zoomIn,
      zoomOut,
      toggleSpread,
      immersive,
      togglePlayback,
      toggleBookmark,
      toggleBookmarkAt,
      onOpenDetail,
      copyCurrentPage,
      revealArchive,
      onSwitchArchive,
      quickFavorite,
    ],
  );

  // Ctrl+滚轮：动作走手势配置（默认放大/缩小）。不带 Ctrl 的滚轮不改缩放。
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      event.preventDefault();
            const map = gesturesRef.current;
      // M6.4：以鼠标位置为锚点 —— 缩放后把光标下的那一点留在原地。
      const rect = stage.getBoundingClientRect();
      const px = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
      const py = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
      const offsetX = event.clientX - rect.left;
      const offsetY = event.clientY - rect.top;
      runAction(event.deltaY < 0 ? map.ctrlWheelUp : map.ctrlWheelDown);
      requestAnimationFrame(() => {
        stage.scrollLeft = px * stage.scrollWidth - offsetX;
        stage.scrollTop = py * stage.scrollHeight - offsetY;
      });
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [runAction]);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      // 隐藏标签里的实例不许抢按键 —— keydown 挂在 window 上，多开几个阅读
      // 标签时一次 Esc 会把它们全关掉（2026-12-06 实机）。
      if (!isReaderVisible(rootRef.current)) return;
      // 详情浮层开着时按键全部让给浮层（它自己处理 Esc 关闭）。
      if (detailOpen) return;

      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
        return;
      }

      // Ctrl+C = 复制当前页；Ctrl+Enter = 资源管理器定位画集。
      if (
        event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "c"
      ) {
        event.preventDefault();
        copyCurrentPage();
        return;
      }
      if (
        event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        event.key === "Enter"
      ) {
        event.preventDefault();
        revealArchive();
        return;
      }

      // Ctrl+数字 = 幻灯播放速度（Ctrl+N = 每 N 秒一页，Ctrl+0 = 关闭）。
      // Ctrl+H = 老板键：整窗隐藏，Ctrl+Shift+H 全局呼回（Rust 侧注册）。
      if (
        event.ctrlKey &&
        !event.shiftKey &&
        !event.altKey &&
        /^[0-9]$/.test(event.key)
      ) {
        event.preventDefault();
        if (event.key === "0") {
          setSlideshow(false);
          onNotify("幻灯播放已关闭", "info");
        } else {
          const seconds = Number(event.key);
          setPlaying(false);
          setSlideSeconds(seconds);
          setSlidePaused(false);
          setSlideshow(true);
          onNotify(`幻灯播放：每 ${seconds} 秒翻一页（Ctrl+0 关闭）`, "info");
        }
        return;
      }
      // 老板键藏窗：绑定可在设置里改（默认 Ctrl+H）。
      // 全局呼回键由 Rust 注册（设置面板里改），窗口藏起之后前端收不到。
      if (matchShortcut(event, shortcutsRef.current) === "bossHide") {
        event.preventDefault();
        // M2.9：隐藏前先给一帧「退场暗示」（内容淡出 + 轻微缩小，110ms），
        // 总延迟不超过 130ms，否则用户会觉得按键有延迟。
        if (document.documentElement.dataset.motion === "off") {
          void api.hideMainWindow();
        } else {
          document.body.classList.add("is-boss-hiding");
          window.setTimeout(() => {
            void api.hideMainWindow();
            window.setTimeout(
              () => document.body.classList.remove("is-boss-hiding"),
              200,
            );
          }, 110);
        }
        onNotify(
          `窗口已隐藏（${shortcutsRef.current.bossRecall || "Ctrl+Shift+H"} 呼回）`,
          "info",
        );
        return;
      }

      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "BUTTON" ||
          target.tagName === "SELECT" ||
          target.tagName === "A" ||
          target.isContentEditable ||
          // 焦点在能自己响应空格的控件上时让出原生行为：
          // 否则空格既翻页又吃掉按钮激活，键盘用户没法用空格按按钮。
          target.closest("[role='button'], [role='link']") !== null)
      ) {
        return;
      }

      if (!info) return;

      // 空格是结构键：按状态切换「下一页 / 播放暂停」，Shift+空格反向翻页。
      if (event.key === " ") {
        event.preventDefault();
        if (event.shiftKey) {
          pausePlayback();
          goPrev();
        } else if (playback) {
          setPlaying((value) => !value);
        } else if (slideshow) {
          setSlidePaused((value) => !value);
        } else {
          pausePlayback();
          goNext();
        }
        return;
      }

      // 其余动作键走用户绑定表（设置 → 快捷键 可改），统一由 runAction 执行。
      const action = matchShortcut(event, shortcutsRef.current);
      if (!action) return;
      event.preventDefault();
      runAction(action);
    };

    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [
    info,
    goTo,
    goNext,
    goPrev,
    onClose,
    zoomIn,
    zoomOut,
    toggleSpread,
    toggleBookmark,
    onSwitchArchive,
    detailOpen,
    playback,
    pausePlayback,
    togglePlayback,
    onOpenDetail,
    immersive,
    setImmersive,
    copyCurrentPage,
    revealArchive,
    slideshow,
    setPanel,
  ]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    /**
     * 1.4.1：滚轮翻页改成「攒里程」。
     *
     * 老逻辑是「时间窗 200ms + 固定 40 阈值」，一滚就翻，管理员说容易误触。
     * 现在用 WheelAccumulator：方向一致才累加，攒够阈值才翻一次，
     * 阈值图/影分开配（视频更重），攒的过程中给虚影提示。
     */
    const wheelAcc = new WheelAccumulator();

    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        pausePlayback();
        if (event.deltaY < 0) zoomIn();
        else zoomOut();
        return;
      }

      const unit =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? stage.clientHeight
            : 1;
      const dx = event.deltaX * unit;
      const dy = event.deltaY * unit;
      const horizontal = event.shiftKey || Math.abs(dx) > Math.abs(dy);
      const delta = horizontal
        ? event.shiftKey && dx === 0
          ? dy
          : dx
        : dy;
      if (delta === 0) return;

      // Zoomed-in pages stay pannable: keep native scrolling until an edge.
      if (horizontal) {
        const max = stage.scrollWidth - stage.clientWidth;
        if (
          max > 1 &&
          ((delta < 0 && stage.scrollLeft > 0) ||
            (delta > 0 && stage.scrollLeft < max - 1))
        ) {
          return;
        }
      } else {
        const max = stage.scrollHeight - stage.clientHeight;
        if (
          max > 1 &&
          ((delta < 0 && stage.scrollTop > 0) ||
            (delta > 0 && stage.scrollTop < max - 1))
        ) {
          return;
        }
      }

      event.preventDefault();

      // 1.4.1：滚轮动作可另绑音量（默认翻页）。
      if (readWheelAction() === "volume") {
        setWheelHint(null);
        return;
      }

      const now = performance.now();

      /*
        1.4.21（管理员点名「视频播放，里程条未应用，反而给画廊应用了，
        取消所有图片的里程条，为视频适配里程条滚轮翻阅队列的功能」）：

        **图片页彻底不走里程条逻辑**——滚一下就翻页，不攒行程、不显示提示。
        以前图片页虽然不显示里程条，但仍在攒行程（阈值 120），
        滚一下半才翻页，手感是「卡一下才动」，跟「呼出即翻页」不符。

        **视频页**才用里程条：攒够阈值翻到队列里的下一个视频，
        位移点从中点出发，滚轮停 1 秒复位。
      */
      if (!isVideoPage) {
        setWheelHint(null);
        if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
        wheelAcc.reset();
        pausePlayback();
        if (delta > 0) goNext();
        else if (delta < 0) goPrev();
        return;
      }

      const threshold = readVideoThreshold();

      // 阈值 0 = 关闭：视频也「滚一下就翻」，不显示里程条。
      if (isWheelThresholdOff(threshold)) {
        setWheelHint(null);
        if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
        wheelAcc.reset();
        pausePlayback();
        if (delta > 0) goNext();
        else if (delta < 0) goPrev();
        return;
      }

      const direction = wheelAcc.push(delta, threshold, now);

      if (direction === 0) {
        if (!readWheelHintEnabled()) {
          setWheelHint(null);
          return;
        }
        const progress = wheelAcc.progress(threshold);
        setWheelHint(
          progress > 0.02
            ? {
                progress,
                position: wheelAcc.position(threshold),
                direction: wheelAcc.direction(),
              }
            : null,
        );
        // 复位定时器：1 秒没新输入就收回中点。
        if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
        resetTimerRef.current = window.setTimeout(() => {
          wheelAcc.reset();
          setWheelHint(null);
        }, WHEEL_RESET_MS);
        return;
      }

      // 攒够了：翻到队列里的下一个（视频页就是下一个视频）。
      if (resetTimerRef.current) window.clearTimeout(resetTimerRef.current);
      setWheelHint(null);
      pausePlayback();
      if (direction > 0) goNext();
      else goPrev();
    };

    stage.addEventListener("wheel", handleWheel, { passive: false });
    return () => stage.removeEventListener("wheel", handleWheel);
  }, [goNext, goPrev, zoomIn, zoomOut, pausePlayback, isVideoPage]);

  const commitPageInput = useCallback(() => {
    const count = info?.pageCount ?? 0;
    if (count === 0) return;
    const parsed = Number.parseInt(pageInput, 10);
    if (Number.isNaN(parsed)) {
      setPageInput(String(page + 1));
      return;
    }
    pausePlayback();
    goTo(parsed - 1);
    setPageInput(String(Math.min(Math.max(parsed, 1), count)));
  }, [info, pageInput, page, goTo, pausePlayback]);

  /**
   * 图片加载失败时的静默自愈。
   *
   * 协议层只在后端缓存未命中时返回 404（字节缓存预算已按整包加大，正常情况
   * 不该出现）。无论失败的是当前可见页还是池内邻页：一律 bump 单页 token 强制
   * webview 重新请求，并把该页重新 fetch/prepare 进后端缓存，按退避节奏
   * **一直重试到显示为止**——绝不亮「加载失败」错误卡、绝不退池
   * （管理员明确要求）。退避只为了避免对真坏页热循环烧 CPU。
   */
  const handleImageError = (index: number) => {
    const failed = poolRetryRef.current.get(index) ?? 0;
    poolRetryRef.current.set(index, failed + 1);
    decodedRef.current.delete(index);
    const isVisible =
      pageData?.index === index || (spread && visibleSecond?.index === index);
    const epoch = archiveEpochRef.current;
    const fetchPageDataRef = fetchPageData;
    const preparePageRef = preparePage;
    const delay = Math.min(
      RETRY_BACKOFF_BASE_MS * 2 ** Math.min(failed, 4),
      RETRY_BACKOFF_MAX_MS,
    );
    window.setTimeout(() => {
      // 换本之后这本的定时器全部作废（epoch 不匹配）。
      if (archiveEpochRef.current !== epoch) return;
      setPoolTokens((prev) => ({ ...prev, [index]: (prev[index] ?? 0) + 1 }));
      // 404 的根因多半是后端缓存被淘汰：重新拉进缓存再重挂。
      void fetchPageDataRef(index, isVisible)
        .then((data) => preparePageRef(data))
        .catch(() => {});
    }, delay);
  };

  const handleImageLoad = useCallback(
    (
      index: number,
      event: ReactSyntheticEvent<HTMLImageElement | HTMLVideoElement>,
    ) => {
      // 1.4.1：视频页也走这里（用元数据就绪当就绪信号）。
      // 视频没有 naturalWidth，用 videoWidth；两者都没有就按 0 处理，
      // 只是拿不到原始尺寸，不影响显示。
      const target = event.currentTarget;
      const naturalWidth =
        "naturalWidth" in target ? target.naturalWidth : target.videoWidth;
      const naturalHeight =
        "naturalHeight" in target ? target.naturalHeight : target.videoHeight;
      setNaturals((previous) => ({
        ...previous,
        [index]: { width: naturalWidth, height: naturalHeight },
      }));
      // 记录当前页真实显示时刻：播放模式的动图计时从这一刻起算，
      // 和 Chromium 实际开始播动画对齐（否则翻页会切在动画中段）。
      if (index === (pageDataRef.current?.index ?? -1)) {
        setPageShownAt(Date.now());
      }
      // 成功即清零退避计数：之后若再失败，退避从头算。
      poolRetryRef.current.delete(index);
    },
    [],
  );

  // —— 顶部进度条：点击 / 拖动直接跳到对应位置 ——
  // 视觉上还是那条细进度线，但热区上下各扩 6px；按住拖动可连续扫页，
  // 松手落在最终位置。任何跳转都先暂停播放模式（与其他手动操作一致）。
  const seekRef = useRef(false);
  const seekTo = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!info || info.pageCount === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const fraction = Math.min(
      Math.max((event.clientX - rect.left) / rect.width, 0),
      0.999,
    );
    pausePlayback();
    goTo(Math.floor(fraction * info.pageCount));
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    if (!stage || event.button !== 0) return;
    if (
      stage.scrollWidth <= stage.clientWidth &&
      stage.scrollHeight <= stage.clientHeight
    ) {
      return;
    }
    pausePlayback();
    dragMovedRef.current = false;
    panRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: stage.scrollLeft,
      top: stage.scrollTop,
    };
    stage.setPointerCapture(event.pointerId);
    setDragging(true);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    const pan = panRef.current;
    if (!stage || !pan || pan.pointerId !== event.pointerId) return;
    if (
      Math.abs(event.clientX - pan.startX) > 4 ||
      Math.abs(event.clientY - pan.startY) > 4
    ) {
      dragMovedRef.current = true;
    }
    stage.scrollLeft = pan.left - (event.clientX - pan.startX);
        stage.scrollLeft = pan.left - (event.clientX - pan.startX);
    stage.scrollTop = pan.top - (event.clientY - pan.startY);
    // M6.5：记最近 3 帧的指针位置，松手时算速度。
    const samples = panSamplesRef.current;
    samples.push({ t: performance.now(), x: event.clientX, y: event.clientY });
    if (samples.length > 3) samples.shift();
  };

  /** 单击分区：按边界比例判断落在左/中/右，延后 220ms 给双击让路。 */
  const handleStageClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (dragMovedRef.current) {
      dragMovedRef.current = false;
      return;
    }
    // 详情浮层开着时，单击画面只关详情——不排定翻页动作，避免「关详情顺手翻页」。
    if (detailOpen) {
      if (pendingClickRef.current !== null) {
        window.clearTimeout(pendingClickRef.current);
        pendingClickRef.current = null;
      }
      onCloseDetail?.();
      return;
    }
    const rect = event.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const ratio = (event.clientX - rect.left) / rect.width;
    const { left, right } = zonesRef.current;
    const slot: GestureSlot =
      ratio < left ? "clickLeft" : ratio > right ? "clickRight" : "clickCenter";
    if (pendingClickRef.current !== null) {
      window.clearTimeout(pendingClickRef.current);
    }
    pendingClickRef.current = window.setTimeout(() => {
      pendingClickRef.current = null;
      runAction(gesturesRef.current[slot]);
    }, 220);
  };

  /** 双击：按手势配置执行（默认切沉浸），并取消待触发的单击。 */
  const handleStageDoubleClick = () => {
    if (pendingClickRef.current !== null) {
      window.clearTimeout(pendingClickRef.current);
      pendingClickRef.current = null;
    }
    runAction(gesturesRef.current.doubleClick);
  };

  /** 拖动分区边界：按指针 x 比例改写 left/right 并持久化。 */
  const startZoneDrag = (
    edge: "left" | "right",
    event: ReactPointerEvent<HTMLDivElement>,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    setZoneDragging(edge);
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();

    const move = (moveEvent: PointerEvent) => {
      const ratio = Math.min(
        0.94,
        Math.max(0.06, (moveEvent.clientX - rect.left) / rect.width),
      );
      setZones((current) => {
        const next =
          edge === "left"
            ? { left: Math.min(ratio, current.right - 0.08), right: current.right }
            : { left: current.left, right: Math.max(ratio, current.left + 0.08) };
        zonesRef.current = next;
        return next;
      });
    };
    const up = () => {
      setZoneDragging(null);
      saveZones(zonesRef.current);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const stage = stageRef.current;
    const pan = panRef.current;
    if (stage && pan?.pointerId === event.pointerId) {
      stage.releasePointerCapture(event.pointerId);
      // M6.5：松手后按最近几帧的速度滑行并衰减（rAF，不用 CSS 过渡）。
      const samples = panSamplesRef.current;
      if (samples.length >= 2) {
        const first = samples[0];
        const last = samples[samples.length - 1];
        const dt = Math.max(1, last.t - first.t);
        let vx = -(last.x - first.x) / dt;
        let vy = -(last.y - first.y) / dt;
        let prevT = performance.now();
        const step = (now: number) => {
          const frameDt = Math.min(34, now - prevT);
          prevT = now;
          stage.scrollLeft += vx * frameDt;
          stage.scrollTop += vy * frameDt;
          vx *= 0.94;
          vy *= 0.94;
          if (Math.abs(vx) + Math.abs(vy) > 0.02) requestAnimationFrame(step);
        };
        if (Math.abs(vx) + Math.abs(vy) > 0.05) requestAnimationFrame(step);
      }
    }
    panSamplesRef.current = [];
    panRef.current = null;
    setDragging(false);
  };

  const pageCount = info?.pageCount ?? 0;  const lastVisible =
    spread && page + 1 < pageCount ? page + 1 : page;
  const visibleSecond =
    pageData && secondData && secondData.index === pageData.index + 1
      ? secondData
      : null;
  const currentName =
    pageData && pageData.index === page
      ? visibleSecond
        ? `${pageData.name} + ${visibleSecond.name}`
        : pageData.name
      : "正在读取…";
  const pageLabel =
    pageCount > 0
      ? spread && page + 1 < pageCount
        ? `${page + 1}–${page + 2} / ${pageCount}`
        : `${page + 1} / ${pageCount}`
      : "—";
  const progress =
    pageCount > 0 ? Math.min(100, ((lastVisible + 1) / pageCount) * 100) : 0;
  const canNext =
    pageCount > 0 &&
    (page + step < pageCount ||
      (continuousNext && hasNextArchive && onSwitchArchive != null));
  const zoomLabel =
    zoomMode === "fit"
      ? "适应页面"
      : zoomMode === "width"
        ? "适应宽度"
        : `${Math.round(zoom * 100)}%`;

  const imageStyleFor = (data: ReaderPage) => {
    const natural = naturals[data.index];
    return zoomMode === "actual" && natural
      ? { width: natural.width * zoom, height: natural.height * zoom }
      : undefined;
  };

  // 右键菜单条目：经典看图器风格分组（翻页/缩放/视图/播放/图片操作/退出）。
  const menuEntries: ReaderMenuEntry[] = [
    { label: "上一页", hint: "←", onClick: () => { pausePlayback(); goPrev(); }, disabled: page <= 0 },
    {
      label: "下一页",
      hint: "→",
      onClick: () => { pausePlayback(); goNext(); },
      disabled: (info?.pageCount ?? 0) > 0 && page + step >= (info?.pageCount ?? 0),
    },
    { label: "第一页", hint: "Home", onClick: () => { pausePlayback(); goTo(0); }, disabled: page <= 0 },
    {
      label: "最后一页",
      hint: "End",
      onClick: () => { pausePlayback(); goTo((info?.pageCount ?? 1) - 1); },
      disabled: (info?.pageCount ?? 0) <= 0 || page >= (info?.pageCount ?? 1) - 1,
    },
    { label: "放大", hint: "+", dividerBefore: true, onClick: () => { pausePlayback(); zoomIn(); } },
    { label: "缩小", hint: "-", onClick: () => { pausePlayback(); zoomOut(); } },
    { label: "适应页面", hint: "0", onClick: () => setZoomMode("fit") },
    { label: "适应宽度", onClick: () => setZoomMode("width") },
    { label: "原始大小", onClick: () => { setZoomMode("actual"); setZoom(1); } },
    {
      label: playback ? "关闭 GIF 播放" : "GIF 播放",
      hint: "P",
      dividerBefore: true,
      onClick: togglePlayback,
    },
    {
      label: slideshow ? "关闭幻灯播放" : `幻灯播放（每 ${slideSeconds}s）`,
      hint: "Ctrl+1~9",
      onClick: toggleSlideshow,
    },
    // 1.3.2（借鉴 VLC 的播放速度控制）：幻灯间隔就地加减，不用记快捷键。
    {
      label: "幻灯加快（-1s）",
      onClick: () => setSlideSeconds((value) => Math.max(1, value - 1)),
      disabled: slideSeconds <= 1,
    },
    {
      label: "幻灯减慢（+1s）",
      onClick: () => setSlideSeconds((value) => Math.min(30, value + 1)),
      disabled: slideSeconds >= 30,
    },
    { label: spread ? "关闭双页" : "双页", hint: "D", dividerBefore: true, onClick: toggleSpread },
    {
      label: immersive ? "退出沉浸模式" : "沉浸模式",
      hint: "F",
      onClick: () => setImmersive(!immersive),
    },
    { label: currentBookmark ? "移除书签" : "添加书签", hint: "B", onClick: () => void toggleBookmark() },
    { label: "书签列表", hint: "L", onClick: () => setPanel("bookmarks") },
    spread
      ? {
          label: "收藏左页到散图夹",
          hint: "[",
          dividerBefore: true,
          onClick: () => void quickFavorite("left"),
        }
      : {
          label: "收藏当前页到散图夹",
          hint: "P",
          dividerBefore: true,
          onClick: () => void quickFavorite("page"),
        },
    ...(spread
      ? [
          {
            label: "收藏右页到散图夹",
            hint: "]",
            onClick: () => void quickFavorite("right"),
          } as ReaderMenuEntry,
        ]
      : []),
    {
      label: spread ? "添加左页书签" : "添加当前页书签",
      hint: ";",
      dividerBefore: true,
      onClick: () => void toggleBookmarkAt("left"),
    },
    ...(spread
      ? [
          {
            label: "添加右页书签",
            hint: "'",
            onClick: () => void toggleBookmarkAt("right"),
          } as ReaderMenuEntry,
        ]
      : []),
    { label: "画廊详情", hint: "I", dividerBefore: true, onClick: () => onOpenDetail?.() },
    { label: "阅读设置（手势 / 快捷键）", onClick: () => togglePanel("prefs") },
    { label: "复制当前页到剪贴板", hint: "Ctrl+C", onClick: copyCurrentPage },
    // 1.4.18：设封面（以前只有第一张图能当封面，看到喜欢的一页没法换）。
    { label: "把当前页设为封面", onClick: setCurrentPageAsCover },
    { label: "在资源管理器中显示", hint: "Ctrl+Enter", onClick: revealArchive },
    { label: "设为桌面壁纸", onClick: wallpaperCurrentPage },
    { label: "退出阅读", hint: "Esc", dividerBefore: true, onClick: onClose },
  ];

  return (
    <div
      ref={rootRef}
      className={`reader${immersive ? " is-immersive" : ""}${
        immersive && barMode === "auto" ? " is-bar-auto" : ""
      }${immersive && barVisible ? " is-bar-visible" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-label={`阅读 ${card.title}`}
      onContextMenu={(event) => {
        event.preventDefault();
        setMenu({ x: event.clientX, y: event.clientY });
      }}
    >
      <header
        className="reader-head"
        /*
          1.4.19（管理员点名「沉浸阅读时，画匣阅读自动呼出的顶端工具栏无法拖动，
          无法双击全屏」）：

          顶栏要能当窗口标题栏用：
          - 按住空白处拖动窗口（data-tauri-drag-region）；
          - 双击切换最大化/全屏。
          按钮和输入框上不接管（它们自己的点击优先）。
        */
        data-tauri-drag-region
        onDoubleClick={(event) => {
          const target = event.target as HTMLElement;
          if (target.closest("button, input, select, textarea, a")) return;
          event.preventDefault();
          void toggleWindowFullscreen();
        }}
      >
        <div className="reader-head-title">
          <span className="reader-icon">
            <BookIcon width={16} height={16} />
          </span>
          <div>
            <p className="eyebrow">READER</p>
            <h2 title={card.title}>{card.title}</h2>
          </div>
        </div>
        <div className="reader-head-meta">
          {profileLabel && (
            <span className="reader-profile-chip" title="按画集类别自动套用的阅读档案；手动改过就以手动为准">
              {profileLabel}
            </span>
          )}
          <span className="reader-page-counter">
            {pageCount > 0 ? pageLabel : "—"}
          </span>
          <span className="reader-page-name" title={pageData?.name ?? ""}>
            {currentName}
          </span>
          <div className="reader-head-tools">
            {onSwitchArchive && (
              <>
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => onSwitchArchive(-1)}
                  disabled={!hasPrevArchive}
                  aria-label="上一本画集"
                  title="上一本 ([)"
                >
                  <ChevronLeftIcon width={16} height={16} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => onSwitchArchive(1)}
                  disabled={!hasNextArchive}
                  aria-label="下一本画集"
                  title="下一本 (])"
                >
                  <ChevronRightIcon width={16} height={16} />
                </button>
              </>
            )}
            <button
              type="button"
              className={`icon-button${immersive ? " is-active" : ""}`}
              onClick={() => setImmersive(!immersive)}
              aria-label="沉浸阅读（无框）"
              title="沉浸阅读：隐藏顶栏与进度条，鼠标一动即浮现 (F)"
            >
              <svg
                viewBox="0 0 16 16"
                width={16}
                height={16}
                fill="none"
                stroke="currentColor"
                strokeWidth={1.4}
                strokeLinecap="round"
                aria-hidden="true"
              >
                <path d="M2 6V3.2h3M14 6V3.2h-3M2 10v2.8h3M14 10v2.8h-3" />
              </svg>
            </button>
            <button
              type="button"
              className={`icon-button${pageOpsOpen ? " is-active" : ""}`}
              onClick={() => togglePanel("pageops")}
              disabled={pageCount === 0}
              aria-label="图片管理"
              title="图片管理：增删本画集的单页（zip/cbz）"
            >
              <svg
                viewBox="0 0 16 16"
                width={16}
                height={16}
                fill="none"
                stroke="currentColor"
                strokeWidth={1.4}
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <rect x="2" y="2" width="9" height="9" rx="1.2" />
                <path d="M13 5v8a1 1 0 0 1-1 1H5" />
                <path d="M6.5 5.6l1.6 1.8 1.9-2.3" />
              </svg>
            </button>
            <button
              type="button"
              className={`icon-button${thumbsOpen ? " is-active" : ""}`}
              onClick={() => togglePanel("thumbs")}
              disabled={pageCount === 0}
              aria-label="页面缩略图"
              title="页面缩略图 (T)"
            >
              <GridIcon width={16} height={16} />
            </button>
            {/* 1.4.1：播放列表（播放详情）。打开时能看整本清单并跳转。 */}
            <button
              type="button"
              className={`icon-button${playlistOpen ? " is-active" : ""}`}
              onClick={() => togglePanel("playlist")}
              disabled={pageCount === 0}
              aria-label="播放列表"
              title="播放列表（看整本清单并跳转）"
            >
              <PlayIcon width={16} height={16} />
            </button>
            {/* 书签：双页模式左/右各一枚（星形半实心，实心半边即方向）；已有书签整枚填实。 */}
            {spread ? (
              <>
                <button
                  type="button"
                  className={`icon-button${currentBookmark ? " is-active" : ""}`}
                  onClick={() => void toggleBookmarkAt("left")}
                  disabled={bookmarkBusy || pageCount === 0}
                  aria-label={currentBookmark ? "移除左页书签" : "添加左页书签"}
                  title={`左页书签（第 ${currentPage} 页）· 已有则移除 (;)`}
                >
                  <StarHalfIcon
                    side="left"
                    filled={Boolean(currentBookmark)}
                    width={16}
                    height={16}
                  />
                </button>
                <button
                  type="button"
                  className={`icon-button${rightBookmark ? " is-active" : ""}`}
                  onClick={() => void toggleBookmarkAt("right")}
                  disabled={bookmarkBusy || pageCount === 0}
                  aria-label={rightBookmark ? "移除右页书签" : "添加右页书签"}
                  title={`右页书签（第 ${rightPage} 页）· 已有则移除 (')`}
                >
                  <StarHalfIcon
                    side="right"
                    filled={Boolean(rightBookmark)}
                    width={16}
                    height={16}
                  />
                </button>
              </>
            ) : (
              <button
                type="button"
                className={`icon-button${currentBookmark ? " is-active" : ""}`}
                onClick={() => void toggleBookmark()}
                disabled={bookmarkBusy || pageCount === 0}
                aria-label={currentBookmark ? "移除当前页书签" : "收藏当前页"}
                title={currentBookmark ? "移除当前页书签 (B)" : "收藏当前页 (B)"}
              >
                <StarIcon width={16} height={16} />
              </button>
            )}
            {/* 收藏键跟随单双页：双页左/右各一枚半实心心（实心半边即方向，不再挂「左/右」小字）。 */}
            {spread ? (
              <>
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => void quickFavorite("left")}
                  disabled={pageCount === 0 || looseBusy}
                  aria-label="收藏左页到散图夹"
                  title="收藏左页到散图夹 ( [ )"
                >
                  <HeartHalfIcon side="left" width={16} height={16} />
                </button>
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => void quickFavorite("right")}
                  disabled={pageCount === 0 || looseBusy}
                  aria-label="收藏右页到散图夹"
                  title="收藏右页到散图夹 ( ] )"
                >
                  <HeartHalfIcon side="right" width={16} height={16} />
                </button>
              </>
            ) : (
              <button
                type="button"
                className="icon-button"
                onClick={() => void quickFavorite("page")}
                disabled={pageCount === 0 || looseBusy}
                aria-label="收藏当前页到散图夹"
                title="收藏当前页到散图夹 ( P )"
              >
                <HeartIcon width={16} height={16} />
              </button>
            )}
            <div style={{ position: "relative" }}>
              <button
                type="button"
                className={`icon-button${looseOpen ? " is-active" : ""}`}
                onClick={() => void openLoosePicker()}
                disabled={pageCount === 0}
                aria-label="收藏当前页到散图夹"
                title="收藏当前页到散图夹"
              >
                <FolderIcon width={16} height={16} />
              </button>
              {looseOpen && (
                <div className="loose-picker">
                  <div className="loose-picker-head">
                    <strong>收藏到散图夹</strong>
                    <button
                      type="button"
                      className="loose-picker-x"
                      onClick={() => setPanel(null)}
                      aria-label="关闭"
                      title="关闭"
                    >
                      ×
                    </button>
                  </div>
                  <p className="loose-picker-tip">
                    选一个散图区（记住选择，之后 P / [ / ] 直接用它）
                  </p>
                  <div className="loose-picker-list">
                    {looseCollections.length === 0 && (
                      <p className="loose-picker-empty">还没有散图区，先到主页建一个</p>
                    )}
                    {looseCollections.map((collection) => {
                      const active = looseTarget === collection.id;
                      return (
                        <button
                          key={collection.id}
                          type="button"
                          className={`loose-picker-item${active ? " is-active" : ""}`}
                          onClick={() => pickLooseTarget(collection.id)}
                          title={collection.folder}
                        >
                          <span className="loose-picker-item-name">
                            {collection.name}
                          </span>
                          <span className="loose-picker-item-count">
                            {collection.count}
                          </span>
                          {active && <span className="loose-picker-item-check">✓</span>}
                        </button>
                      );
                    })}
                  </div>
                  <div className="loose-picker-actions">
                    <button
                      type="button"
                      className="loose-picker-primary"
                      disabled={looseTarget === "" || looseBusy}
                      onClick={() => void collectToLoose("pointer")}
                      title="指向源页：不占空间；源画集删除后失效"
                    >
                      收藏这一页
                    </button>
                    <button
                      type="button"
                      className="loose-picker-secondary"
                      disabled={looseTarget === "" || looseBusy}
                      onClick={() => void collectToLoose("extract")}
                      title="把这一页提取成独立文件，存进区的文件夹"
                    >
                      提取成文件
                    </button>
                  </div>
                </div>
              )}
            </div>
            <button
              type="button"
              className={`icon-button${bookmarksOpen ? " is-active" : ""}`}
              onClick={() => togglePanel("bookmarks")}
              aria-label="书签列表"
              title="书签列表 (L)"
            >
              <BookIcon width={16} height={16} />
              {bookmarks.length > 0 && (
                <span className="reader-bookmark-count">{bookmarks.length}</span>
              )}
            </button>
            {onOpenDetail && (
              <button
                type="button"
                className={`icon-button${detailOpen ? " is-active" : ""}`}
                onClick={onOpenDetail}
                aria-label="详情与编辑"
                title="详情与编辑 (I)"
              >
                <InfoIcon width={16} height={16} />
              </button>
            )}
            {/* 齿轮常驻：设置面板在阅读器内就地弹出，不依赖工作台标签切换
                （管理员 2026-11-27：gallery 标签里根本没有齿轮）。 */}
            <button
              type="button"
              className={`icon-button${prefsOpen ? " is-active" : ""}`}
              onClick={() => togglePanel("prefs")}
              aria-label="阅读设置"
              title="阅读设置：鼠标手势 / 快捷键（也可在右键菜单进入）"
            >
              <GearIcon width={16} height={16} />
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={onClose}
              aria-label="关闭阅读器"
            >
              <CloseIcon width={16} height={16} />
            </button>
          </div>
        </div>
      </header>

      {bookmarksOpen && (
        <aside className="reader-bookmarks" aria-label="书签列表">
          <header>
            <h3>书签</h3>
            <button
              type="button"
              className="icon-button"
              onClick={() => setPanel(null)}
              aria-label="关闭书签列表"
            >
              <CloseIcon width={14} height={14} />
            </button>
          </header>
          {bookmarks.length === 0 ? (
            <p className="reader-bookmark-empty">
              还没有书签。按 B 或点击星标收藏当前页。
            </p>
          ) : (
            <ul>
              {bookmarks.map((bookmark) => (
                <li
                  key={bookmark.id}
                  className={bookmark.page === currentPage ? "is-current" : ""}
                >
                  <button
                    type="button"
                    className="reader-bookmark-jump"
                    onClick={() => {
                      pausePlayback();
                      goTo(bookmark.page - 1);
                    }}
                  >
                    第 {bookmark.page} 页
                  </button>
                  <button
                    type="button"
                    className="reader-bookmark-remove"
                    onClick={() => void removeBookmark(bookmark)}
                    disabled={bookmarkBusy}
                    aria-label={`删除第 ${bookmark.page} 页书签`}
                  >
                    <TrashIcon width={13} height={13} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>
      )}

      <div
        className="reader-progress is-seekable"
        role="slider"
        aria-label="阅读进度（点击或拖动直接跳页）"
        aria-valuemin={1}
        aria-valuemax={Math.max(pageCount, 1)}
        aria-valuenow={Math.min(lastVisible + 1, Math.max(pageCount, 1))}
        onPointerDown={(event) => {
          seekRef.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          seekTo(event);
        }}
                onPointerMove={(event) => {
          if (seekRef.current) seekTo(event);
          // M6.10：hover 120ms 后浮出「第 N 页」预览（JS 延迟，避免快速划过时残留）。
          const rect = event.currentTarget.getBoundingClientRect();
          const fraction =
            rect.width > 0
              ? Math.min(Math.max((event.clientX - rect.left) / rect.width, 0), 0.999)
              : 0;
          const pageNo = Math.floor(fraction * Math.max(pageCount, 1)) + 1;
          window.clearTimeout(peekTimerRef.current);
          peekTimerRef.current = window.setTimeout(() => {
            setProgressPeek({ page: pageNo, left: fraction * 100 });
          }, 120);
        }}
        onPointerLeave={() => {
          window.clearTimeout(peekTimerRef.current);
          setProgressPeek(null);
        }}
        onPointerUp={(event) => {
          seekRef.current = false;
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
        }}
      >
                <span style={{ width: `${progress}%` }} />
        {bookmarkDropKey > 0 && (
          <span key={bookmarkDropKey} className="reader-bookmark-drop" aria-hidden="true" />
        )}
        {progressPeek && (
          <em className="reader-progress-peek" style={{ left: `${progressPeek.left}%` }}>
            第 {progressPeek.page} 页
          </em>
        )}
      </div>

      <div className="reader-body">
        {/*
          1.4.1：播放列表（播放详情）。
          列出整本的页与视频，标出当前项、标出视频页（▶），点哪条跳哪条。
          与缩略图栏互斥（同一个 panel 状态），不会叠在一起。
        */}
        {playlistOpen && pageCount > 0 && (
          <aside className="reader-playlist" aria-label="播放列表">
            <header>
              <h3>播放列表</h3>
              <button
                type="button"
                className="icon-button"
                onClick={() => setPanel(null)}
                aria-label="关闭播放列表"
                title="关闭播放列表"
              >
                <CloseIcon width={14} height={14} />
              </button>
            </header>
            <p className="reader-playlist-meta">
              共 {pageCount} 项 · 当前第 {page + 1} 项
            </p>
            <div className="reader-playlist-list">
              {Array.from({ length: pageCount }, (_, index) => {
                // 页名不额外请求（逐页 IPC 太重）：当前页用真实名字，
                // 挂载池里有的用池里的，其余显示序号。
                // 视频页靠扩展名判断，拿不到名字就按图片处理——
                // 只是图标不同，不影响跳转。
                const name =
                  index === page
                    ? (pageData?.name ?? `第 ${index + 1} 页`)
                    : (pool[index]?.name ?? `第 ${index + 1} 页`);
                const ext = name.split(".").pop()?.toLowerCase() ?? "";
                const isVideo = VIDEO_PAGE_EXT.has(ext);
                return (
                  <button
                    type="button"
                    key={index}
                    className={`reader-playlist-item${
                      index === page ? " is-active" : ""
                    }`}
                    onClick={() => {
                      pausePlayback();
                      goTo(index);
                    }}
                    title={name}
                  >
                    <span className="reader-playlist-index">{index + 1}</span>
                    <span className="reader-playlist-kind">
                      {isVideo ? "▶" : "▣"}
                    </span>
                    <span className="reader-playlist-name">{name}</span>
                  </button>
                );
              })}
            </div>
          </aside>
        )}

        {thumbsOpen && pageCount > 0 && (
          <>
          <aside
            className="reader-thumbs"
            aria-label="页面缩略图"
            style={{ width: thumbsWidth }}
          >
            <header>
              <h3>页面</h3>
              <button
                type="button"
                className="icon-button"
                onClick={() => setPanel(null)}
                aria-label="关闭缩略图侧栏"
                title="关闭缩略图侧栏 (T)"
              >
                <CloseIcon width={14} height={14} />
              </button>
            </header>
            <div className="reader-thumbs-list">
              {Array.from({ length: pageCount }, (_, index) => (
                <ReaderThumb
                  key={index}
                  archiveId={card.id}
                  index={index}
                  active={index === page || (spread && index === page + 1)}
                  cache={thumbCacheRef.current}
                  onSelect={(index) => {
                    pausePlayback();
                    goTo(index);
                  }}
                />
              ))}
            </div>
          </aside>
          <Splitter
            label="缩略图栏"
            value={thumbsWidth}
            min={110}
            max={460}
            onChange={setThumbsWidth}
            onReset={() => setThumbsWidth(168)}
          />
          </>
        )}

        <div
          ref={stageRef}
          className={`reader-stage is-${zoomMode}${spread ? " is-spread" : ""}${dragging ? " is-dragging" : ""}${pageTransition ? " page-anim" : ""} hx-page-${effectivePageMode}${pageAnim ? ` ${pageAnim}` : ""}${bookSwitching ? " hx-book-switch" : ""}${tuning ? " is-tuning" : ""}`}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onClick={handleStageClick}
          onDoubleClick={handleStageDoubleClick}
        >
          {/*
            1.4.3：滚轮里程条（重做）。
            - 只在视频页出现（图片页不呼出，避免遮挡画面）。
            - 放右下角边角，长度缩短。
            - 轨道有宽度但不填充颜色；位移点是纯色圆点，跟主题色。
            - 位移点从中点出发（position 0.5），往上往下各走一半。
            - 透明度由设置控制 0~100%。
          */}
          {wheelHint && (
            <div
              className="reader-wheel-hint"
              style={{ opacity: readWheelOpacity() / 100 }}
              aria-hidden="true"
            >
              <span className="reader-wheel-hint-track" />
              <span
                className="reader-wheel-hint-dot"
                style={{ top: `${Math.round(wheelHint.position * 100)}%` }}
              />
            </div>
          )}
          {/* 分区边界：两条可拖动的竖线，平时几乎看不见，悬停变亮。 */}
          <div
            className={`reader-zone-handle is-left${zoneDragging === "left" ? " is-dragging" : ""}`}
            style={{ left: `${zones.left * 100}%` }}
            onPointerDown={(event) => startZoneDrag("left", event)}
            title="拖动调整「上一页区」边界"
          />
          <div
            className={`reader-zone-handle is-right${zoneDragging === "right" ? " is-dragging" : ""}`}
            style={{ left: `${zones.right * 100}%` }}
            onPointerDown={(event) => startZoneDrag("right", event)}
            title="拖动调整「下一页区」边界"
          />
          {pageData && mainSrc &&
            (isVideoPage ? (
              /*
                1.4.1：万能播放——压缩包里的视频页直接播。
                用原生 <video>，WebView2 自带解码，不引第三方播放器。
                只收 mp4/m4v/webm/ogv（后端 is_video_name 白名单），
                mkv/avi 这些解不了的仍归影匣。
              */
              <>
                {!videoSrc ? (
                  <div className="reader-video-wait" role="status">
                    <span className="reader-video-wait-dot" aria-hidden="true" />
                    {videoPreparing ? "正在解压视频…" : "正在准备播放…"}
                  </div>
                ) : null}
              <video
                key={`${pageData.index}-${pageToken(pageData.index)}`}
                className="reader-video"
                src={videoSrc ?? undefined}
                controls
                autoPlay
                playsInline
                preload="auto"
                /* 1.4.21：跟着全局静音走（默认鼠标中键一按全静）。 */
                ref={(node) => {
                  if (node) bindVideoToGlobalMute(node);
                }}
                onLoadedMetadata={(event) => {
                  // 视频页没有「图片加载完成」的概念，用元数据就绪当就绪信号，
                  // 否则播放模式的计时器会一直等不到。
                  handleImageLoad(pageData.index, event);
                }}
                onError={() => handleImageError(pageData.index)}
              />
              </>
            ) : spread ? (
              <div className="reader-spread">
                <img
                  key={`${pageData.index}-${pageToken(pageData.index)}`}
                  src={mainSrc}
                  alt={pageData.name}
                  style={imageStyleFor(pageData)}
                  decoding={isAnimName(pageData.name) ? "async" : "sync"}
                  draggable={false}
                  onLoad={(event) => handleImageLoad(pageData.index, event)}
                  onError={() => handleImageError(pageData.index)}
                />
                {visibleSecond && (
                  <img
                    key={`${visibleSecond.index}-${pageToken(visibleSecond.index)}`}
                    src={readerPageUrl(
                      card.id,
                      visibleSecond.index,
                      pageToken(visibleSecond.index),
                      visibleSecond.version,
                    )}
                    alt={visibleSecond.name}
                    style={imageStyleFor(visibleSecond)}
                    decoding={isAnimName(visibleSecond.name) ? "async" : "sync"}
                    draggable={false}
                    onLoad={(event) =>
                      handleImageLoad(visibleSecond.index, event)
                    }
                    onError={() => handleImageError(visibleSecond.index)}
                  />
                )}
              </div>
            ) : (
              <img
                key={`${pageData.index}-${pageToken(pageData.index)}`}
                src={mainSrc}
                alt={pageData.name}
                style={imageStyleFor(pageData)}
                decoding={isAnimName(pageData.name) ? "async" : "sync"}
                draggable={false}
                onLoad={(event) => handleImageLoad(pageData.index, event)}
                onError={() => handleImageError(pageData.index)}
              />
            ))}

          {/* 挂载池：隐藏渲染邻页（尤其动图页），让 Chromium 提前缓存
              解码结果——翻页时浏览器内是热数据，0ms 出图。
              她/它们不可见、不拦截事件，失败由池渲染的错误兜底静默处理。 */}
          {!pageData && !error && <div className="reader-next-peek" aria-hidden="true" />}
          {info && info.pageCount > 0 &&
            Object.entries(pool)
              .filter(([idx]) => {
                const i = Number(idx);
                return i !== pageData?.index && i !== visibleSecond?.index;
              })
              .sort(([a], [b]) => Number(a) - Number(b))
              .map(([idx, poolPage]) => (
                <img
                  key={`pool-${idx}-${pageToken(Number(idx))}`}
                  className="reader-pool-img"
                  src={readerPageUrl(
                    card.id,
                    poolPage.index,
                    pageToken(poolPage.index),
                    poolPage.version,
                  )}
                  alt=""
                  decoding="async"
                  draggable={false}
                  onLoad={(event) => handleImageLoad(poolPage.index, event)}
                  onError={() => handleImageError(poolPage.index)}
                />
              ))}

          {!pageData && loading && (
            <div className="reader-state">
              <span className="spinner" />
              <p>
                {info ? `正在读取第 ${page + 1} 页…` : "正在打开压缩包…"}
              </p>
            </div>
          )}

          {/* error 只在「打开压缩包就失败」时出现（fatal）；阅读中的页面加载
              失败走静默重试，永不亮错误卡（管理员明确要求）。 */}
          {error && (
            <div className="reader-state is-error">
              <AlertIcon width={22} height={22} />
              <p>{error}</p>
              {!info && (
                <button
                  type="button"
                  className="btn btn-ghost btn-compact"
                  onClick={() => {
                    setOpenToken((value) => value + 1);
                    setReloadToken((value) => value + 1);
                  }}
                >
                  重试
                </button>
              )}
            </div>
          )}

          {pageData && loading && (
            <span className="reader-busy" aria-hidden="true">
              <span className="spinner" />
            </span>
          )}
        </div>
      </div>

      <footer className="reader-bar">
        <div className="reader-nav">
          {onSwitchArchive && (
            <button
              type="button"
              className="btn btn-ghost btn-compact"
              disabled={!hasPrevArchive}
              onClick={() => onSwitchArchive(-1)}
              title="上一本画集 ([)"
            >
              <ChevronLeftIcon width={14} height={14} />
              上一本
            </button>
          )}
          <button
            type="button"
            className="btn btn-ghost btn-compact"
            disabled={pageCount === 0 || page <= 0}
            onClick={() => {
              pausePlayback();
              goTo(0);
            }}
            title="到顶 (Home)"
          >
            <FirstPageIcon width={14} height={14} />
            到顶
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-compact"
            disabled={page <= 0}
            onClick={goPrev}
          >
            <ChevronLeftIcon width={14} height={14} />
            上一页
          </button>
          <label className="reader-page-jump">
            第
            <input
              value={pageInput}
              inputMode="numeric"
              aria-label="跳转页码"
              onChange={(event) =>
                setPageInput(event.target.value.replace(/[^\d]/g, ""))
              }
              onBlur={commitPageInput}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitPageInput();
                  event.currentTarget.blur();
                } else if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  setPageInput(String(page + 1));
                  event.currentTarget.blur();
                }
              }}
            />
            页
            <span>/ {pageCount || "—"}</span>
          </label>
          <button
            type="button"
            className="btn btn-ghost btn-compact"
            disabled={!canNext}
            onClick={goNext}
          >
            下一页
            <ChevronRightIcon width={14} height={14} />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-compact"
            disabled={!canNext}
            onClick={() => {
              pausePlayback();
              goTo(pageCount - 1);
            }}
            title="到底 (End)"
          >
            到底
            <LastPageIcon width={14} height={14} />
          </button>
          {onSwitchArchive && (
            <button
              type="button"
              className="btn btn-ghost btn-compact"
              disabled={!hasNextArchive}
              onClick={() => onSwitchArchive(1)}
              title="下一本画集 (])"
            >
              下一本
              <ChevronRightIcon width={14} height={14} />
            </button>
          )}
        </div>

        <div className="reader-zoom">
          <button
            type="button"
            className="reader-zoom-step"
            onClick={zoomOut}
            aria-label="缩小"
            title="缩小"
          >
            −
          </button>
          <span className="reader-zoom-label">{zoomLabel}</span>
          <button
            type="button"
            className="reader-zoom-step"
            onClick={zoomIn}
            aria-label="放大"
            title="放大"
          >
            +
          </button>
          <div className="reader-zoom-presets">
            <button
              type="button"
              className={zoomMode === "fit" ? "is-active" : ""}
              onClick={() => setZoomMode("fit")}
            >
              页面
            </button>
            <button
              type="button"
              className={zoomMode === "width" ? "is-active" : ""}
              onClick={() => setZoomMode("width")}
            >
              宽度
            </button>
            <button
              type="button"
              className={zoomMode === "actual" && zoom === 1 ? "is-active" : ""}
              onClick={() => {
                setZoomMode("actual");
                setZoom(1);
              }}
            >
              100%
            </button>
            <button
              type="button"
              className={spread ? "is-active" : ""}
              onClick={toggleSpread}
              title="双页模式 (D)"
            >
              双页
            </button>
            <button
              type="button"
              className={playback ? "is-active" : ""}
              onClick={togglePlayback}
              title="GIF 播放 (P)：动图播完整段再翻页，翻完换下一本；空格暂停/继续"
            >
              {playback && playing ? (
                <PauseIcon width={11} height={11} />
              ) : (
                <PlayIcon width={11} height={11} />
              )}
              GIF播放
            </button>
            <button
              type="button"
              className={slideshow ? "is-active" : ""}
              onClick={toggleSlideshow}
              title="幻灯播放：定时翻页不看动图帧数。Ctrl+1~9 设每页秒数，Ctrl+0 关闭，空格暂停/继续"
            >
              {slideshow && !slidePaused ? (
                <PauseIcon width={11} height={11} />
              ) : (
                <PlayIcon width={11} height={11} />
              )}
              幻灯{slideshow ? `·${slideSeconds}s` : ""}
            </button>
          </div>
        </div>
      </footer>

      {immersive && (
        <>
          {/* 无框态常显：页码在左下、进度是 2px 细线。都极淡且不接事件，不挡翻页与拖动。
              管理员 2026-11-27：两者都可以在设置 → 阅读 里关掉，带来更彻底的沉浸。 */}
          {showPageHud && (
            <>
              <div className="reader-immersive-page" aria-hidden="true">
                {pageLabel}
              </div>
              <div className="reader-immersive-bar" aria-hidden="true">
                        <span style={{ width: `${progress}%` }} />
        {bookmarkDropKey > 0 && (
          <span key={bookmarkDropKey} className="reader-bookmark-drop" aria-hidden="true" />
        )}
        {progressPeek && (
          <em className="reader-progress-peek" style={{ left: `${progressPeek.left}%` }}>
            第 {progressPeek.page} 页
          </em>
        )}
      </div>
            </>
          )}
          {/* 无边框时的拖动热区：顶部 26px 拿来挪窗口（双击=最大化/还原）。 */}
          <div
            className="reader-drag-strip"
            data-tauri-drag-region
            title="拖动窗口"
          />
        </>
      )}

      {/* 沉浸右下角的还原点按钮已按管理员要求移除（2026-11-27）：
          退出途径还在——F 切工具栏、右键菜单「退出沉浸模式」、鼠标后退侧键、Esc 退出阅读。 */}

      {/* 阅读设置面板（顶栏齿轮 / 右键菜单）：手势六槽 + 常用键速查，
          改完即时生效（saveGestures 会发 GESTURES_CHANGED_EVENT，本组件已在听）。 */}
      {prefsOpen && (
        <div className="reader-prefs" role="dialog" aria-label="阅读设置">
          <div className="reader-prefs-head">
            <strong>阅读设置</strong>
            <button
              type="button"
              className="icon-button"
              onClick={() => setPanel(null)}
              aria-label="关闭阅读设置"
            >
              <CloseIcon width={14} height={14} />
            </button>
          </div>

          <p className="reader-prefs-label">鼠标手势（阅读器内生效）</p>
          <div className="reader-prefs-list">
            {(Object.keys(GESTURE_LABELS) as GestureSlot[]).map((slot) => (
              <label className="reader-prefs-row" key={slot}>
                <span>{GESTURE_LABELS[slot]}</span>
                <select
                  value={gestures[slot]}
                  onChange={(event) => {
                    const next = {
                      ...gestures,
                      [slot]: event.target.value as GestureAction,
                    };
                    setGestures(next);
                    saveGestures(next);
                  }}
                >
                  <option value="none">不做任何事</option>
                  {(Object.keys(SHORTCUT_LABELS) as ShortcutAction[]).map(
                    (action) => (
                      <option key={action} value={action}>
                        {SHORTCUT_LABELS[action]}
                      </option>
                    ),
                  )}
                </select>
              </label>
            ))}
          </div>

          <p className="reader-prefs-label">常用快捷键（设置 → 快捷键 可改键）</p>
          <div className="reader-prefs-keys">
            {READER_KEY_HINTS.map((action) => (
              <div className="reader-prefs-key" key={action}>
                <span>{SHORTCUT_LABELS[action]}</span>
                <kbd>{describeBinding(shortcuts[action])}</kbd>
              </div>
            ))}
          </div>

          <div className="reader-prefs-actions">
            <button
              type="button"
              className="btn btn-quiet btn-compact"
              onClick={() => {
                const next = { ...DEFAULT_GESTURES };
                setGestures(next);
                saveGestures(next);
                onNotify("已恢复默认手势", "success");
              }}
            >
              恢复默认手势
            </button>
            <button
              type="button"
              className="btn btn-compact"
              onClick={() => setPanel(null)}
            >
              完成
            </button>
          </div>
        </div>
      )}

      {pageOpsOpen && (
        <div className="reader-pageops">
          <div className="reader-pageops-head">
            <span>图片管理</span>
            <button
              type="button"
              className="icon-button"
              onClick={() => setPanel(null)}
              aria-label="关闭图片管理"
            >
              <CloseIcon width={14} height={14} />
            </button>
          </div>
          <PageOpsPanel archiveId={card.id} onNotify={onNotify} />
        </div>
      )}

      {menu && (
        <ReaderMenu
          x={menu.x}
          y={menu.y}
          entries={menuEntries}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
  );
}