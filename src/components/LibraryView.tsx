import { cardWheel } from "./CardWheel";
import { wallpaperCacheFileUrl } from "../api";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open } from "@tauri-apps/plugin-dialog";
import { api, assetUrl } from "../api";
import type { LooseImageCollection } from "../types";
import { LibraryActionsContext } from "../libraryActions";
import { usePersistentFlag, usePersistentSize } from "../layout";
import { formatBytes } from "../format";
import { captureRects, playFlip, sameIdSet, type RectMap } from "../flip";
import { ack, motionIsOff, startViewTransition } from "../motion";
import RollingNumber from "./RollingNumber";
import Hint from "./Hint";
import { rangeSelection } from "../selection";
import { tagMatchesKeyword } from "../tags";
import {
  createCardGhost, showDropHint, hideDropHint,
  findDropHostAt,
  followCardGhost,
  isOutsideWindow,
  resolveDropTarget,
  type DropTarget,
} from "../card-drag";
import { dragRegionProps } from "../window-drag";
import {
  CARD_SIZE_EVENT,
  clampCardWidth,
  gridTemplateFor,
  readCardSize,
  stepFromWheel,
  writeCardSize,
} from "../card-size";
import {
  MARQUEE_MIN_PX,
  cardsInRect,
  mergeSelection,
  rectFromPoints,
} from "../marquee";
import type {
  ArchiveCardData,
  ArchivePage,
  Collection,
  GroupMode,
  ImportProgress,
  ImportReport,
  LibraryState,
  NavIntent,
  Queue,
  ReadStatus,
  SeriesSummary,
  SortDirection,
  SortKey,
  Tag,
  TagFilterMode,
  ViewMode,
} from "../types";
import ArchiveCard from "./ArchiveCard";
import CollectionEditor from "./CollectionEditor";
import CollectionNameDialog from "./CollectionNameDialog";
import DetailDrawer from "./DetailDrawer";
import ImportDialog, {
  type ImportDialogHandle,
  type ImportSubmit,
} from "./ImportDialog";
import ImportResultDialog from "./ImportResultDialog";
import LoosePanel from "./LoosePanel";
import QueuePanel from "./QueuePanel";
import SeriesCard from "./SeriesCard";
import SeriesDrawer from "./SeriesDrawer";
import SettingsDialog from "./SettingsDialog";
import CollectionGlyph, {
  COLLECTION_COLORS,
  COLLECTION_ICON_LABELS,
  COLLECTION_ICONS,
} from "./CollectionGlyph";
import ReaderMenu from "./ReaderMenu";
// 1.6.25：卡片菜单收进统一底座，与书签/标签中心/影匣共用同一套定位与关闭逻辑。
import ContextMenu, { SEP } from "./ContextMenu";
import type { CollectionIcon } from "../types";
import Reader from "./Reader";
import Splitter from "./Splitter";
import ReleasePanel from "./ReleasePanel";
import D2Panel from "./D2Panel";
import NetGalleryDialog from "./NetGalleryDialog";
import TagCenter from "./TagCenter";
import Toast, { type ToastData, type ToastKind } from "./Toast";
import TrashCenter from "./TrashCenter";
import VideoLibraryView from "./VideoLibraryView";
import VideoQueuePanel from "./VideoQueuePanel";
import VideoTrashPanel from "./VideoTrashPanel";
import NavFlyout from "./NavFlyout";
import {AlertIcon,
  BookIcon,
  CheckIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  FolderIcon,
  FilterIcon,
  GridIcon,
  HeartIcon,
  ImportIcon,
  FilmIcon,
  LogoIcon,
  PauseIcon,
  PlayIcon,
  PlusIcon,
  RefreshIcon,
  SearchIcon,
  StarIcon,
  GearIcon,
  SwapIcon,
  TagIcon,
  TrashIcon, DownloadIcon } from "./Icons";

interface NavSnapshot {
  collectionId: number | null;
  /** 压栈时所在的标签 id：后退/前进只在同标签历史里查找。旧条目缺失视为 home。 */
  tabId?: string;
}

/** 旧历史条目没有 tabId，统一视为 home。 */
const snapshotTabId = (snapshot: NavSnapshot): string => snapshot.tabId ?? "home";

/** 从 from 往前找第一条属于 tabId 的快照下标，找不到返回 -1。 */
const findBackIndex = (
  history: NavSnapshot[],
  from: number,
  tabId: string,
): number => {
  for (let i = from - 1; i >= 0; i--) {
    if (snapshotTabId(history[i]) === tabId) return i;
  }
  return -1;
};

/** 从 from 往后找第一条属于 tabId 的快照下标，找不到返回 -1。 */
const findForwardIndex = (
  history: NavSnapshot[],
  from: number,
  tabId: string,
): number => {
  for (let i = from + 1; i < history.length; i++) {
    if (snapshotTabId(history[i]) === tabId) return i;
  }
  return -1;
};

interface LibraryViewProps {
  library: LibraryState;
  onLibraryChanged: () => Promise<LibraryState>;
  /** 开新标签：面板已迁到标签范式，各入口统一走这里。 */
  onOpenTab?: (kind: string, title?: string) => void;
  /** 切到某个已有标签（面板里「跳到标签中心」用）。 */
  onActivateTab?: (kind: string) => void;
  /** 当前激活的标签类型：非 home 时本组件改为渲染对应的嵌入式面板。 */
  activeKind?: string;
  /** 当前激活标签的 id：导航历史按标签隔离（后退/前进不跨标签）。 */
  activeTabId?: string;
  /** 启动页指定的目标（指定收藏 / 标签 / 散图）。 */
  startupTarget?: { kind: "collection" | "tag" | "loose"; id: number | null } | null;
  /** 新页发来的导航意图；带 token，值变了就触发一次。 */
  navRequest?: (NavIntent & { token: number }) | null;
  onNavHandled?: () => void;
  /** 打开画集：有它就走「新开 gallery 标签」，不再用主页的 readerCard。 */
  onOpenGallery?: (card: ArchiveCardData) => void;
  /**
   * 1.4.20：双击合集开独立标签页（封面墙 + 拖拽排序）。
   * 不传就退回原来的浮层抽屉。
   */
  onOpenSeriesTab?: (series: SeriesSummary) => void;
  onSwitchLibrary: () => void;
}

const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: "added_at", label: "最近添加" },
  /*
    1.4.22（管理员点名「新增排序方式：进度排序，看的越少的画廊排越前，
    实时更新排序（启动时），100%以上之后默认按看的越早的越后的顺序」）：
    看得越少越靠前，读完的沉底，同进度按最近阅读时间排。
  */
  { value: "progress", label: "进度（看得少的在前）" },
  { value: "last_read_at", label: "最近阅读" },
  { value: "file_mtime", label: "文件修改时间" },
  { value: "rating", label: "评分" },
  { value: "file_size", label: "文件大小" },
  { value: "title", label: "标题" },
  { value: "page_count", label: "页数" },
];

const PAGE_SIZES = [24, 48, 96];
const AUTO_PAGE_SECONDS = [5, 8, 12];
const COVER_PRELOAD_TIMEOUT_MS = 900;
const PAGE_CACHE_LIMIT = 6;
const WARM_COVER_LIMIT = 128;

/**
 * 1.4.12：拖拽防抖阈值（管理员点名「拖拽动作过于敏感」）。
 *
 * 12px 比系统双击容差（通常 4~8px）大，手抖不会被判成拖拽；
 * 120ms 的按住时长把「快速点击」和「按住拖」分开。
 * 两个都满足才进拖拽态，单击/双击/拖拽三条路互不干扰。
 */
const DRAG_THRESHOLD_PX = 12;
const DRAG_HOLD_MS = 120;

const UI_PREFS_PREFIX = "archive-gallery:ui-prefs:v1:";

interface UiPrefs {
  sort?: SortKey;
  direction?: SortDirection;
  viewMode?: ViewMode;
  pageSize?: number;
  tagMode?: TagFilterMode;
  tagIds?: unknown;
  ratingBuckets?: unknown;
  readStatuses?: unknown;
  missingOnly?: unknown;
  search?: unknown;
  group?: GroupMode;
  autoSeconds?: number;
  detailDock?: "dock" | "float";
}

const RATING_GROUP_LABELS: Record<number, string> = {
  5: "81–100 分",
  4: "61–80 分",
  3: "41–60 分",
  2: "21–40 分",
  1: "1–20 分",
  0: "未评分",
};

const RATING_FILTER_OPTIONS: { bucket: number; label: string }[] = [
  { bucket: 0, label: "未评分" },
  { bucket: 1, label: "1–20" },
  { bucket: 2, label: "21–40" },
  { bucket: 3, label: "41–60" },
  { bucket: 4, label: "61–80" },
  { bucket: 5, label: "81–100" },
];

const READ_STATUS_OPTIONS: { value: ReadStatus; label: string }[] = [
  { value: "unread", label: "未读" },
  { value: "reading", label: "阅读中" },
  { value: "finished", label: "已读完" },
];

function ratingBucket(rating: number): number {
  return rating <= 0 ? 0 : Math.floor((rating + 19) / 20);
}

function uiPrefsKey(libraryPath: string | null): string {
  return `${UI_PREFS_PREFIX}${libraryPath ?? "default"}`;
}

function readUiPrefs(key: string): UiPrefs {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return {};
    const value: unknown = JSON.parse(raw);
    return value && typeof value === "object" ? (value as UiPrefs) : {};
  } catch {
    return {};
  }
}

function isSupportedDropPath(path: string): boolean {
  if (/\.(zip|cbz|7z|cb7|rar|cbr)$/i.test(path)) return true;
  const name = path.split(/[\\/]/).pop() ?? "";
  return !name.includes(".");
}

async function preloadCoverImages(cards: ArchiveCardData[]): Promise<void> {
  const urls = Array.from(
    new Set(
      cards
        .map((card) => (card.coverPath ? assetUrl(card.coverPath) : null))
        .filter((url): url is string => url !== null),
    ),
  );
  if (urls.length === 0) return;

  let timer = 0;
  const timeout = new Promise<void>((resolve) => {
    timer = window.setTimeout(resolve, COVER_PRELOAD_TIMEOUT_MS);
  });
  const loads = urls.map(
    (url) =>
      new Promise<void>((resolve) => {
        const image = new Image();
        image.onload = () => {
          if (typeof image.decode === "function") {
            image.decode().then(
              () => resolve(),
              () => resolve(),
            );
          } else {
            resolve();
          }
        };
        image.onerror = () => resolve();
        image.src = url;
      }),
  );

  await Promise.race([Promise.all(loads).then(() => undefined), timeout]);
  window.clearTimeout(timer);
}

function trimPageCache(cache: Map<number, ArchivePage>, current: number) {
  if (cache.size <= PAGE_CACHE_LIMIT) return;
  for (const key of [...cache.keys()]) {
    if (cache.size <= PAGE_CACHE_LIMIT) return;
    if (Math.abs(key - current) > 1) cache.delete(key);
  }
}

export default function LibraryView({
  library,
  onLibraryChanged,
  onOpenTab,
  onActivateTab,
  activeKind = "home",
  activeTabId,
  startupTarget = null,
  navRequest = null,
  onNavHandled,
  onOpenGallery,
  onOpenSeriesTab,
  onSwitchLibrary,
}: LibraryViewProps) {
  const [items, setItems] = useState<ArchiveCardData[]>([]);
  /** 合集卡：只在纯浏览第 1 页有值，其余情况为空数组。 */
  const [seriesList, setSeriesList] = useState<SeriesSummary[]>([]);
  const [openSeries, setOpenSeries] = useState<SeriesSummary | null>(null);
  /** 本次进阅读器的模式（双击卡片时按设置指定；null = 沿用记忆）。 */
  const [readerEntryMode, setReaderEntryMode] = useState<
    "immersive" | "normal" | null
  >(null);
  const [seriesCreateOpen, setSeriesCreateOpen] = useState(false);
  /**
   * 1.4.11：建合集时要用哪些画集。
   *
   * 拖拽建合集是「拖的那张 + 落点那张」，当场算出来；多选建合集是 selectedIds。
   * 存一份显式列表，避免对话框提交时读到还没渲染的旧 selectedIds
   * （那正是「合集创建按钮无效」的根因）。
   */
  const [seriesCreateIds, setSeriesCreateIds] = useState<number[] | null>(null);
  const [seriesBusy, setSeriesBusy] = useState(false);
  /** 主目录空白处右键菜单。 */
  const [bgMenu, setBgMenu] = useState<{ x: number; y: number } | null>(null);
  /** 收藏夹样式编辑弹窗（图标形状 + 填充色）。 */
  const [styleEditing, setStyleEditing] = useState<{ id: number; x: number; y: number } | null>(
    null,
  );
  const [warmCovers, setWarmCovers] = useState<string[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const prefsKey = uiPrefsKey(library.libraryPath);
  const [savedPrefs] = useState(() => readUiPrefs(prefsKey));
  /**
   * M1.6：库加载完成时网格的一次性「扩散」。
   * 只在冷启动第一次进库时跑一次（sessionStorage 标记），切标签回来不再跑，
   * 否则每次切都像重新加载。跑完 900ms 后把类摘掉，避免影响后续重排动画。
   */
  const [gridIntro, setGridIntro] = useState(false);

  const [pageSize, setPageSize] = useState(
    PAGE_SIZES.includes(savedPrefs.pageSize ?? -1)
      ? (savedPrefs.pageSize as number)
      : 48,
  );
  const [sort, setSort] = useState<SortKey>(
    SORT_OPTIONS.some((option) => option.value === savedPrefs.sort)
      ? (savedPrefs.sort as SortKey)
      : "added_at",
  );
  const [direction, setDirection] = useState<SortDirection>(
    savedPrefs.direction === "asc" ? "asc" : "desc",
  );
  const [viewMode, setViewMode] = useState<ViewMode>(
    savedPrefs.viewMode === "pages" ? "pages" : "scroll",
  );
  const [autoPaging, setAutoPaging] = useState(false);
  const [autoPageSeconds, setAutoPageSeconds] = useState(
    AUTO_PAGE_SECONDS.includes(savedPrefs.autoSeconds ?? -1)
      ? (savedPrefs.autoSeconds as number)
      : 8,
  );
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importProgress, setImportProgress] = useState<ImportProgress | null>(
    null,
  );
  const [importReport, setImportReport] = useState<ImportReport | null>(null);
  /** 导入面板：先暂存、再确认，避免拖错文件就直接写进库里。 */
  const [importOpen, setImportOpen] = useState(false);
  const [importSeedPaths, setImportSeedPaths] = useState<string[]>([]);
  const importDialogRef = useRef<ImportDialogHandle>(null);
  const [selected, setSelected] = useState<ArchiveCardData | null>(null);
  const selectedRef = useRef<ArchiveCardData | null>(null);
  selectedRef.current = selected;

  /**
   * M5.1 / M5.8：卡片 ⇄ 抽屉封面的共享元素转场。
   * 打开时源是网格里的封面，关闭时源是抽屉里的封面，飞回原卡片。
   * 两边都只在转场期间持有 view-transition-name，避免重名导致转场被浏览器放弃。
   */
  const detailTransition = useCallback((next: ArchiveCardData | null) => {
    const clearAll = () => {
      for (const el of Array.from(
        document.querySelectorAll<HTMLElement>(".archive-cover img, .detail-cover img"),
      )) {
        el.style.viewTransitionName = "";
      }
    };
    if (motionIsOff()) {
      setSelected(next);
      return;
    }
    // 打开前先把抽屉里可能残留的名字清掉（连着换详情时）。
    const drawerImg = document.querySelector<HTMLElement>(".detail-cover img");
    if (drawerImg) drawerImg.style.viewTransitionName = "";
    const source = next
      ? document.querySelector<HTMLElement>(`[data-card-id="${next.id}"] .archive-cover img`)
      : drawerImg;
    if (source) source.style.viewTransitionName = "hx-cover";
    const flyBackId = next ? null : selectedRef.current?.id ?? null;
    void startViewTransition(() => {
      if (source) source.style.viewTransitionName = "";
      setSelected(next);
      if (flyBackId !== null) {
        const target = document.querySelector<HTMLElement>(
          `[data-card-id="${flyBackId}"] .archive-cover img`,
        );
        if (target) target.style.viewTransitionName = "hx-cover";
      }
    }).then(clearAll, clearAll);
  }, []);
  const [readerCard, setReaderCard] = useState<ArchiveCardData | null>(null);

  /**
   * 打开画集：优先新开 gallery 标签（主页保持原样）；没有回调时才退回旧的整屏 readerCard。
   * 内部「连读切本」不经过这里，继续用 setReaderCard，互不干扰。
   */
  const openReader = useCallback(
    (card: ArchiveCardData) => {
      // M6.1：封面从卡片位置「撑满」到阅读器舞台（共享元素转场）。
      const source = document.querySelector<HTMLElement>(
        `[data-card-id="${card.id}"] .archive-cover img`,
      );
      const clear = () => {
        if (source) source.style.viewTransitionName = "";
      };
      if (source && !motionIsOff()) source.style.viewTransitionName = "hx-reader-stage";
      const open = () => {
        clear();
        if (onOpenGallery) {
          onOpenGallery(card);
          return;
        }
        setReaderCard(card);
      };
      if (!source) {
        open();
        return;
      }
      void startViewTransition(open).then(clear, clear);
    },
    [onOpenGallery],
  );
  /** 合集连读：正在读的合集成员顺序（archiveId 列表）。从合集面板打开时设置。 */
  const [readerSeriesIds, setReaderSeriesIds] = useState<number[] | null>(
    null,
  );
  /** 详情面板形态：dock = 停靠在画廊旁（外拓），float = 悬浮遮罩。 */
  const [detailDock, setDetailDock] = useState<"dock" | "float">(
    savedPrefs.detailDock === "float" ? "float" : "dock",
  );
  /** 在阅读器里打开的详情浮层。 */
  const [readerDetailOpen, setReaderDetailOpen] = useState(false);
  const [toast, setToast] = useState<ToastData | null>(null);
  /** 应用版本号（来自安装包），显示在侧栏底部，一眼确认有没有更新。 */
  const [appVersion, setAppVersion] = useState("");
  const [collections, setCollections] = useState<Collection[]>([]);
  const [activeCollectionId, setActiveCollectionId] = useState<number | null>(
    null,
  );
  const [collectionCreateIntent, setCollectionCreateIntent] = useState<
    null | "browse" | "batch"
  >(null);
  const [savingCollection, setSavingCollection] = useState(false);
  const [tags, setTags] = useState<Tag[]>([]);
  const [activeTagIds, setActiveTagIds] = useState<number[]>(
    Array.isArray(savedPrefs.tagIds)
      ? savedPrefs.tagIds.filter(
          (id): id is number => Number.isInteger(id) && (id as number) > 0,
        )
      : [],
  );
  const [tagMode, setTagMode] = useState<TagFilterMode>(
    savedPrefs.tagMode === "or" || savedPrefs.tagMode === "exclude"
      ? savedPrefs.tagMode
      : "and",
  );
  const [ratingBuckets, setRatingBuckets] = useState<number[]>(
    Array.isArray(savedPrefs.ratingBuckets)
      ? Array.from(
          new Set(
            savedPrefs.ratingBuckets.filter(
              (bucket): bucket is number =>
                Number.isInteger(bucket) &&
                (bucket as number) >= 0 &&
                (bucket as number) <= 5,
            ),
          ),
        )
      : [],
  );
  const [readStatuses, setReadStatuses] = useState<ReadStatus[]>(
    Array.isArray(savedPrefs.readStatuses)
      ? Array.from(
          new Set(
            savedPrefs.readStatuses.filter(
              (status): status is ReadStatus =>
                status === "unread" ||
                status === "reading" ||
                status === "finished",
            ),
          ),
        )
      : [],
  );
  const [missingOnly, setMissingOnly] = useState(
    savedPrefs.missingOnly === true,
  );
  const [tagFilterOpen, setTagFilterOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [tagQuery, setTagQuery] = useState("");

  // 每次进主页自动刷一次库：网页端织机下完包、链接下载入库后，
  // 回到主页就能立刻看到新内容，不用手动刷新（管理员 2026-11-25 要求）。
  useEffect(() => {
    void onLibraryChanged?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [queuePanelOpen, setQueuePanelOpen] = useState(false);
  const [looseView, setLooseView] = useState(false);
  /** 布局尺寸：侧栏宽度与停靠详情宽度，拖动分界线改、存在本机。 */
  // min 必须跟 Splitter 的 min 一致（62 = 纯图标条宽度）。之前的 190 会把
  // 拖动结果夹回去，导致 is-tight/is-compact 永远不触发（22:11 反馈的真凶）。
  const [sidebarWidth, setSidebarWidth, resetSidebarWidth] = usePersistentSize(
    "huaxia.layout.sidebar",
    262,
    62,
    420,
  );
  /* 1.5.26：侧栏宽度以 CSS 变量为准（拖动时由 onPreview 直接写，不重渲染）。 */
  useEffect(() => {
    document.documentElement.style.setProperty("--hx-sidebar-w", `${sidebarWidth}px`);
  }, [sidebarWidth]);


  const [drawerWidth, setDrawerWidth, resetDrawerWidth] = usePersistentSize(
    "huaxia.layout.drawer",
    430,
    320,
    760,
  );

  /**
   * 1.4.14：一行几个卡片（Ctrl+滚轮调，2~18，记忆布局）。
   *
   * 管理员点名「给 ctrl+滚轮调整卡片大小动作，最多一行 18 个画廊，
   * 最少一行 2 个，并记忆布局」。默认 6 个 = 保持 1.4.13 的观感。
   */
  const [cardsPerRow, setCardsPerRow] = useState(() => readCardSize("gallery"));
  /** 1.6.21（主人：散集/图集/合集用同一大小区间）：合集不再是独立作用域，直接用画匣卡宽 */
  const seriesCardWidth = cardsPerRow;
  /** 1.4.14：框选用的两个 ref（框本身 + 卡片网格容器）。 */
  const marqueeRef = useRef<HTMLDivElement | null>(null);
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [marqueeActive, setMarqueeActive] = useState(false);

  /**
   * 1.4.21（管理员点名「拖了，框住了，没选中，多选状态之间没了，
   * 和拖画集未成功应用状态一样，这样的框选根本没起作用」）：
   *
   * 根因：框选/拖拽松手后，浏览器会**补一个 click 事件**，落在 .main-panel 上，
   * 触发「点空白区清空选区」→ 刚框好的选区当场被清掉。
   * 拖拽同理：拖完松手，click 把选区清了，看起来像「拖拽没生效」。
   *
   * 修法：框选/拖拽结束时记一个时间戳，main-panel 的 click 在 300ms 内忽略。
   */
  const suppressBlankClickRef = useRef(0);

  /**
   * 1.4.14：Ctrl+滚轮调卡片大小。
   *
   * 挂在 window 上（捕获阶段），但只在主界面可见时生效——
   * 否则在阅读器里 Ctrl+滚轮缩放图片会连带把卡片大小也改了。
   * 用累计 delta 而不是每次 ±1：触控板一次滑动会发几十个 wheel 事件。
   */
  useEffect(() => {
    let accumulated = 0;
    let resetTimer = 0;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      if (activeKind !== "home") return;
      if (
        (event.target as HTMLElement | null)?.closest(
          ".reader, .detail-drawer, [role='dialog'], .modal-backdrop",
        )
      ) {
        return;
      }
      event.preventDefault();
      accumulated += event.deltaY;
      window.clearTimeout(resetTimer);
      resetTimer = window.setTimeout(() => {
        accumulated = 0;
      }, 220);
      if (Math.abs(accumulated) < 80) return;
      const delta = accumulated;
      accumulated = 0;
      // 1.6.13：按鼠标落在哪个区域决定改谁的宽度（以前一律改画匣，合集缩放不独立）。
      const zone = (event.target as HTMLElement | null)?.closest(
        ".series-strip-grid, .series-tab-grid, .series-grid, .video-grid, .video-strip-grid",
      );
      if (zone) {
        if (zone.classList.contains("video-grid") || zone.classList.contains("video-strip-grid")) return;
        // 1.6.21：合集/散集/图集共用一个宽度，不再单独调。
        setCardsPerRow((current) =>
          writeCardSize(stepFromWheel(current, delta, "gallery"), "gallery"),
        );
        return;
      }
      setCardsPerRow((current) =>
        writeCardSize(stepFromWheel(current, delta, "gallery"), "gallery"),
      );
    };
    window.addEventListener("wheel", onWheel, { passive: false, capture: true });
    return () => {
      window.removeEventListener("wheel", onWheel, true);
      window.clearTimeout(resetTimer);
    };
  }, [activeKind]);

  // 别处（设置页）改了画匣卡片大小，这里跟着同步；影匣那份不关我事。
  useEffect(() => {
    const sync = (event: Event) => {
      const detail = (event as CustomEvent<{ scope: string; value: number }>)
        .detail;
      if (!detail) return;
      if (detail.scope !== "gallery") return;
      if (typeof detail.value === "number") {
        setCardsPerRow(clampCardWidth(detail.value, "gallery"));
      }
    };
    window.addEventListener(CARD_SIZE_EVENT, sync);
    return () => window.removeEventListener(CARD_SIZE_EVENT, sync);
  }, []);

  /**
   * 1.4.0：双形态（画匣 / 影匣）。
   *
   * 左上角主按钮点一下切换，再点循环回来。形态存在本机，重启保持。
   * 画匣形态 = 原来的画廊与传统数据；影匣形态 = 视频预览窗口。
   * 两种形态共用同一个侧栏骨架，只有导航项名字和主内容区不同——
   * 管理员要求「视觉元素的位置要一致」。
   */
  const [videoMode, setVideoMode] = usePersistentFlag("huaxia.layout.videoMode", false);
  /**
   * 1.4.1：切换形态时整块翻转，每次随机翻 1/3/5/7/9 次。
   *
   * 为什么是奇数：360° 的奇数倍才回到正面，偶数倍会停在背面（镜像）。
   * 次数写进 CSS 变量 --flip-turns，动画只负责转，JS 只管次数。
   * 动画期间加 is-flipping，结束（animationend）摘掉，避免下次不重播。
   */
  const [flipping, setFlipping] = useState(false);
  const [flipTurns, setFlipTurns] = useState(1);
  /**
   * 1.4.21（管理员点名「继续强化各画面切换时的连贯性，适当设计连贯动画，
   * 缩放，等动画效果和加载界面减少卡顿感」）：
   *
   * 以前切形态是 display:none/block 硬切，画面「啪」地换掉，没有过渡。
   * 现在切的时候给主面板加一个 is-mode-switching 类，让旧画面淡出缩一下、
   * 新画面淡入放大回来（CSS 里做），动画结束自动摘掉。
   */
  const [modeSwitching, setModeSwitching] = useState(false);
  const modeSwitchTimerRef = useRef(0);
  const toggleMode = useCallback(() => {
    const turns = [1, 3, 5, 7, 9][Math.floor(Math.random() * 5)];
    setFlipTurns(turns);
    setFlipping(true);
    setModeSwitching(true);
    if (modeSwitchTimerRef.current) {
      window.clearTimeout(modeSwitchTimerRef.current);
    }
    modeSwitchTimerRef.current = window.setTimeout(() => {
      setModeSwitching(false);
    }, 320);
    setVideoMode(!videoMode);
  }, [setVideoMode, videoMode]);

  useEffect(
    () => () => {
      if (modeSwitchTimerRef.current) {
        window.clearTimeout(modeSwitchTimerRef.current);
      }
    },
    [],
  );

  /**
   * 1.4.1：影匣形态的独立导航状态。
   *
   * 管理员点名「影匣界面没有对应的导航条」——以前切到影匣形态，侧栏还是画匣的
   * 全部画集/收藏夹/待看目录，点了没反应。现在影匣有自己的：
   * - 影匣收藏夹（从 vault.db 只读拉，可点筛选）
   * - 影匣待看目录（独立，不跟画匣的混）
   * - 刷新（只刷影匣，不动画匣库）
   */
  const [videoCollection, setVideoCollection] = useState(0);
  const [videoCollections, setVideoCollections] = useState<
    {
      id: number;
      name: string;
      group: string;
      count: number;
      /** 1.4.16：system / custom / auto（auto = 物理目录）。 */
      kind: string;
      /** 1.4.16：auto 时的真实物理路径。 */
      path: string;
    }[]
  >([]);
  /**
   * 1.4.11（管理员点名「影匣展现的库资源还是 F:\BENZI，而非 supervideo
   * 视频数据库，对应关系没做好」）：
   *
   * 侧栏那张库卡片一直读的是**画匣**的 library（F:\Hthings\BENZI），
   * 切到影匣形态也不换——于是影匣界面顶上写着 BENZI 的库名和画集数量，
   * 跟下面列的视频完全对不上。
   *
   * 现在影匣形态下这张卡片改读影匣库自己的根目录与视频总数。
   */
  const [videoRoot, setVideoRoot] = useState("");
  const [videoTotal, setVideoTotal] = useState(0);
  const [videoError, setVideoError] = useState("");
  const [videoRefreshToken, setVideoRefreshToken] = useState(0);
  const [videoCollectionsCollapsed, setVideoCollectionsCollapsed] = useState(false);
  /** 1.4.16：影匣「文件管理」组（物理目录）的折叠状态。 */
  const [videoFoldersCollapsed, setVideoFoldersCollapsed] = useState(false);
  /**
   * 1.4.16：把影匣集合分成两组。
   *
   * - 收藏夹（system/custom）：用户自己建的，是「收藏」语义；
   * - 文件管理（auto）：影匣按磁盘目录自动生成的，name 就是目录名，
   *   对应真实路径「库根/目录名」，是「文件管理」语义。
   *
   * 以前两组混在一个「影匣收藏夹」里，于是 1/2/…/10/1400-1599 这些
   * 物理目录看起来像收藏夹，跟真正的收藏夹（我的收藏、默认收藏）混在一起。
   */
  const videoFavorites = useMemo(
    () => videoCollections.filter((entry) => entry.kind !== "auto"),
    [videoCollections],
  );
  const videoFolders = useMemo(
    () =>
      videoCollections
        .filter((entry) => entry.kind === "auto")
        // 目录名按自然顺序排（1,2,…,10 而不是 1,10,2）。
        .sort((left, right) =>
          left.name.localeCompare(right.name, undefined, { numeric: true }),
        ),
    [videoCollections],
  );

  /** 1.4.3：影匣独立的待看目录（不跟画匣的混）。 */
  const [videoQueueOpen, setVideoQueueOpen] = useState(false);
  /** 1.4.17：影匣回收站面板。 */
  const [videoTrashOpen, setVideoTrashOpen] = useState(false);
  /**
   * 1.4.11：侧栏收窄时的收藏夹浮层（画匣 / 影匣各一个）。
   *
   * 收窄后侧栏只剩图标，收藏夹列表也只剩一排分不清的图标，点「收藏夹」
   * 要么去撑宽侧栏（用户看到的是「导航条变宽了」），要么因为折叠条件
   * 恒不生效而毫无反应。现在收窄时点它弹浮层，直接列名字。
   */
  const [collectionsFlyout, setCollectionsFlyout] = useState(false);
  const [videoCollectionsFlyout, setVideoCollectionsFlyout] = useState(false);
  /** 浮层锚点：按钮的屏幕矩形（点的时候量一次）。 */
  const [flyoutAnchor, setFlyoutAnchor] = useState<{
    left: number;
    top: number;
    right: number;
    bottom: number;
  } | null>(null);
  const measureAnchor = (element: HTMLElement) => {
    const rect = element.getBoundingClientRect();
    setFlyoutAnchor({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
  };

  // 切到影匣形态时拉一次收藏夹列表（掉盘就空着，不报错）。
  useEffect(() => {
    if (!videoMode) return;
    void api
      .videoCollections()
      .then((data) => {
        setVideoCollections(data.items);
        setVideoRoot(data.root);
        setVideoError(data.error);
      })
      .catch((error) => {
        setVideoCollections([]);
        setVideoError(String(error));
      });
    // 1.4.11：顺手拿一次视频总数，侧栏库卡片要显示「影匣库 · N 个视频」。
    void api
      .videoLibraryPage({ page: 1, pageSize: 12 })
      .then((data) => {
        setVideoTotal(data.total);
        if (data.root) setVideoRoot(data.root);
      })
      .catch(() => {
        // 掉盘时保持上一次的数字，不把界面清成 0
      });
  }, [videoMode, videoRefreshToken]);

  /** 主界面 SERIES 合集区折叠记忆（管理员：折叠后就不展示合集，反之常显）。 */
  const [seriesCollapsed, setSeriesCollapsed] = usePersistentFlag(
    "huaxia.layout.seriesCollapsed",
    false,
  );

  /** 1.6.15：「散集」= 合集之外的零散画集，同样给标题、可折叠。 */
  const [looseCollapsed, setLooseCollapsed] = usePersistentFlag(
    "huaxia.layout.looseCollapsed",
    false,
  );

  /** 1.6.18：散集只放「不在任何合集里」的画集，合集成员不再重复出现。 */
  const seriesArchiveIds = useMemo(
    () => new Set(seriesList.flatMap((entry) => entry.items.map((item) => item.archiveId))),
    [seriesList],
  );

  /** 1.6.16：「图集」= 散图文件夹，主页单独成区，封面取文件夹里第一张图。 */
  const notify = useCallback((message: string, kind: ToastKind = "info") => {
    setToast({ id: Date.now(), message, kind });
  }, []);

  const [looseCollections, setLooseCollections] = useState<LooseImageCollection[]>([]);
  /** 1.6.24：每个图集存一组候选封面，悬停时轮播（主人：封面未定义时轮播） */
  const [looseCovers, setLooseCovers] = useState<Record<number, string[]>>({});
  const [looseSetCollapsed, setLooseSetCollapsed] = usePersistentFlag(
    "huaxia.layout.looseSetCollapsed",
    false,
  );
  const [looseEntryId, setLooseEntryId] = useState<number | null>(null);

  const coverKey = useCallback((c: LooseImageCollection) =>
    `huaxia.loose.cover.v2.${JSON.stringify([library.libraryPath, c.folder, c.id])}`, [library.libraryPath]);
  const coverEpoch = useRef(0);
  const loadPinned = useCallback(async (c: LooseImageCollection, path: string, refresh = false) => {
    const epoch = coverEpoch.current;
    const key = coverKey(c);
    const valid = () => epoch === coverEpoch.current && localStorage.getItem(key) === path;
    if (refresh) setLooseCovers(prev => ({ ...prev, [c.id]: [path] }));
    try {
      const name = await api.cacheLooseCover(path, refresh);
      if (!valid()) return;
      const cached = typeof name === "string" && name ? wallpaperCacheFileUrl(name) : "";
      setLooseCovers(prev => ({ ...prev, [c.id]: [cached ? `cache:${cached}${refresh ? `?v=${Date.now()}` : ""}` : path] }));
    } catch {
      if (valid()) setLooseCovers(prev => ({ ...prev, [c.id]: [path] }));
      if (refresh && valid()) notify("封面暂未缓存，磁盘就绪后会重试", "info");
    }
  }, [coverKey, notify]);
  const pickLooseCover = useCallback(async (collectionId: number) => {
    const c = looseCollections.find(entry => entry.id === collectionId);
    if (!c) return;
    const picked = await open({ multiple: false, filters: [{ name: "图片", extensions: ["jpg", "jpeg", "png", "webp", "gif", "bmp"] }] });
    const path = Array.isArray(picked) ? picked[0] : picked;
    if (typeof path !== "string") return;
    localStorage.setItem(coverKey(c), path);
    await loadPinned(c, path, true);
  }, [looseCollections, coverKey, loadPinned]);

  useEffect(() => {
    if (looseView) return;
    const epoch = ++coverEpoch.current;
    void api.looseListCollections().then(async list => {
      if (epoch !== coverEpoch.current || !Array.isArray(list)) return;
      setLooseCollections(list);
      setLooseCovers({});
      const queue = list.slice();
      async function worker() {
        while (queue.length && epoch === coverEpoch.current) {
          const c = queue.shift()!;
          const key = coverKey(c);
          const legacy = `huaxia.loose.cover.${c.id}`;
          const path = localStorage.getItem(key) || localStorage.getItem(legacy);
          if (path) {
            localStorage.setItem(key, path);
            localStorage.removeItem(legacy);
            await loadPinned(c, path);
          } else if (c.count) {
            try {
              const files = (await api.looseListImages(c.id)).filter(i => i.kind === "file" && i.path && !i.missing).slice(0, 6).map(i => i.path!);
              if (epoch === coverEpoch.current && !localStorage.getItem(key)) setLooseCovers(prev => ({ ...prev, [c.id]: files }));
            } catch { /* 外接盘就绪后重新进入主页即可重试 */ }
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, list.length) }, worker));
    }).catch(() => {});
    return () => { ++coverEpoch.current; };
  }, [looseView, coverKey, loadPinned]);

  /** 侧栏「收藏夹」大类是否折叠（记在本机，重开也保持）。 */
  const [collectionsCollapsed, setCollectionsCollapsed] = useState(() => {
    try {
      return localStorage.getItem("huaxia.collectionsCollapsed") === "1";
    } catch {
      return false;
    }
  });
  const toggleCollectionsCollapsed = useCallback(() => {
    /*
      1.4.16（管理员澄清「导航条收藏展开你误解了我的意思」）：

      原话：「现在这种展开是看右键菜单展开的形式，可以导入到右键收藏时的
      菜单，左键是应正常收或展开导航条内图标，无论宽窄。之前说的交互无用
      说的是收藏按钮无法在导航条收窄时自由展开折叠子类收藏图标。」

      所以左键的语义只有一件事：**折叠/展开导航条里的收藏夹子项**，
      宽窄都一样。以前收窄时左键去弹浮层（那是右键菜单的形态），
      等于把「折叠子项」这个动作弄丢了——收窄后点它只是弹个菜单，
      子项本身还是原样。

      现在：左键 = 纯折叠开关（收窄时子项只剩图标，折叠就是把这排图标收起来）；
      浮层挪到右键菜单（见下面的 onContextMenu）。
    */
    setCollectionsCollapsed((previous) => {
      const next = !previous;
      try {
        localStorage.setItem("huaxia.collectionsCollapsed", next ? "1" : "0");
      } catch {
        // 存不了就只在本次生效
      }
      return next;
    });
  }, []);

  // A9 分区指示条：测量当前 is-active 项在侧栏里的位置，切换时用 CSS transition 滑过去。
  const sidebarNavRef = useRef<HTMLElement | null>(null);
  const [navIndicator, setNavIndicator] = useState({
    top: 0,
    height: 0,
    visible: false,
  });

  // A11 列表项收缩消失：删除收藏夹先播收缩动画，再真正落地。
  const [removingCollectionId, setRemovingCollectionId] = useState<
    number | null
  >(null);
  const [d2PanelOpen, setD2PanelOpen] = useState(false);
  /**
   * 正在浏览的待看目录。非空时列表只显示这个目录的成员；
   * 它和收藏夹是两套筛选，进待看目录时把收藏夹选择清掉。
   */
  const [activeQueue, setActiveQueue] = useState<Queue | null>(null);

  // A9：active 项变化后量一次位置，指示条靠 CSS transition 滑过去。
  useLayoutEffect(() => {
    const nav = sidebarNavRef.current;
    if (!nav) return;
    const measure = () => {
      const active =
        nav.querySelector<HTMLElement>(
          ".nav-row.is-active .nav-item.is-active",
        ) ?? nav.querySelector<HTMLElement>(".nav-item.is-active");
      const navRect = nav.getBoundingClientRect();
      if (!active || activeKind !== "home" || navRect.height === 0) {
        setNavIndicator((prev) =>
          prev.visible ? { ...prev, visible: false } : prev,
        );
        return;
      }
      const rect = active.getBoundingClientRect();
      const top = rect.top - navRect.top + nav.scrollTop;
      const height = rect.height;
      setNavIndicator((prev) =>
        prev.visible &&
        Math.abs(prev.top - top) < 1 &&
        Math.abs(prev.height - height) < 1
          ? prev
          : { top, height, visible: true },
      );
    };
    measure();
    const observer = new ResizeObserver(() => measure());
    observer.observe(nav);
    window.addEventListener("resize", measure);
    nav.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", measure);
      nav.removeEventListener("scroll", measure);
    };
  }, [
    activeKind,
    activeCollectionId,
    activeQueue,
    looseView,
    collections,
    collectionsCollapsed,
    sidebarWidth,
  ]);

  // 画廊里按 I：给鼠标悬停的那张卡片呼出详情浮层（管理员 11-23）。
  // 用 elementFromPoint 命中，省得给上千张卡片逐个挂焦点逻辑。
  const pointerPosRef = useRef({ x: 0, y: 0 });
  useEffect(() => {
    const onMove = (event: MouseEvent) => {
      pointerPosRef.current = { x: event.clientX, y: event.clientY };
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.key.toLowerCase() !== "i") return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      const hovered = document
        .elementFromPoint(pointerPosRef.current.x, pointerPosRef.current.y)
        ?.closest("[data-card-id]") as HTMLElement | null;
      const id = Number(hovered?.dataset.cardId ?? "");
      if (!Number.isFinite(id) || id <= 0) return;
      const found = items.find((entry) => entry.id === id);
      if (!found) return;
      event.preventDefault();
      setOpenSeries(null);
      setSelected(found);
    };
    window.addEventListener("mousemove", onMove, { passive: true });
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("keydown", onKey);
    };
  }, [items]);

  // 换了收藏夹、切了视图、或打开了别的面板：合集详情自动收起（管理员 11-22：
  // 「点了合集再点画廊不会关」）。
  useEffect(() => {
    setOpenSeries(null);
  }, [
    activeCollectionId,
    activeQueue?.id,
    looseView,
    queuePanelOpen,
    viewMode,
  ]);

  /** 打开待看目录：切到它的成员列表，并退出收藏夹视图。 */
  const openQueue = useCallback((queue: Queue) => {
    setActiveCollectionId(null);
    setActiveQueue(queue);
    setQueuePanelOpen(false);
  }, []);

  /** 回到全部画集。 */
  const clearActiveQueue = useCallback(() => {
    setActiveQueue(null);
  }, []);
  const [search, setSearch] = useState(
    typeof savedPrefs.search === "string" ? savedPrefs.search : "",
  );
  const [searchTerm, setSearchTerm] = useState(
    typeof savedPrefs.search === "string" ? savedPrefs.search : "",
  );
  const [groupBy, setGroupBy] = useState<GroupMode>(
    savedPrefs.group === "rating" ||
      savedPrefs.group === "tag" ||
      savedPrefs.group === "collection"
      ? savedPrefs.group
      : "none",
  );
  const [groupCounts, setGroupCounts] = useState<Record<
    number,
    number
  > | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [quickEditCard, setQuickEditCard] = useState<ArchiveCardData | null>(
    null,
  );
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);

  /**
   * 1.4.14：空白区拖拽框选（管理员点名「框选动作补全，本质多选」）。
   *
   * 在网格容器空白处按下拖动 → 画一个半透明框，框到的卡片实时选中；
   * 按住 Ctrl 拖 = 追加到原选区（对齐资源管理器）。
   *
   * 性能：拖动中只改那个 div 的 style，不 setState 每帧；
   * 命中判定每帧做一次（卡片数一般几十到几百，getBoundingClientRect 够快）。
   */
  const startMarquee = useCallback(
    (event: React.PointerEvent) => {
      if (event.button !== 0) return;
      const target = event.target as HTMLElement;
      // 卡片、按钮、输入框、浮层：都不是框选起点。
      if (
        target.closest(
          "[data-card-id], button, input, select, textarea, a, [role='dialog'], .modal-backdrop",
        )
      ) {
        return;
      }
      const startX = event.clientX;
      const startY = event.clientY;
      const additive = event.ctrlKey || event.metaKey || event.shiftKey;
      const baseSelection = additive ? [...selectedIds] : [];
      let started = false;

      const box = marqueeRef.current;
      const grid = gridRef.current;

      // 1.4.20：同影匣——阻止默认文本选择 + 拖框期间禁选。
      event.preventDefault();
      document.body.classList.add("is-marquee-dragging");
      window.getSelection()?.removeAllRanges();

      const onMove = (moveEvent: PointerEvent) => {
        const rect = rectFromPoints(startX, startY, moveEvent.clientX, moveEvent.clientY);
        if (!started) {
          if (rect.width < MARQUEE_MIN_PX && rect.height < MARQUEE_MIN_PX) return;
          started = true;
          setMarqueeActive(true);
          // 框选期间进多选模式，否则卡片上不显示勾选标记。
          setSelectionMode(true);
        }
        if (box) {
          box.style.display = "block";
          box.style.left = `${rect.left}px`;
          box.style.top = `${rect.top}px`;
          box.style.width = `${rect.width}px`;
          box.style.height = `${rect.height}px`;
        }
        // 实时更新选区（框到就选上，框出去就取消）。
        const hits = cardsInRect(grid, rect);
        setSelectedIds(mergeSelection(baseSelection, hits, additive));
      };

      const finish = () => {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", finish, true);
        if (box) box.style.display = "none";
        setMarqueeActive(false);
        document.body.classList.remove("is-marquee-dragging");
        // 1.4.21：屏蔽松手后浏览器补发的 click，否则选区当场被清空。
        if (started) suppressBlankClickRef.current = performance.now();
        // 框了个寂寞（没框到任何卡片）：退出多选模式，别留个空选区。
        if (started) {
          setSelectedIds((current) => {
            if (current.length === 0) setSelectionMode(false);
            return current;
          });
        }
      };

      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", finish, true);
    },
    [selectedIds],
  );

  /** M4：Shift 范围选的锚点（最近一次点中的卡片 id）。用 ref 存，不触发重渲染。 */
  const selectionAnchorRef = useRef<number | null>(null);
  /* ---------- M3：网格层的动效状态 ---------- */
  /** 3.1：新一批卡片到达时给网格挂 .stagger（400ms 后摘掉，避免筛选/排序时重播）。 */
  const [gridStagger, setGridStagger] = useState(false);
  const prevItemCountRef = useRef(0);
  useEffect(() => {
    const grew = items.length > prevItemCountRef.current;
    prevItemCountRef.current = items.length;
    if (!grew || items.length === 0 || motionIsOff()) return;
    setGridStagger(true);
    const timer = window.setTimeout(() => setGridStagger(false), 420);
    return () => window.clearTimeout(timer);
  }, [items]);

  /** 3.2 / 3.4：FLIP —— 每次 commit 后存 rect，下一次 commit 后把差值补回去。 */
  const flipPrevRef = useRef<RectMap>(new Map());
  useLayoutEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const prev = flipPrevRef.current;
    // 同一批卡片换位置（排序）用 160ms，换一批（筛选/翻页）用 200ms。
    const now = captureRects(grid);
    const duration = sameIdSet(prev, now) ? 160 : 200;
    playFlip(grid, prev, { durationMs: duration });
    flipPrevRef.current = now;
  }, [items]);

  /** 3.5 / 3.13：视图模式与每页数量切换时的「换镜头」交叉淡化。 */
  const [viewSwitching, setViewSwitching] = useState(false);
  useEffect(() => {
    if (motionIsOff()) return;
    setViewSwitching(true);
    const timer = window.setTimeout(() => setViewSwitching(false), 260);
    return () => window.clearTimeout(timer);
  }, [viewMode, pageSize]);

  /** M9.4：空闲 45 秒后网格做极弱的整体呼吸；任意输入立即停。 */
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    if (motionIsOff()) return;
    let timer = window.setTimeout(() => setIdle(true), 45000);
    const wake = () => {
      setIdle(false);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setIdle(true), 45000);
    };
    const events = ["pointermove", "pointerdown", "keydown", "wheel", "scroll"] as const;
    for (const name of events) window.addEventListener(name, wake, { passive: true });
    return () => {
      window.clearTimeout(timer);
      for (const name of events) window.removeEventListener(name, wake);
    };
  }, []);

  /** M3.18：总数变化时整行做一次「潮汐」（数字滚动 + 行 opacity 0.6 → 1）。 */
  const [statsTide, setStatsTide] = useState(false);
  const totalRef = useRef(-1);
  useEffect(() => {
    if (totalRef.current === total) return;
    const first = totalRef.current < 0;
    totalRef.current = total;
    if (first || motionIsOff()) return;
    setStatsTide(true);
    const timer = window.setTimeout(() => setStatsTide(false), 360);
    return () => window.clearTimeout(timer);
  }, [total]);
  /** M2.13：窗口尺寸变化时先记旧位置，停手 200ms 后做一次 FLIP（重排缓冲）。 */
  const resizeRectsRef = useRef<RectMap | null>(null);
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    let timer = 0;
    const onResize = () => {
      if (motionIsOff()) return;
      if (!resizeRectsRef.current) resizeRectsRef.current = captureRects(grid);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const prev = resizeRectsRef.current;
        resizeRectsRef.current = null;
        if (prev) playFlip(grid, prev, { durationMs: 200 });
      }, 200);
    };
    window.addEventListener("resize", onResize);
    return () => {
      window.removeEventListener("resize", onResize);
      window.clearTimeout(timer);
    };
  }, []);
  /** M2.8：工具条放不下时，低优先级的「排序簇」淡出并收成 0 宽（点「更多」再展开）。 */
  const toolsRef = useRef<HTMLDivElement | null>(null);
  const [toolsCompact, setToolsCompact] = useState(false);
  const [toolsExpanded, setToolsExpanded] = useState(false);
  useEffect(() => {
    const el = toolsRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = () => setToolsCompact(el.scrollWidth > el.clientWidth + 4);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  /** M9.6：版本号连点 5 次弹出「幕后统计」。 */
  const [hiddenStats, setHiddenStats] = useState<Record<string, unknown> | null>(null);
  const versionClicksRef = useRef(0);
  const versionTimerRef = useRef(0);
  const onVersionClick = useCallback(() => {
    versionClicksRef.current += 1;
    window.clearTimeout(versionTimerRef.current);
    versionTimerRef.current = window.setTimeout(() => {
      versionClicksRef.current = 0;
    }, 1500);
    if (versionClicksRef.current < 5) return;
    versionClicksRef.current = 0;
    void api
      .libraryHiddenStats()
      .then((stats) => setHiddenStats(stats))
      .catch(() => setHiddenStats({ error: "读取统计失败" }));
  }, []);
  const [refreshing, setRefreshing] = useState(false);
  useEffect(() => {
    if (!searchTerm || motionIsOff()) return;
    setRefreshing(true);
    const timer = window.setTimeout(() => setRefreshing(false), 160);
    return () => window.clearTimeout(timer);
  }, [items, searchTerm]);

  /** 3.3：分组头吸附时加 .is-stuck（IntersectionObserver，不用 scroll 事件）。 */
  useEffect(() => {
    const grid = gridRef.current;
    if (!grid) return;
    const scroller = grid.closest<HTMLElement>(".content-scroll, .library-scroll") ?? grid.parentElement;
    if (!scroller || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const rootTop = scroller.getBoundingClientRect().top;
        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          const stuck = !entry.isIntersecting && entry.boundingClientRect.top <= rootTop + 2;
          el.classList.toggle("is-stuck", stuck);
        }
      },
      { root: scroller, threshold: [0, 1] },
    );
    const headers = Array.from(grid.querySelectorAll<HTMLElement>(".archive-group-header"));
    for (const header of headers) observer.observe(header);
    return () => observer.disconnect();
  }, [items, groupBy]);
  useEffect(() => {
    try {
      if (window.sessionStorage.getItem("huaxia.motion.gridIntro")) return;
      window.sessionStorage.setItem("huaxia.motion.gridIntro", "1");
    } catch {
      /* 读写不了就不做这次性入场 */
      return;
    }
    setGridIntro(true);
    const timer = window.setTimeout(() => setGridIntro(false), 900);
    return () => window.clearTimeout(timer);
  }, []);
  const [batchCollectionId, setBatchCollectionId] = useState<number | "">("");
  const [batchQueueId, setBatchQueueId] = useState<number | "">("");
  const [queues, setQueues] = useState<Queue[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchDeleteConfirm, setBatchDeleteConfirm] = useState(false);
  /** 卡片右键菜单：定位 + 目标卡（null = 关闭）。 */
  const [cardMenu, setCardMenu] = useState<{
    card: ArchiveCardData;
    x: number;
    y: number;
  } | null>(null);
  /** 1.6.25：合集卡右键菜单（主页合集卡以前没有右键）。 */
  const [seriesMenu, setSeriesMenu] = useState<{
    series: SeriesSummary;
    x: number;
    y: number;
  } | null>(null);
  /** 1.6.25：侧栏收藏夹行右键（重命名 / 换图标 / 删除）。 */
  const [collectionMenu, setCollectionMenu] = useState<{
    collection: Collection;
    x: number;
    y: number;
  } | null>(null);

  const navHistoryRef = useRef<NavSnapshot[]>([]);
  const navIndexRef = useRef(0);
  const lastSideNavAtRef = useRef(0);
  /** 最新 activeTabId：用 ref 存，避免 tab 切换瞬间闭包里还是旧 id。 */
  const activeTabIdRef = useRef(activeTabId ?? "home");
  activeTabIdRef.current = activeTabId ?? "home";
  const [, refreshNav] = useReducer((value: number) => value + 1, 0);

  const navSnapshot = useMemo<NavSnapshot>(
    () => ({ collectionId: activeCollectionId, tabId: activeTabIdRef.current }),
    [activeCollectionId],
  );

  useEffect(() => {
    const history = navHistoryRef.current;
    const current = history[navIndexRef.current];
    if (current && current.collectionId === navSnapshot.collectionId) {
      return;
    }

    history.splice(navIndexRef.current + 1);
    history.push(navSnapshot);
    if (history.length > 60) history.shift();
    navIndexRef.current = history.length - 1;
    refreshNav();
  }, [navSnapshot]);

  const applyNavSnapshot = useCallback((snapshot: NavSnapshot) => {
    setActiveCollectionId(snapshot.collectionId);
  }, []);

  /**
   * 后退是「分层退出」：先关最上层的浮层（阅读器 → 详情 → 快速编辑），
   * 全关了才走集合级历史。快照里只存集合级状态，所以打开/关闭阅读器、
   * 阅读器里换书都不会压历史——后退永远是「回上一级」，不会回放上一本。
   */
  const goBack = useCallback(() => {
    if (readerCard) {
      setReaderCard(null);
      return;
    }
    if (selected) {
      setSelected(null);
      return;
    }
    if (quickEditCard) {
      setQuickEditCard(null);
      return;
    }
    // 只在当前标签自己的历史里回退；没有更早的同标签快照就不动。
    const target = findBackIndex(
      navHistoryRef.current,
      navIndexRef.current,
      activeTabIdRef.current,
    );
    if (target < 0) return;
    navIndexRef.current = target;
    applyNavSnapshot(navHistoryRef.current[target]);
    refreshNav();
  }, [readerCard, selected, quickEditCard, applyNavSnapshot]);

  const goForward = useCallback(() => {
    const target = findForwardIndex(
      navHistoryRef.current,
      navIndexRef.current,
      activeTabIdRef.current,
    );
    if (target < 0) return;
    navIndexRef.current = target;
    applyNavSnapshot(navHistoryRef.current[target]);
    refreshNav();
  }, [applyNavSnapshot]);

  useEffect(() => {
    let lastLooseUp = -1;
    const handleSideButton = (event: MouseEvent) => {
      if (event.button !== 3 && event.button !== 4) return;
      event.preventDefault();
      event.stopPropagation();

      /*
        1.5.26：视频详情面板开着时，侧键归面板（面板里是「强退出」）。
        以前两处都监听 window，面板关掉了还会顺手 goBack() 一次 ——
        主人看到的「侧键返回没有立刻返回/回错地方」有一半是这里抢的。
      */
      const videoPanel = Array.from(document.querySelectorAll(".video-detail")).find((el) =>
        el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true }),
      );
      if (videoPanel) return;
      if (Array.from(document.querySelectorAll(".loose-viewer")).some(el => el.getClientRects().length)) {
        event.stopImmediatePropagation();
        if (event.type === "auxclick" && lastLooseUp === event.button) { lastLooseUp = -1; return; }
        lastLooseUp = event.type === "mouseup" ? event.button : -1;
        window.dispatchEvent(new CustomEvent("huaxia:loose-step", { detail: event.button === 3 ? -1 : 1 }));
        return;
      }

      const now = Date.now();
      if (now - lastSideNavAtRef.current < 250) return;
      lastSideNavAtRef.current = now;

      // 阅读器开着时侧键归阅读器：沉浸态先退出沉浸，非沉浸才退出阅读。
      // 用自定义事件派发，避免 LibraryView 与 Reader 争抢同一个 mouseup。
      // 注意要取**看得见的那个** reader：标签切走后 gallery 标签里的 Reader
      // 仍然挂载着，直接 querySelector 会拿到隐藏实例，判断错的沉浸态
      // （2026-12-06 侧键返回黑屏）。
      const readerEl = Array.from(document.querySelectorAll(".reader")).find((el) =>
        el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true }),
      );
      if (readerEl) {
        window.dispatchEvent(
          new CustomEvent(
            readerEl.classList.contains("is-immersive")
              ? "huaxia:exit-immersive"
              : "huaxia:close-reader",
          ),
        );
        return;
      }

      if (event.button === 3) goBack();
      else goForward();
    };

    const blockSideButton = (event: MouseEvent) => {
      if (event.button === 3 || event.button === 4) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    window.addEventListener("mousedown", blockSideButton, true);
    window.addEventListener("mouseup", handleSideButton, true);
    window.addEventListener("auxclick", handleSideButton, true);
    return () => {
      window.removeEventListener("mousedown", blockSideButton, true);
      window.removeEventListener("mouseup", handleSideButton, true);
      window.removeEventListener("auxclick", handleSideButton, true);
    };
  }, [goBack, goForward]);

  const canGoBack =
    findBackIndex(
      navHistoryRef.current,
      navIndexRef.current,
      activeTabId ?? "home",
    ) >= 0;
  const canGoForward =
    findForwardIndex(
      navHistoryRef.current,
      navIndexRef.current,
      activeTabId ?? "home",
    ) >= 0;
  const [renamingCollectionId, setRenamingCollectionId] = useState<
    number | null
  >(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [pendingDeleteCollectionId, setPendingDeleteCollectionId] = useState<
    number | null
  >(null);

  const requestIdRef = useRef(0);
  const queryTokenRef = useRef(0);
  const prefetchGenRef = useRef(0);
  const pageCacheRef = useRef<Map<number, ArchivePage>>(new Map());
  const decodedPagesRef = useRef<Set<number>>(new Set());
  const prefetchPagesRef = useRef<Set<number>>(new Set());
  const tagFilterRef = useRef<HTMLDivElement | null>(null);
  const filterRef = useRef<HTMLDivElement | null>(null);
  /**
   * 1.4.21（管理员点名「影匣画匣两边的上方导航栏，标签功能展开太上，看不全，
   * 筛选面板直接不见，需要修理」）：
   *
   * 根因：`.topbar-tools` 为了「放不下就横向滚」设了 `overflow-x: auto`，
   * 而标签/筛选面板是 `position: absolute` 挂在它里面的——绝对定位的子元素
   * 会被祖先的 overflow 裁掉，于是面板要么被切掉上半截，要么整个看不见。
   *
   * 修法：面板改成 `position: fixed`，坐标按按钮的 getBoundingClientRect
   * 现算（贴按钮右下角，超出视口就夹回来）。fixed 不受祖先 overflow 影响。
   */
  const [tagPanelPos, setTagPanelPos] = useState<{ left: number; top: number } | null>(null);
  const [filterPanelPos, setFilterPanelPos] = useState<{ left: number; top: number } | null>(null);

  /** 按锚点元素算面板位置：右对齐按钮，向下展开，超出视口就夹回来。 */
  const placePanel = useCallback(
    (anchor: HTMLElement | null, width: number): { left: number; top: number } | null => {
      if (!anchor) return null;
      const rect = anchor.getBoundingClientRect();
      const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
      const top = Math.min(rect.bottom + 8, window.innerHeight - 120);
      return { left, top };
    },
    [],
  );
  const contentRef = useRef<HTMLDivElement | null>(null);
  const pageRef = useRef(1);
  const totalPagesRef = useRef(1);
  const viewModeRef = useRef<ViewMode>(viewMode);
  const itemsRef = useRef<ArchiveCardData[]>([]);
  const loadingRef = useRef(false);
  const loadingMoreRef = useRef(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const initialScanStartedRef = useRef(false);
  /** 扫描去重：初始扫描 / 下载完成回调 / 手动点撞在一起时只放一个进去。 */
  const scanInFlightRef = useRef(false);

  // 内嵌浏览器网页下载自动入库（browser.rs on_download → d2::import_downloaded）。
  // 监听放主界面而不是 D2 面板：下载多半发生在浏览器窗口，那时面板通常没开。
  // 2026-11-26：入库成功后**主动刷新**列表——原来只弹个 toast，新画集要
  // 手动重新加载才出现（管理员：都下载好了也不加载）。
  const downloadRefreshRef = useRef<number | null>(null);
  useEffect(() => {
    const unlisten = listen<{ ok: boolean; error?: string }>(
      "d2://download",
      (event) => {
        if (event.payload.ok) {
          notify("网页下载已自动导入影画匣", "success");
          // 防抖：并行下载几乎同时完成，别一秒里刷四五次。
          if (downloadRefreshRef.current !== null) {
            window.clearTimeout(downloadRefreshRef.current);
          }
          downloadRefreshRef.current = window.setTimeout(() => {
            downloadRefreshRef.current = null;
            void onLibraryChanged?.();
          }, 900);
        } else {
          notify(
            `网页下载未导入：${event.payload.error ?? "未知原因"}`,
            "error",
          );
        }
      },
    );
    return () => {
      void unlisten.then((off) => off());
      if (downloadRefreshRef.current !== null) {
        window.clearTimeout(downloadRefreshRef.current);
        downloadRefreshRef.current = null;
      }
    };
  }, [notify, onLibraryChanged]);

  // 开场把「上次更新到底成没成」说清楚，别让人自己去猜。
  // 同一次失败只提示一次（按 lastAt 去重），否则每次开都弹会很烦。
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const state = await api.getReleaseState();
        if (cancelled) return;
        const status = state.status;
        if (status.lastResult !== "failed" && status.lastResult !== "running") return;
        const shownAt = (() => {
          try {
            return localStorage.getItem("huaxia.release.lastFailureShown");
          } catch {
            return null;
          }
        })();
        if (shownAt === String(status.lastAt)) return;
        try {
          localStorage.setItem("huaxia.release.lastFailureShown", String(status.lastAt));
        } catch {
          // 存不了就每次都说
        }
        notify(
          status.lastResult === "running"
            ? "上次更新被中断了，当前还是已安装的版本（可在「更新影画匣」里重试）"
            : `上次更新没成功：${status.lastMessage || "构建或安装出错"}（当前仍是已安装的版本）`,
          "error",
        );
      } catch {
        // 读不到更新状态就安静
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [notify]);

  const patchCachedCards = useCallback(
    (patch: (card: ArchiveCardData) => ArchiveCardData) => {
      for (const result of pageCacheRef.current.values()) {
        result.items = result.items.map(patch);
      }
    },
    [],
  );

  /**
   * 1.4.6：拖拽里要用的「刷新列表」回调。
   *
   * loadPage 声明在 startCardDrag 之后（它依赖一堆状态），直接引用会撞
   * 「used before declaration」。用 ref 转一手：拖拽发生时 ref 早已填好。
   */
  const reloadAfterDragRef = useRef<(() => void) | null>(null);

  /**
   * 1.5.26（主人 2026-12-08 第四轮）：
   * 「画匣这边也是这样：卡片封面要直接跟着鼠标走，原地空着留虚线框；
   *   拖拽后对应功能无法实现（新标签 / 管理标签 / 拖入回收站）」。
   *
   * 三处改：
   * 1. 幽灵改成**卡片克隆**（封面+标题跟手，1:1 不插值）；原地只留虚线框；
   * 2. 落点先用 `elementsFromPoint` 整摞扫（`findDropHostAt`），不再被浮层挡掉；
   * 3. **显式落点优先于「拖到导航条=加标签」那条老规则**。
   *    以前 finish 里先判 `closest('.sidebar, .workspace-tabs')` 就直接 openReader 返回，
   *    于是拖到侧栏回收站/收藏夹/标签中心全部变成「开标签沉浸阅读」——
   *    这就是「对应功能都无法实现」的真凶。
   */
  const startCardDrag = useCallback(
    (card: ArchiveCardData, event: React.PointerEvent) => {
      if (event.button !== 0) return;
      if ((event.target as HTMLElement).closest("button")) return;
      const startX = event.clientX;
      const startY = event.clientY;
      const originEl = event.currentTarget as HTMLElement;
      const dragStartedAt = performance.now();
      let moved = false;
      let ghost: HTMLElement | null = null;

      let lastHost: HTMLElement | null = null;


      const highlight = (host: HTMLElement | null) => {
        if (lastHost === host) return;
        lastHost?.classList.remove("is-drop-hover");
        host?.classList.add("is-drop-hover");
        lastHost = host;
      };

      const cleanup = () => {
        originEl.classList.remove("is-drag-origin");
        document.body.classList.remove("is-card-dragging");
      };

      const onMove = (moveEvent: PointerEvent) => {
        const dx = moveEvent.clientX - startX;
        const dy = moveEvent.clientY - startY;
        if (!moved) {
          if (Math.hypot(dx, dy) < DRAG_THRESHOLD_PX) return;
          if (performance.now() - dragStartedAt < DRAG_HOLD_MS && Math.hypot(dx, dy) < 32) return;
          moved = true;
          originEl.classList.add("is-drag-origin");
          document.body.classList.add("is-card-dragging");
          const made = createCardGhost(originEl);
          ghost = made.el;

          window.dispatchEvent(new CustomEvent("huaxia:cancel-card-click"));
        }
        if (ghost) followCardGhost(ghost, dx, dy);

        const host = findDropHostAt(moveEvent.clientX, moveEvent.clientY, ghost);
        const target =
          host && host.dataset.dropAction
            ? {
                action: host.dataset.dropAction as DropTarget["action"],
                id: host.dataset.dropId ? Number(host.dataset.dropId) : null,
                label: host.dataset.dropLabel ?? "",
              }
            : resolveDropTarget(moveEvent.clientX, moveEvent.clientY, card.id);
        highlight(target?.action === "newseries" ? document.elementFromPoint(moveEvent.clientX, moveEvent.clientY)?.closest<HTMLElement>(".archive-card") ?? null : host);
        const { clientX: x, clientY: y } = moveEvent;
        const label = target?.label;
        const message = y <= 24 ? "松开进入沉浸阅读" : isOutsideWindow(x, y) ? "松开在新窗口阅读" :
          target?.action === "trash" ? "松开移入回收站 · 可恢复" :
          target?.action === "collection" ? `松开加入收藏夹「${label}」` :
          target?.action === "series" ? `松开加入合集「${label}」` :
          target?.action === "newseries" ? `松开${label}` :
          target?.action === "taganalyze" ? "松开打开标签中心" :
          target?.action === "newtab" || document.elementFromPoint(x,y)?.closest(".sidebar") ? "松开在新标签阅读" : "移到收藏夹、合集或回收站 · Esc 取消";
        showDropHint(x, y, message, target?.action === "trash");
        ghost?.classList.toggle("has-target", Boolean(target));
      };
      const key = (e: KeyboardEvent) => {
        if (e.key === "Escape" && moved) { e.preventDefault(); e.stopImmediatePropagation(); cancel(); }
      };
      const cancel = () => finish(new PointerEvent("pointercancel"));
      const finish = (upEvent: PointerEvent) => {
        window.removeEventListener("blur", cancel);
        window.removeEventListener("keydown", key, true);
        hideDropHint();
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", finish, true);
        window.removeEventListener("pointercancel", finish, true);
        ghost?.remove();
        cleanup();
        highlight(null);
        if (moved) suppressBlankClickRef.current = performance.now();
        if (!moved || upEvent.type === "pointercancel" || !originEl.isConnected) return;

        const atScreenTop = upEvent.clientY <= 24;
        if (atScreenTop) {
          setReaderEntryMode("immersive");
          openReader(card);
          notify("已全屏沉浸阅读", "success");
          return;
        }

        if (isOutsideWindow(upEvent.clientX, upEvent.clientY)) {
          const token = `gallery-${card.id}-${Date.now()}`;
          void api
            .detachTab(token, upEvent.clientX, upEvent.clientY)
            .then(() => {
              window.localStorage.setItem(
                `huaxia.detachedGallery.${token}`,
                String(card.id),
              );
              notify("已在新窗口打开（非全屏）", "success");
            })
            .catch(() => openReader(card));
          return;
        }

        const host = findDropHostAt(upEvent.clientX, upEvent.clientY, null);
        const target: DropTarget | null = host?.dataset.dropAction
          ? {
              action: host.dataset.dropAction as DropTarget["action"],
              id: host.dataset.dropId ? Number(host.dataset.dropId) : null,
              label: host.dataset.dropLabel ?? "",
            }
          : resolveDropTarget(upEvent.clientX, upEvent.clientY, card.id);

        if (!target) {
          // ② 没落在任何落点上：落在导航条/标签条 = 加标签并沉浸阅读。
          const overNav = document
            .elementFromPoint(upEvent.clientX, upEvent.clientY)
            ?.closest(".sidebar, .workspace-tabs");
          if (overNav) {
            setReaderEntryMode("immersive");
            openReader(card);
            notify("已加入标签并沉浸阅读", "success");
          }
          return;
        }

        void (async () => {
          try {
            switch (target.action) {
              case "collection":
                if (target.id) {
                  await api.addArchivesToCollection(target.id, [card.id]);
                  notify(`已加入「${target.label}」`, "success");
                  reloadAfterDragRef.current?.();
                }
                break;
              case "series":
                if (target.id) {
                  const added = await api.seriesAddArchives(target.id, [card.id]);
                  if (added > 0) {
                    notify(`已加入合集「${target.label}」`, "success");
                    setSeriesList(await api.listSeries());
                  } else {
                    notify(`「${card.title}」已在某个合集里，没有重复加入`, "info");
                  }
                }
                break;
              case "trash":
                await api.deleteArchive(card.id);
                notify("已移入回收站", "success");
                reloadAfterDragRef.current?.();
                break;
              case "newtab":
                openReader(card);
                break;
              case "taganalyze":
                setSelected(card);
                onOpenTab?.("tags");
                notify("已打开标签中心", "success");
                break;
              case "newseries":
                if (target.id && target.id !== card.id) {
                  setSeriesCreateIds([card.id, target.id]);
                  setSeriesCreateOpen(true);
                } else {
                  notify("要拖到另一张画集上才能建合集", "info");
                }
                break;
              default:
                break;
            }
          } catch (error) {
            notify(`拖拽操作失败：${String(error)}`, "error");
          }
        })();
      };

      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", finish, true);
      window.addEventListener("pointercancel", finish, true);
      window.addEventListener("blur", cancel);
      window.addEventListener("keydown", key, true);
    },
    [notify, openReader, onOpenTab],
  );

  const loadCollections = useCallback(async () => {
    try {
      setCollections(await api.listCollections());
    } catch (error) {
      notify(`收藏夹加载失败：${String(error)}`, "error");
    }
  }, [notify]);

  const loadTags = useCallback(async () => {
    try {
      const next = await api.listTags();
      setTags(next);
      setActiveTagIds((previous) => {
        const kept = previous.filter((id) =>
          next.some((tag) => tag.id === id),
        );
        return kept.length === previous.length ? previous : kept;
      });
    } catch (error) {
      notify(`标签加载失败：${String(error)}`, "error");
    }
  }, [notify]);

  useEffect(() => {
    void loadCollections();
  }, [loadCollections]);

  useEffect(() => {
    void loadTags();
  }, [loadTags]);

  useEffect(() => {
    const timer = window.setTimeout(() => setSearchTerm(search.trim()), 320);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  useEffect(() => {
    pageRef.current = page;
  }, [page]);

  useEffect(() => {
    viewModeRef.current = viewMode;
  }, [viewMode]);

  useEffect(() => {
    totalPagesRef.current = Math.max(1, Math.ceil(total / pageSize));
  }, [pageSize, total]);

  useEffect(() => {
    if (!tagFilterOpen) {
      setTagPanelPos(null);
      return;
    }
    // 1.4.21：面板是 fixed 定位，打开时按按钮位置现算一次。
    setTagPanelPos(placePanel(tagFilterRef.current, 360));
    const handlePointerDown = (event: MouseEvent) => {
      if (!tagFilterRef.current?.contains(event.target as Node)) {
        setTagFilterOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [tagFilterOpen, placePanel]);

  useEffect(() => {
    if (!filterOpen) {
      setFilterPanelPos(null);
      return;
    }
    setFilterPanelPos(placePanel(filterRef.current, 360));
    const handlePointerDown = (event: MouseEvent) => {
      if (!filterRef.current?.contains(event.target as Node)) {
        setFilterOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointerDown);
    return () => document.removeEventListener("mousedown", handlePointerDown);
  }, [filterOpen, placePanel]);

  useEffect(() => {
    try {
      window.localStorage.setItem(
        prefsKey,
        JSON.stringify({
          sort,
          direction,
          viewMode,
          pageSize,
          tagMode,
          tagIds: activeTagIds,
          ratingBuckets,
          readStatuses,
          missingOnly,
          search,
          group: groupBy,
          autoSeconds: autoPageSeconds,
          detailDock,
        }),
      );
    } catch {
      // 本地存储不可用时只是不持久化，不影响当前会话
    }
  }, [
    prefsKey,
    sort,
    direction,
    viewMode,
    pageSize,
    tagMode,
    activeTagIds,
    ratingBuckets,
    readStatuses,
    missingOnly,
    search,
    groupBy,
    autoPageSeconds,
    detailDock,
  ]);

  // 关掉阅读器时把「阅读器里的详情」一并收起。
  useEffect(() => {
    if (!readerCard) setReaderDetailOpen(false);
  }, [readerCard]);

  // 版本号取自安装包（tauri.conf.json），只取一次；失败就静默，不影响别的功能。
  useEffect(() => {
    let cancelled = false;
    getVersion()
      .then((version) => {
        if (!cancelled && version) setAppVersion(version);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  const updateRating = useCallback(
    async (id: number, rating: number) => {
      await api.setRating(id, rating);
      const patch = (card: ArchiveCardData) =>
        card.id === id ? { ...card, rating } : card;
      patchCachedCards(patch);
      setItems((previous) => previous.map(patch));
      // M9.1：写操作成功后在被改的那张卡上闪一圈主题色回执波。
      ack(document.querySelector<HTMLElement>(`[data-card-id="${id}"]`));
      setSelected((current) =>
        current && current.id === id ? { ...current, rating } : current,
      );
    },
    [patchCachedCards],
  );

  /**
   * 1.6.0：心仪开关（个性化启用位）。
   *
   * 与 updateRating 分开：评分是 0~100 的主观打分，心仪是布尔开关。
   * 只有心仪的卡面才启用 3D 凝视特效，所以这里必须单独落库、单独回执。
   */
  const toggleFavorite = useCallback(
    async (id: number, favorite: boolean) => {
      await api.setFavorite(id, favorite);
      const patch = (card: ArchiveCardData) =>
        card.id === id ? { ...card, favorite } : card;
      patchCachedCards(patch);
      setItems((previous) => previous.map(patch));
      setSelected((current) =>
        current && current.id === id ? { ...current, favorite } : current,
      );
      ack(document.querySelector<HTMLElement>(`[data-card-id="${id}"]`));
    },
    [patchCachedCards],
  );

  const queryPage = useCallback(
    (targetPage: number) =>
      api.queryArchives({
        page: targetPage,
        pageSize,
        sort,
        direction,
        collectionId: activeCollectionId ?? undefined,
        queueId: activeQueue?.id ?? undefined,
        tagIds: activeTagIds.length > 0 ? activeTagIds : undefined,
        tagMode: activeTagIds.length > 0 ? tagMode : undefined,
        ratingBuckets: ratingBuckets.length > 0 ? ratingBuckets : undefined,
        readStatuses: readStatuses.length > 0 ? readStatuses : undefined,
        missingOnly: missingOnly || undefined,
        search: searchTerm || undefined,
        group: groupBy === "none" ? undefined : groupBy,
      }),
    [
      activeCollectionId,
      activeQueue,
      activeTagIds,
      direction,
      groupBy,
      missingOnly,
      pageSize,
      ratingBuckets,
      readStatuses,
      searchTerm,
      sort,
      tagMode,
    ],
  );

  const refreshWarmCovers = useCallback((center: number) => {
    const urls: string[] = [];
    const seen = new Set<string>();
    for (const target of [center - 1, center + 1]) {
      const cached = pageCacheRef.current.get(target);
      if (!cached) continue;
      for (const card of cached.items) {
        if (urls.length >= WARM_COVER_LIMIT) break;
        if (!card.coverPath) continue;
        const url = assetUrl(card.coverPath);
        if (seen.has(url)) continue;
        seen.add(url);
        urls.push(url);
      }
    }
    setWarmCovers((previous) =>
      previous.length === urls.length &&
      previous.every((url, index) => url === urls[index])
        ? previous
        : urls,
    );
  }, []);

  const commitPage = useCallback(
    (result: ArchivePage, targetPage: number) => {
      setGroupCounts(
        result.groups
          ? Object.fromEntries(
              result.groups.map((group) => [group.bucket, group.count]),
            )
          : null,
      );
      setItems(result.items);
      setSeriesList(result.series ?? []);
      setTotal(result.total);
      setPage(targetPage);
      refreshWarmCovers(targetPage);
    },
    [refreshWarmCovers],
  );

  const prefetchPage = useCallback(
    async (targetPage: number) => {
      const cached = pageCacheRef.current.get(targetPage);
      if (cached) {
        if (!decodedPagesRef.current.has(targetPage)) {
          decodedPagesRef.current.add(targetPage);
          void preloadCoverImages(cached.items);
        }
        return;
      }
      if (prefetchPagesRef.current.has(targetPage)) return;
      const token = queryTokenRef.current;
      const gen = prefetchGenRef.current;
      prefetchPagesRef.current.add(targetPage);
      try {
        await new Promise((resolve) => window.setTimeout(resolve, 80));
        if (pageCacheRef.current.has(targetPage)) return;
        if (token !== queryTokenRef.current) return;
        if (gen !== prefetchGenRef.current) return;
        const result = await queryPage(targetPage);
        if (gen !== prefetchGenRef.current) return;
        await preloadCoverImages(result.items);
        if (token !== queryTokenRef.current) return;
        if (gen !== prefetchGenRef.current) return;
        decodedPagesRef.current.add(targetPage);
        pageCacheRef.current.set(targetPage, result);
        trimPageCache(pageCacheRef.current, pageRef.current);
        if (Math.abs(targetPage - pageRef.current) === 1) {
          refreshWarmCovers(pageRef.current);
        }
      } catch {
        // Neighbour prefetch is best-effort; the visible page is unaffected.
      } finally {
        prefetchPagesRef.current.delete(targetPage);
      }
    },
    [queryPage, refreshWarmCovers],
  );

  const prefetchAround = useCallback(
    (center: number, totalItems: number) => {
      if (viewModeRef.current !== "pages") return;
      const maxPage = Math.max(1, Math.ceil(totalItems / pageSize));
      for (const target of [center + 1, center + 2, center - 1]) {
        if (target >= 1 && target <= maxPage) void prefetchPage(target);
      }
    },
    [pageSize, prefetchPage],
  );

  const loadPage = useCallback(
    async (targetPage: number, replace: boolean, fresh = false) => {
      const requestId = ++requestIdRef.current;
      const token = queryTokenRef.current;
      if (replace) prefetchGenRef.current += 1;
      if (fresh) {
        pageCacheRef.current.delete(targetPage);
        decodedPagesRef.current.delete(targetPage);
      }
      setListError(null);

      if (replace) {
        const cached = fresh
          ? undefined
          : pageCacheRef.current.get(targetPage);
        if (cached) {
          loadingRef.current = false;
          loadingMoreRef.current = false;
          setLoading(false);
          setLoadingMore(false);
          if (!decodedPagesRef.current.has(targetPage)) {
            decodedPagesRef.current.add(targetPage);
            void preloadCoverImages(cached.items);
          }
          commitPage(cached, targetPage);
          prefetchAround(targetPage, cached.total);
          // 1.5.24：把这一页的结果交回去，调用方（回收站刷新）要判断「这页是不是空了」。
          return cached;
        }
        loadingRef.current = true;
        setLoading(true);
      } else {
        loadingMoreRef.current = true;
        setLoadingMore(true);
      }

      try {
        const result = await queryPage(targetPage);
        if (requestId !== requestIdRef.current) return;
        if (token !== queryTokenRef.current) return;

        if (replace) {
          pageCacheRef.current.set(targetPage, result);
          trimPageCache(pageCacheRef.current, targetPage);
          /*
           * 先换页、再预热封面。
           *
           * 原来是「等这一页所有封面 load + decode 完（最多 900ms）才提交」，
           * 于是按方向键 / 滚轮翻页时，界面会先卡住一段时间再整页刷新。
           * 卡片自己的 `<img>` 本来就是 eager，提交后逐个显示即可；预热只是
           * 给下一批页码提前拉图，不该挡在提交前面。
           */
          decodedPagesRef.current.add(targetPage);
          commitPage(result, targetPage);
          void preloadCoverImages(result.items);
          prefetchAround(targetPage, result.total);
          return result;
        } else {
          setGroupCounts(
            result.groups
              ? Object.fromEntries(
                  result.groups.map((group) => [group.bucket, group.count]),
                )
              : null,
          );
          setItems((previous) => {
            const source = [
              ...previous,
              ...result.items.filter(
                (item) => !previous.some((entry) => entry.id === item.id),
              ),
            ];
            const seen = new Set<number>();
            return source.filter((item) => {
              if (seen.has(item.id)) return false;
              seen.add(item.id);
              return true;
            });
          });
          setTotal(result.total);
          setPage(targetPage);
          return result;
        }
      } catch (error) {
        if (requestId === requestIdRef.current) {
          const message = String(error);
          setListError(message);
          notify(message, "error");
        }
      } finally {
        if (requestId === requestIdRef.current) {
          loadingRef.current = false;
          loadingMoreRef.current = false;
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [commitPage, notify, prefetchAround, queryPage],
  );

  // 1.4.6：拖拽动作完成后刷新列表（ref 转一手，避开声明顺序）。
  reloadAfterDragRef.current = () => {
    void loadPage(page, true, true);
  };

  useEffect(() => {
    queryTokenRef.current += 1;
    pageCacheRef.current.clear();
    decodedPagesRef.current.clear();
    prefetchPagesRef.current.clear();
    setWarmCovers([]);
  }, [queryPage]);

  useEffect(() => {
    void loadPage(1, true);
  }, [loadPage, viewMode]);

  const runScan = useCallback(
    async (silent: boolean) => {
      // 去重：启动时初始扫描 + 完成回调 + 手动点可能撞在一起；后端互斥返回
      // 「已有导入或扫描正在进行」——这不是失败，静默等下一轮就好（管理员
      // 2026-11-27 截图：启动就弹「扫描失败」红条）。
      if (scanInFlightRef.current) return;
      initialScanStartedRef.current = true;
      scanInFlightRef.current = true;
      setScanning(true);
      try {
        const report = await api.scanLibrary();
        await onLibraryChanged();
        await loadCollections();
        await loadPage(1, true, true);

        const shouldNotify =
          !silent ||
          report.added > 0 ||
          report.updated > 0 ||
          report.missing > 0 ||
          report.errors.length > 0;

        if (shouldNotify) {
          notify(
            report.message,
            report.errors.length > 0 ? "error" : "success",
          );
        }
      } catch (error) {
        const message = String(error);
        if (message.includes("已有导入或扫描正在进行")) {
          return;
        }
        notify(`扫描失败：${message}`, "error");
      } finally {
        scanInFlightRef.current = false;
        setScanning(false);
      }
    },
    [loadCollections, loadPage, notify, onLibraryChanged],
  );

  useEffect(() => {
    if (initialScanStartedRef.current || !library.libraryPath) return;
    // 先用已存在的索引显示画廊。仅在主页可见时补一次扫描，避免和开书、网页抢盘。
    const schedule = () => {
      if (initialScanStartedRef.current || document.hidden || activeKind !== "home" || videoMode || looseView) return;
      if (!contentRef.current?.checkVisibility({ visibilityProperty: true })) return;
      initialScanStartedRef.current = true;
      void runScan(true);
    };
    const timer = window.setInterval(() => {
      schedule();
      if (initialScanStartedRef.current) window.clearInterval(timer);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [activeKind, library.libraryPath, runScan, videoMode, looseView]);

  useEffect(() => {
    const unlistenPromise = listen<ImportProgress>(
      "import-progress",
      (event) => setImportProgress(event.payload),
    );
    return () => {
      void unlistenPromise.then((unlisten) => unlisten());
    };
  }, []);

  /**
   * 1.5.21（主人 2026-12-08 硬性要求）：列表永远自动加载，不许再出现「加载更多」按钮。
   *
   * 之前失效的原因：IntersectionObserver 没给 root，用的是视口；而列表在自己的滚动容器里，
   * 哨兵在视口外就永远不相交 → 只能点按钮。现在 root 指向真实滚动容器，
   * 再加一条 scroll 兜底（有些布局下容器不是 .content-scroll/.library-scroll）。
   */
  useEffect(() => {
    if (viewMode !== "scroll") return;
    const node = sentinelRef.current;
    if (!node) return;
    const scroller =
      node.closest<HTMLElement>(".content-scroll, .library-scroll") ??
      node.parentElement;
    const tryLoad = () => {
      if (loadingRef.current || loadingMoreRef.current) return;
      if (items.length >= total) return;
      void loadPage(page + 1, false);
    };
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) tryLoad();
      },
      { root: scroller ?? null, rootMargin: "800px 0px" },
    );
    observer.observe(node);
    const onScroll = () => {
      if (!scroller) return;
      if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 800) {
        tryLoad();
      }
    };
    scroller?.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      scroller?.removeEventListener("scroll", onScroll);
    };
  }, [items.length, loadPage, page, total, viewMode]);

  /** 打开导入面板：先让用户核对清单与标签，再决定写不写库。 */
  const openImport = useCallback((paths: string[]) => {
    setImportSeedPaths(paths);
    setImportOpen(true);
  }, []);

  const startImport = useCallback(
    async (payload: ImportSubmit) => {
      if (payload.paths.length === 0) return;

      setImporting(true);
      setImportProgress({
        current: 0,
        total: 0,
        fileName: "",
        imported: 0,
        skipped: 0,
        failed: 0,
        phase: "start",
      });

      try {
        const report = await api.importPaths(payload.paths, {
          addToCollection: payload.collectionId ?? undefined,
          preserveStructure: payload.preserveStructure,
          tags: payload.tags,
          pathTags: payload.pathTags,
          passwords: payload.passwords,
        });
        setImportOpen(false);
        setImportSeedPaths([]);
        notify(report.message, report.failed > 0 ? "error" : "success");
        if (report.errors.length > 0) setImportReport(report);
        // 导入面板里勾了「合成合集」：把这次真正入库的画集按顺序合成。
        const importedIds = report.archiveIds ?? [];
        if (payload.seriesName && importedIds.length >= 2) {
          try {
            await api.createSeries(payload.seriesName, importedIds);
            notify(
              `已合成合集「${payload.seriesName}」（${importedIds.length} 本）`,
              "success",
            );
          } catch (error) {
            notify(`导入成功，但合成合集失败：${String(error)}`, "error");
          }
        }
        await onLibraryChanged();
        await loadCollections();
        await loadTags();
        await loadPage(1, true, true);
      } catch (error) {
        notify(`导入失败：${String(error)}`, "error");
      } finally {
        setImporting(false);
        setImportProgress(null);
      }
    },
    [loadCollections, loadPage, loadTags, notify, onLibraryChanged],
  );

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void getCurrentWebview()
      .onDragDropEvent((event) => {
        const payload = event.payload;
        // 散图整页开着时，拖进来的是图片，由 LoosePanel 自己接（复制进散图区）。
        if (looseView) return;
        if (payload.type === "enter") {
          setDragActive(payload.paths.length > 0);
          return;
        }
        if (payload.type === "leave") {
          setDragActive(false);
          return;
        }
        if (payload.type !== "drop") return;

        setDragActive(false);
        const paths = payload.paths.filter(isSupportedDropPath);
        if (paths.length === 0) {
          notify("请拖入 ZIP / CBZ 压缩包，或包含压缩包的文件夹", "error");
          return;
        }
        if (importing) {
          notify("正在导入，请等当前任务完成", "info");
          return;
        }
        // 面板已经开着就直接并入清单，不再弹第二层面板。
        if (importDialogRef.current) {
          importDialogRef.current.addPaths(paths);
          return;
        }
        openImport(paths);
      })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [importing, notify, openImport, looseView]);

  const pickFiles = useCallback(async () => {
    try {
      const selectedPaths = await open({
        title: "选择压缩包",
        multiple: true,
        directory: false,
        filters: [{ name: "ZIP / CBZ", extensions: ["zip", "cbz"] }],
      });
      if (!selectedPaths) return;
      const paths = Array.isArray(selectedPaths)
        ? selectedPaths
        : [selectedPaths];
      openImport(paths);
    } catch (error) {
      notify(String(error), "error");
    }
  }, [notify, openImport]);

  const pickFolder = useCallback(async () => {
    try {
      const selectedFolder = await open({
        title: "选择包含压缩包的文件夹",
        directory: true,
        multiple: false,
      });
      if (typeof selectedFolder === "string") {
        openImport([selectedFolder]);
      }
    } catch (error) {
      notify(String(error), "error");
    }
  }, [notify, openImport]);

  const submitCollection = useCallback(
    async (name: string) => {
      const trimmed = name.trim();
      if (!trimmed || savingCollection) return;

      setSavingCollection(true);
      try {
        const created = await api.createCollection(trimmed);
        await loadCollections();
        setCollectionCreateIntent(null);
        if (collectionCreateIntent === "batch") {
          setBatchCollectionId(created.id);
          notify(`已新建收藏夹「${created.name}」，点击“加入收藏夹”即可加入所选画集`, "success");
        } else {
          setActiveCollectionId(created.id);
          notify(`已新建收藏夹「${created.name}」`, "success");
        }
      } catch (error) {
        notify(`新建收藏夹失败：${String(error)}`, "error");
      } finally {
        setSavingCollection(false);
      }
    },
    [collectionCreateIntent, loadCollections, notify, savingCollection],
  );

  const toggleCollectionMembership = useCallback(
    async (archiveId: number, collectionId: number, member: boolean) => {
      await api.setArchiveCollection(archiveId, collectionId, member);
      await loadCollections();
      if (
        (activeCollectionId === collectionId && !member) ||
        groupBy === "collection"
      ) {
        await loadPage(1, true, true);
      }
    },
    [activeCollectionId, groupBy, loadCollections, loadPage],
  );

  const setCollectionCover = useCallback(
    async (collectionId: number, archiveId: number | null) => {
      await api.setCollectionCover(collectionId, archiveId);
      await loadCollections();
    },
    [loadCollections],
  );

  const refreshCollectionsAfterEdit = useCallback(async () => {
    await loadCollections();
    if (activeCollectionId !== null || groupBy === "collection") {
      await loadPage(1, true, true);
    }
  }, [activeCollectionId, groupBy, loadCollections, loadPage]);

  /**
   * 阅读器里直接切上一本 / 下一本。
   * 浏览历史只记录集合级状态（快照里没有 reader），所以这里换书
   * 不会压历史——后退永远是「退出阅读器」，不会回放上一本。
   */
  /** 连读跨页取书在途标记：连按 ]/[ 时避免重复发起同一页查询。 */
  const switchingReaderRef = useRef(false);

  /** 当前正在读的本子在列表里的位置；-1 表示不在当前列表里。 */
  const readerIndex = useMemo(
    () =>
      readerCard
        ? items.findIndex((item) => item.id === readerCard.id)
        : -1,
    [items, readerCard],
  );

  /** 合集连读：当前本子所属合集的成员顺序；不在合集里（或本子不在其中）时为 null。 */
  const readerSeriesNav = useMemo(() => {
    if (!readerCard || !readerSeriesIds) return null;
    if (!readerSeriesIds.includes(readerCard.id)) return null;
    const index = readerSeriesIds.indexOf(readerCard.id);
    return {
      prev: index > 0 ? readerSeriesIds[index - 1] : null,
      next:
        index < readerSeriesIds.length - 1 ? readerSeriesIds[index + 1] : null,
    };
  }, [readerCard, readerSeriesIds]);

  const switchReaderArchive = useCallback(
    (direction: -1 | 1) => {
      if (!readerCard) return;
      // 合集连读：按合集的集数顺序切，不按画廊网格顺序。
      if (readerSeriesNav) {
        const targetId =
          direction === 1 ? readerSeriesNav.next : readerSeriesNav.prev;
        if (targetId == null) return;
        if (switchingReaderRef.current) return;
        switchingReaderRef.current = true;
        void (async () => {
          try {
            const result = await api.queryArchives({
              archiveIds: [targetId],
              pageSize: 12,
            });
            const card = result.items[0];
            if (card) setReaderCard(card);
          } catch {
            // 取不到就停在当前话，不打断阅读
          } finally {
            switchingReaderRef.current = false;
          }
        })();
        return;
      }
      const index = items.findIndex((item) => item.id === readerCard.id);
      if (index < 0) return;
      const next = items[index + direction];
      if (next) {
        setReaderCard(next);
        return;
      }
      // 页边界：直接向库查相邻页的端点本子。不动 items/页码——画廊列表保持
      // 原样，只有阅读器快照换书；连点用 switchingReaderRef 去重。
      if (switchingReaderRef.current) return;
      const targetPage = direction === 1 ? page + 1 : page - 1;
      if (targetPage < 1 || targetPage > totalPagesRef.current) return;
      switchingReaderRef.current = true;
      void (async () => {
        try {
          const result = await queryPage(targetPage);
          const adjacent =
            direction === 1
              ? result.items[0]
              : result.items[result.items.length - 1];
          if (adjacent) setReaderCard(adjacent);
        } catch {
          // 取不到相邻页就停在当前本子，不打断阅读
        } finally {
          switchingReaderRef.current = false;
        }
      })();
    },
    [readerSeriesNav, items, page, queryPage, readerCard],
  );

  const updateReaderProgress = useCallback(
    (id: number, lastPage: number) => {
      const lastReadAt = Date.now();
      const patch = (item: ArchiveCardData) =>
        item.id === id ? { ...item, lastPage, lastReadAt } : item;
      patchCachedCards(patch);
      setItems((previous) => previous.map(patch));
      // M9.1：写操作成功后在被改的那张卡上闪一圈主题色回执波。
      ack(document.querySelector<HTMLElement>(`[data-card-id="${id}"]`));
      setSelected((current) => (current ? patch(current) : current));
      setReaderCard((current) => (current ? patch(current) : current));
    },
    [patchCachedCards],
  );

  const updateNote = useCallback(
    (id: number, note: string | null) => {
      const patch = (item: ArchiveCardData) =>
        item.id === id ? { ...item, note } : item;
      patchCachedCards(patch);
      setItems((previous) => previous.map(patch));
      // M9.1：写操作成功后在被改的那张卡上闪一圈主题色回执波。
      ack(document.querySelector<HTMLElement>(`[data-card-id="${id}"]`));
      setSelected((current) =>
        current && current.id === id ? { ...current, note } : current,
      );
    },
    [patchCachedCards],
  );

  /** M4：画廊展示顺序，Shift 范围选按它算（与 groupedItems 扁平序一致）。 */
  const orderIds = useMemo(() => items.map((card) => card.id), [items]);

  /**
   * M4：Windows 风格选择语义，全部集中在宿主：
   * - Shift+点击      = 从锚点到目标的连续区间（替换选区）
   * - Ctrl+Shift+点击 = 同上，但在旧选区上追加
   * - Ctrl/Cmd+点击   = 切换单条
   * - 普通点击（已在多选模式）= 只选这一条
   * 卡片层不解析修饰键，只把原始鼠标事件透传上来。
   */
  const handleCardSelect = useCallback(
    (id: number, event?: ReactMouseEvent) => {
      const additive = !!event && (event.ctrlKey || event.metaKey);
      const ranged = !!event && event.shiftKey;

      if (ranged) {
        const ids = rangeSelection(orderIds, selectionAnchorRef.current, id);
        setSelectedIds((previous) => {
          const next = additive ? [...previous] : [];
          for (const nextId of ids) {
            if (!next.includes(nextId)) next.push(nextId);
          }
          return next;
        });
      } else if (additive) {
        setSelectedIds((previous) =>
          previous.includes(id)
            ? previous.filter((item) => item !== id)
            : [...previous, id],
        );
      } else {
        setSelectedIds([id]);
      }
      selectionAnchorRef.current = id;
      setSelectionMode(true);
    },
    [orderIds],
  );

  /**
   * M4：Ctrl+A 全选当前已加载的画集（分页模式＝当前页，滚动模式＝已加载部分）。
   * 不去后台分页拉全库：批量移入回收站是危险操作，范围必须所见即所得。
   */
  const selectAllVisible = useCallback(() => {
    if (items.length === 0) return;
    setSelectedIds(items.map((card) => card.id));
    selectionAnchorRef.current = null;
    setSelectionMode(true);
    notify(`已全选当前 ${items.length} 个画集`, "info");
  }, [items, notify]);

  /** 全局键盘监听只挂一次，用 ref 转发最新实现，避免依赖变化反复解绑。 */
  const selectAllRef = useRef<() => void>(() => {});
  selectAllRef.current = () => selectAllVisible();

  const exitSelection = useCallback(() => {
    setSelectionMode(false);
    setSelectedIds([]);
    selectionAnchorRef.current = null;
    setBatchCollectionId("");
    setBatchQueueId("");
    setBatchDeleteConfirm(false);
  }, []);

  // M4：Ctrl+A 全选 / Esc 退出选择。
  // 浏览器标签激活时画廊是隐藏的，不抢它的 Ctrl+A；有浮层盖着时同样不响应。
  // selectionMode 本身不算浮层——Ctrl+A 就是要从普通模式进入选择模式。
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable ||
          target.closest("[role='dialog']"))
      ) {
        return;
      }
      if (activeKind === "browser" || document.querySelector(".loose-viewer")) return;
      if (
        readerCard ||
        quickEditCard ||
        selected ||
        openSeries ||
        cardMenu ||
        filterOpen ||
        tagFilterOpen ||
        importing ||
        importReport ||
        dragActive
      ) {
        return;
      }

      if (
        (event.ctrlKey || event.metaKey) &&
        !event.shiftKey &&
        !event.altKey &&
        event.key.toLowerCase() === "a"
      ) {
        event.preventDefault();
        selectAllRef.current();
        return;
      }

      if (
        event.key === "Escape" &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        selectionMode
      ) {
        event.preventDefault();
        exitSelection();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [
    activeKind,
    readerCard,
    quickEditCard,
    selected,
    openSeries,
    cardMenu,
    filterOpen,
    tagFilterOpen,
    importing,
    importReport,
    dragActive,
    selectionMode,
    exitSelection,
  ]);

  /**
   * 把当前多选的画集合成一个合集：主网格从此只留一张轮换封面的卡。
   *
   * 1.4.11：加 `explicitIds` 参数。拖拽建合集时「拖的那张 + 落点那张」
   * 是当场算出来的，而 `selectedIds` 是 React 状态、要等下一次渲染才更新——
   * 以前直接读 selectedIds 会读到旧值（空数组），于是 `length < 2` 直接 return，
   * 用户看到的就是「合集创建按钮无效」。
   */
  const createSeriesFromSelection = useCallback(
    async (name: string, explicitIds?: number[]) => {
      const ids = explicitIds ?? selectedIds;
      if (ids.length < 2) {
        notify("至少选两个画集才能合成合集", "info");
        return;
      }
      setSeriesBusy(true);
      try {
        await api.createSeries(name, ids);
        notify(`已合成合集「${name}」`, "success");
        setSeriesCreateOpen(false);
        exitSelection();
        setSeriesList(await api.listSeries());
        void loadPage(1, true, true);
      } catch (error) {
        notify(`合成合集失败：${String(error)}`, "error");
      } finally {
        setSeriesBusy(false);
      }
    },
    [selectedIds, notify, exitSelection, loadPage],
  );

  // 多选模式一开就把待看目录拉过来：批量「加入待看」的下拉要用。
  const refreshQueues = useCallback(async () => {
    try {
      setQueues(await api.listQueues());
    } catch {
      // 拉不到就保持空列表：下拉为空时按钮会提示先建目录
    }
  }, []);

  useEffect(() => {
    if (selectionMode) void refreshQueues();
  }, [selectionMode, refreshQueues]);

  const refreshAfterTrashChange = useCallback(async () => {
    await onLibraryChanged();
    await loadCollections();
    await loadTags();
    /*
      1.5.24（主人 2026-12-08「移入回收站后会自动翻页到最顶了，不方便继续修改」）：
      以前这里写死 loadPage(1, true, true)，删一本就把画廊打回第 1 页——
      连着整理第 3 页的一排画集时，每删一本都得重新翻回来。

      现在只重载**当前页**：页码不动、滚动位置不动，删掉的那一格的空位由
      下一页顶上来的画集自动补（后端 LIMIT/OFFSET 会顺延）。
      只有当「当前页被删空且不是第一页」时才退一页，避免停在一张空页上。
    */
    const current = Math.max(1, pageRef.current);
    const result = await loadPage(current, true, true);
    if (result && result.items.length === 0 && current > 1) {
      await loadPage(current - 1, true, true);
    }
    /*
      1.4.16：广播「回收站变了」。
      回收站面板是常驻挂载的（`<div hidden={activeKind !== "trash"}>`），
      切标签不会重新挂载；靠这个事件让它立刻重拉，不用退出画廊再进来。
    */
    window.dispatchEvent(new CustomEvent("huaxia:trash-changed"));
  }, [loadCollections, loadPage, loadTags, onLibraryChanged]);

  const removeArchive = useCallback(
    async (id: number) => {
      await api.deleteArchive(id);
      setSelected(null);
      setReaderCard(null);
      await refreshAfterTrashChange();
      notify("已移入回收站，可在侧栏「回收站」恢复", "success");
    },
    [notify, refreshAfterTrashChange],
  );

  const deleteSelected = useCallback(async () => {
    if (batchBusy || selectedIds.length === 0) return;
    if (!batchDeleteConfirm) {
      setBatchDeleteConfirm(true);
      window.setTimeout(() => setBatchDeleteConfirm(false), 3200);
      return;
    }

    setBatchDeleteConfirm(false);
    setBatchBusy(true);
    try {
      await Promise.all(selectedIds.map((id) => api.deleteArchive(id)));
      const count = selectedIds.length;
      exitSelection();
      await refreshAfterTrashChange();
      notify(`已把 ${count} 个画集移入回收站`, "success");
    } catch (error) {
      notify(`移入回收站失败：${String(error)}`, "error");
    } finally {
      setBatchBusy(false);
    }
  }, [
    batchBusy,
    batchDeleteConfirm,
    exitSelection,
    notify,
    refreshAfterTrashChange,
    selectedIds,
  ]);

  const addSelectedToCollection = useCallback(async () => {
    if (batchBusy) return;
    const collectionId = Number(batchCollectionId);
    if (!collectionId || selectedIds.length === 0) {
      notify("请先选择收藏夹", "error");
      return;
    }

    setBatchBusy(true);
    try {
      const added = await api.addArchivesToCollection(
        collectionId,
        selectedIds,
      );
      await loadCollections();
      if (activeCollectionId === collectionId || groupBy === "collection") {
        await loadPage(1, true, true);
      }
      notify(`已把 ${added} 个画集加入收藏夹`, "success");
      exitSelection();
    } catch (error) {
      notify(`批量加入失败：${String(error)}`, "error");
    } finally {
      setBatchBusy(false);
    }
  }, [
    activeCollectionId,
    batchBusy,
    batchCollectionId,
    exitSelection,
    loadCollections,
    loadPage,
    notify,
    selectedIds,
  ]);

  /** 多选的画集按选择顺序追加进待看目录（任意数量；重复的本自动跳过）。 */
  const addSelectedToQueue = useCallback(async () => {
    if (batchBusy || selectedIds.length === 0) return;
    const queueId = Number(batchQueueId);
    if (!queueId) {
      notify("请先选择待看目录（没有就先去「待看目录」面板新建）", "error");
      return;
    }

    setBatchBusy(true);
    try {
      const added = await api.addManyToQueue(queueId, selectedIds);
      const target = queues.find((queue) => queue.id === queueId);
      await refreshQueues();
      notify(
        added > 0
          ? `已把 ${added} 个画集加入「${target?.name ?? "待看目录"}」`
          : "选中的画集都已经在目录里了",
        added > 0 ? "success" : "info",
      );
      exitSelection();
    } catch (error) {
      notify(`批量加入待看失败：${String(error)}`, "error");
    } finally {
      setBatchBusy(false);
    }
  }, [
    batchBusy,
    batchQueueId,
    exitSelection,
    notify,
    queues,
    refreshQueues,
    selectedIds,
  ]);

  /** 队列视图里把一本往前/往后挪一格；挪完刷新当前页（顺序即视图顺序）。 */
  const moveQueueCard = useCallback(
    async (archiveId: number, direction: -1 | 1) => {
      if (!activeQueue) return;
      try {
        await api.moveQueueArchive(activeQueue.id, archiveId, direction);
        await loadPage(1, true, true);
      } catch (error) {
        notify(`调整顺序失败：${String(error)}`, "error");
      }
    },
    [activeQueue, loadPage, notify],
  );

  // —— 卡片右键菜单 ——
  const openCardMenu = useCallback((card: ArchiveCardData, x: number, y: number) => {
    // 1.6.25：不再自己按 210×240 硬估夹位（会和 ContextMenu 的实测夹位打架），
    // 只传原始坐标，量尺寸与贴边回弹全交给 ContextMenu（portal + 首帧测量）。
    setCardMenu({ card, x, y });
  }, []);
  const closeCardMenu = useCallback(() => setCardMenu(null), []);

  // —— 合集卡右键菜单（1.6.25）——
  const openSeriesMenu = useCallback((series: SeriesSummary, x: number, y: number) => {
    setSeriesMenu({ series, x, y });
  }, []);
  const closeSeriesMenu = useCallback(() => setSeriesMenu(null), []);

  /** 解散合集：可恢复性差（成员会散回主网格），给 3 秒二次确认。 */
  const seriesDissolveAtRef = useRef(0);
  const dissolveSeriesFromMenu = useCallback(
    async (series: SeriesSummary) => {
      const now = performance.now();
      if (now - seriesDissolveAtRef.current > 3000) {
        seriesDissolveAtRef.current = now;
        notify("再点一次「解散合集」确认（3 秒内）——成员会散回主网格", "info");
        return;
      }
      seriesDissolveAtRef.current = 0;
      try {
        await api.dissolveSeries(series.id);
        setSeriesList(await api.listSeries());
        setOpenSeries((current) => (current?.id === series.id ? null : current));
        notify(`已解散合集「${series.name}」，成员回到主网格`, "success");
      } catch (error) {
        notify(`解散失败：${String(error)}`, "error");
      }
    },
    [notify],
  );

  /** 右键「加入待看」：加入最新创建的目录（没有就引导去面板新建）。 */
  const addCardToQueue = useCallback(async (card: ArchiveCardData) => {
    const list = await api.listQueues();
    setQueues(list);
    const newest = list[0];
    if (!newest) {
      notify("还没有待看目录——先去「待看目录」面板「新建空目录」", "error");
      return;
    }
    const added = await api.addManyToQueue(newest.id, [card.id]);
    notify(
      added > 0
        ? `已把「${card.title}」加入「${newest.name}」`
        : "这本已经在目录里了",
      added > 0 ? "success" : "info",
    );
  }, [notify]);

  /** 右键「移入回收站」：可恢复操作，不做二次确认。 */
  const trashFromMenu = useCallback(async (card: ArchiveCardData) => {
    try {
      await api.deleteArchive(card.id);
      await refreshAfterTrashChange();
      notify(`「${card.title}」已移入回收站，可在侧栏「回收站」恢复`, "success");
    } catch (error) {
      notify(`移入回收站失败：${String(error)}`, "error");
    }
  }, [notify, refreshAfterTrashChange]);

  const cardPress = useCallback((card: ArchiveCardData, event: React.PointerEvent) => {
    if (event.button !== 2) { if (!selectionMode) startCardDrag(card, event); return; }
    cardWheel(event, {
      heart: () => toggleFavorite(card.id, !card.favorite),
      collect: () => setQuickEditCard(card),
      open: () => openReader(card),
      extra: () => addCardToQueue(card),
      trash: () => trashFromMenu(card),
    }, { heart: card.favorite ? "取消心仪" : "心仪", open: "阅读", extra: "加入待看" }, notify);
  }, [selectionMode, startCardDrag, toggleFavorite, openReader, addCardToQueue, trashFromMenu, notify]);

  const startRenameCollection = useCallback((collection: Collection) => {
    setRenamingCollectionId(collection.id);
    setRenameDraft(collection.name);
    setPendingDeleteCollectionId(null);
  }, []);

  const submitRenameCollection = useCallback(async () => {
    const name = renameDraft.trim();
    if (!name || renameBusy || renamingCollectionId === null) return;
    setRenameBusy(true);
    try {
      await api.renameCollection(renamingCollectionId, name);
      setCollections(await api.listCollections());
      setRenamingCollectionId(null);
      setRenameDraft("");
      notify("收藏夹已重命名", "success");
    } catch (error) {
      notify(`重命名失败：${String(error)}`, "error");
    } finally {
      setRenameBusy(false);
    }
  }, [notify, renameBusy, renameDraft, renamingCollectionId]);

  const removeCollection = useCallback(
    async (collection: Collection) => {
      if (pendingDeleteCollectionId !== collection.id) {
        setPendingDeleteCollectionId(collection.id);
        window.setTimeout(() => {
          setPendingDeleteCollectionId((current) =>
            current === collection.id ? null : current,
          );
        }, 3200);
        return;
      }

      setPendingDeleteCollectionId(null);
      // A11：先播 280ms 收缩动画，再真正删除（见 App.css .nav-row.is-removing）。
      setRemovingCollectionId(collection.id);
      try {
        await new Promise((resolve) => window.setTimeout(resolve, 280));
        await api.deleteCollection(collection.id);
        if (activeCollectionId === collection.id) setActiveCollectionId(null);
        setCollections(await api.listCollections());
        notify(`已把收藏夹「${collection.name}」移入回收站`, "success");
      } catch (error) {
        notify(`删除收藏夹失败：${String(error)}`, "error");
      } finally {
        setRemovingCollectionId(null);
      }
    },
    [activeCollectionId, notify, pendingDeleteCollectionId],
  );

  const moveCollection = useCallback(
    async (collectionId: number, delta: number) => {
      const index = collections.findIndex((item) => item.id === collectionId);
      const target = index + delta;
      if (index < 0 || target < 1 || target >= collections.length) return;

      const next = [...collections];
      const [moved] = next.splice(index, 1);
      next.splice(target, 0, moved);
      setCollections(next);

      try {
        await api.reorderCollections(next.map((item) => item.id));
      } catch (error) {
        setCollections(await api.listCollections());
        notify(`调整排序失败：${String(error)}`, "error");
      }
    },
    [collections, notify],
  );

  useEffect(() => {
    selectionAnchorRef.current = null;
    setSelectedIds([]);
  }, [
    activeCollectionId,
    activeTagIds,
    searchTerm,
    tagMode,
    ratingBuckets,
    readStatuses,
    missingOnly,
  ]);

  const activeCollection =
    collections.find((collection) => collection.id === activeCollectionId) ??
    null;
  const activeTags = tags.filter((tag) => activeTagIds.includes(tag.id));
  const filteredTagOptions = tags.filter((tag) =>
    tagMatchesKeyword(tag, tagQuery.trim().toLowerCase()),
  );
  const hasTagFilter = activeTagIds.length > 0;
  const hasRatingFilter = ratingBuckets.length > 0;
  const hasReadFilter = readStatuses.length > 0;
  const hasAdvancedFilter = hasRatingFilter || hasReadFilter || missingOnly;
  const hasFilter = hasTagFilter || hasAdvancedFilter;
  const filterCount =
    ratingBuckets.length + readStatuses.length + (missingOnly ? 1 : 0);
  const activeRatingBuckets = RATING_FILTER_OPTIONS.filter((option) =>
    ratingBuckets.includes(option.bucket),
  );
  const activeReadStatuses = READ_STATUS_OPTIONS.filter((option) =>
    readStatuses.includes(option.value),
  );

  const toggleRatingBucket = useCallback((bucket: number) => {
    setRatingBuckets((previous) =>
      previous.includes(bucket)
        ? previous.filter((value) => value !== bucket)
        : [...previous, bucket],
    );
  }, []);

  const toggleReadStatus = useCallback((status: ReadStatus) => {
    setReadStatuses((previous) =>
      previous.includes(status)
        ? previous.filter((value) => value !== status)
        : [...previous, status],
    );
  }, []);

  const clearAdvancedFilters = useCallback(() => {
    setRatingBuckets([]);
    setReadStatuses([]);
    setMissingOnly(false);
  }, []);

  const clearAllFilters = useCallback(() => {
    setActiveTagIds([]);
    clearAdvancedFilters();
  }, [clearAdvancedFilters]);

  const toggleTagFilter = useCallback(
    (tagId: number) => {
      if (!activeTagIds.includes(tagId)) {
        setActiveCollectionId(null);
      }
      setActiveTagIds((previous) =>
        previous.includes(tagId)
          ? previous.filter((id) => id !== tagId)
          : [...previous, tagId],
      );
    },
    [activeTagIds],
  );

  const browseTag = useCallback(
    (tagId: number) => {
      setTagFilterOpen(false);
      setActiveCollectionId(null);
      setActiveTagIds([tagId]);
      // 从标签中心跳过来时切回主页看筛选结果。
      onActivateTab?.("home");
    },
    [onActivateTab],
  );

  /** 库级动作桥：面板迁到标签后通过 context 取这三件事，不再层层传 props。 */
  const refreshLibrary = useCallback(async () => {
    await Promise.all([loadTags(), loadCollections()]);
    await loadPage(1, true, true);
    await onLibraryChanged();
  }, [loadTags, loadCollections, loadPage, onLibraryChanged]);

  // 1.3.2：外壳右键「刷新库列表」事件（所有页面右键都要有指向）。
  useEffect(() => {
    const onRefresh = () => void refreshLibrary();
    window.addEventListener("huaxia:refresh-library", onRefresh);
    return () => window.removeEventListener("huaxia:refresh-library", onRefresh);
  }, [refreshLibrary]);

  // 1.3.4：阅读器侧键返回 → 回主页并直接打开这本的详情（方便评分）。
  useEffect(() => {
    const onOpenDetail = (event: Event) => {
      const archiveId = Number((event as CustomEvent<number>).detail);
      if (!archiveId) return;
      const hit = items.find((item) => item.id === archiveId);
      if (hit) {
        detailTransition(hit);
        return;
      }
      void api
        .queryArchives({ archiveIds: [archiveId], pageSize: 1 })
        .then((page) => {
          const card = page.items.find((item) => item.id === archiveId) ?? page.items[0];
          if (card) detailTransition(card);
        })
        .catch(() => {});
    };
    window.addEventListener("huaxia:open-detail", onOpenDetail);
    return () => window.removeEventListener("huaxia:open-detail", onOpenDetail);
  }, [items]);

  const libraryActions = useMemo(
    () => ({ notify, refresh: refreshLibrary, browseTag }),
    [notify, refreshLibrary, browseTag],
  );

  // 启动页目标：只应用一次（指定收藏 / 标签 / 散图）。
  useEffect(() => {
    if (!startupTarget) return;
    if (startupTarget.kind === "collection" && startupTarget.id != null) {
      setActiveCollectionId(startupTarget.id);
    } else if (startupTarget.kind === "tag" && startupTarget.id != null) {
      setActiveTagIds([startupTarget.id]);
    } else if (startupTarget.kind === "loose") {
      setLooseView(true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 浏览器新页点画匣入口 → 在这里落筛选（新页在标签壳里，碰不到这些 state）。
  useEffect(() => {
    if (!navRequest) return;
    if (navRequest.kind === "home") {
      setActiveCollectionId(null);
      setActiveTagIds([]);
      setActiveQueue(null);
      setLooseView(false);
    } else if (navRequest.kind === "collection") {
      setActiveCollectionId(navRequest.id);
      setActiveQueue(null);
      setLooseView(false);
    } else if (navRequest.kind === "loose") {
      setLooseView(true);
    } else if (navRequest.kind === "recent") {
      // 先把其它筛选清干净，否则可能被残留的收藏夹/标签筛成空列表，
      // 看着就像「最近阅读不存在、只回了主页」。
      setActiveCollectionId(null);
      setActiveTagIds([]);
      setActiveQueue(null);
      setLooseView(false);
      setSort("last_read_at");
      setDirection("desc");
    } else if (navRequest.kind === "search") {
      // M6②：引擎右键「在画匣搜索标签」——清干净筛选 + 落搜索词。
      setActiveCollectionId(null);
      setActiveTagIds([]);
      setActiveQueue(null);
      setLooseView(false);
      setSearch(navRequest.text);
      setSearchTerm(navRequest.text);
    }
    onNavHandled?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navRequest]);

  const totalPages = Math.max(1, Math.ceil(total / pageSize));

  const groupedItems = useMemo(() => {
    if (groupBy === "none") {
      return [{ bucket: -1, items }];
    }
    const groups: { bucket: number; items: ArchiveCardData[] }[] = [];
    for (const item of items) {
      const bucket =
        groupBy === "rating" ? ratingBucket(item.rating) : item.groupBucket ?? 0;
      const last = groups[groups.length - 1];
      if (last && last.bucket === bucket) {
        last.items.push(item);
      } else {
        groups.push({ bucket, items: [item] });
      }
    }
    return groups;
  }, [groupBy, items]);

  // 队列视图里给卡片挂 ↑↓：首尾两端对应方向禁用（分组时取扁平序）。
  const queueEdgeIds = useMemo(() => {
    if (!activeQueue) return null;
    const ids = groupedItems.flatMap((group) =>
      group.items.map((card) => card.id),
    );
    return { first: ids[0], last: ids[ids.length - 1] };
  }, [activeQueue, groupedItems]);

  const overlayOpen =
    selected !== null ||
    readerCard !== null ||
    quickEditCard !== null ||
    tagFilterOpen ||
    filterOpen ||
    selectionMode ||
    importing ||
    importReport !== null ||
    dragActive;

  const goToPage = useCallback(
    (target: number) => {
      if (viewModeRef.current !== "pages" || loadingRef.current) return;
      const next = Math.min(
        Math.max(1, target),
        Math.max(1, totalPagesRef.current),
      );
      if (next === pageRef.current) return;
      void loadPage(next, true);
    },
    [loadPage],
  );

  useLayoutEffect(() => {
    if (viewMode !== "pages") return;
    contentRef.current?.scrollTo({ top: 0, behavior: motionIsOff() ? "auto" : "smooth" });
  }, [page, viewMode]);

  useEffect(() => {
    if (viewMode !== "pages") return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (overlayOpen || event.defaultPrevented) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
        return;
      }
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable ||
          target.closest("[role='dialog']"))
      ) {
        return;
      }

      let step = 0;
      if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
        step = -1;
      } else if (event.key === "ArrowRight" || event.key === "ArrowDown") {
        step = 1;
      } else {
        return;
      }

      event.preventDefault();
      goToPage(pageRef.current + step);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [goToPage, overlayOpen, viewMode]);

  useEffect(() => {
    const node = contentRef.current;
    if (!node) return;

    let accumulated = 0;
    let lastWheelAt = 0;
    let lastFlipAt = 0;

    const handleWheel = (event: WheelEvent) => {
      if (viewModeRef.current !== "pages" || totalPagesRef.current <= 1) return;
      if (event.ctrlKey || event.metaKey) return;
      if (
        event.target instanceof Element &&
        event.target.closest(
          "[role='dialog'], .filter-popover, .tag-filter-popover, .name-dialog",
        )
      ) {
        return;
      }

      const unit =
        event.deltaMode === 1
          ? 16
          : event.deltaMode === 2
            ? node.clientHeight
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

      if (!horizontal) {
        const atTop = node.scrollTop <= 0;
        const atBottom =
          node.scrollTop + node.clientHeight >= node.scrollHeight - 2;
        if (!(delta < 0 && atTop) && !(delta > 0 && atBottom)) {
          accumulated = 0;
          return;
        }
      }

      event.preventDefault();

      const now = performance.now();
      if (now - lastWheelAt > 200) accumulated = 0;
      lastWheelAt = now;
      if (now - lastFlipAt < 480) {
        accumulated = 0;
        return;
      }
      accumulated += delta;
      if (Math.abs(accumulated) < 32) return;

      const step = accumulated > 0 ? 1 : -1;
      accumulated = 0;
      lastFlipAt = now;
      goToPage(pageRef.current + step);
    };

    const shell = node.parentElement ?? node;
    shell.addEventListener("wheel", handleWheel, { passive: false });
    return () => shell.removeEventListener("wheel", handleWheel);
  }, [goToPage]);

  /*
    1.4.11（管理员点名「画集翻页自动加载被关停，不允许关停」）：
    以前这里在 totalPages<=1 或切回滚动模式时把 autoPaging 强制设成 false，
    于是「自动翻页」这个开关一旦被系统关掉就再也回不来——用户看到的是
    「自动加载被关停了」。现在只记住用户自己的选择，不替用户关：
    - 切到滚动模式时暂停计时（滚动模式没有页可翻），切回分页自动恢复；
    - 只有一页时也不清开关，等页数变多自然继续。
    真正的暂停只由用户点按钮触发。
  */
  const autoPagingPausedByMode = viewMode !== "pages" || totalPages <= 1;

  useEffect(() => {
    if (autoPagingPausedByMode) return;
    if (!autoPaging) return;
    if (overlayOpen) return;

    const timer = window.setInterval(() => {
      if (loadingRef.current) return;
      const current = pageRef.current;
      const next = current >= totalPagesRef.current ? 1 : current + 1;
      void loadPage(next, true);
    }, autoPageSeconds * 1000);

    return () => window.clearInterval(timer);
  }, [
    autoPageSeconds,
    autoPaging,
    autoPagingPausedByMode,
    loadPage,
    overlayOpen,
    page,
    totalPages,
    viewMode,
  ]);

  return (
    <LibraryActionsContext.Provider value={libraryActions}>
      {/*
        1.4.14：框选矩形。绝对定位铺在窗口上，pointer-events:none 不挡事件；
        拖动中只改它的 style（不 setState），松手隐藏。
      */}
      <div
        ref={marqueeRef}
        className={`marquee-box${marqueeActive ? " is-active" : ""}`}
        aria-hidden="true"
      />
      <div
        className={`app-shell${modeSwitching ? " hx-mode-switch" : ""}`}
        style={{
          display: activeKind === "home" ? "grid" : "none",
          /* 1.5.26：宽度走 CSS 变量，拖动时只改变量、不触发 React 重渲染。 */
          position: "relative",
          gridTemplateColumns: `var(--hx-sidebar-w, ${sidebarWidth}px) 6px minmax(0, 1fr)`,
        }}
      >
      <aside
        className={`sidebar${sidebarWidth < 120 ? " is-compact" : ""}`}
      >
        <div className="sidebar-brand">
          {/*
            1.4.0：左上角主按钮 = 双形态开关。
            画匣形态（默认）显示画廊与传统数据；点一下切到影匣形态（视频预览），
            再点循环回来。图标本身跟着形态换，标题也跟着换——但位置、尺寸、
            点击热区完全一致，切形态时导航条不跳。
          */}
          <button
            type="button"
            className={`brand-mark brand-switch${videoMode ? " is-video" : ""}${
              flipping ? " is-flipping" : ""
            }`}
            style={{ ["--flip-turns" as string]: flipTurns } as React.CSSProperties}
            onClick={toggleMode}
            onAnimationEnd={() => setFlipping(false)}
            title={
              videoMode
                ? "当前：影匣形态（视频预览）· 点一下回到画匣"
                : "当前：画匣形态（画廊）· 点一下切到影匣"
            }
            aria-label={videoMode ? "切回画匣形态" : "切到影匣形态"}
          >
            {videoMode ? <FilmIcon /> : <LogoIcon />}
          </button>
          <div>
            <strong>{videoMode ? "影匣" : "画匣"}</strong>
            <span>{videoMode ? "视频预览" : "本地画廊"}</span>
          </div>
        </div>

        {/*
          1.4.11：影匣形态下这张卡片显示**影匣库**（Supervideo），
          不再显示画匣的 BENZI——以前切到影匣，顶上还写着画匣库名和画集数，
          跟下面列的视频对不上。
        */}
        <section
          className="library-card is-compact"
          title={
            videoMode
              ? `影匣库\n${videoRoot || "未连接"}`
              : `${library.libraryName ?? "未命名库"}\n${library.libraryPath ?? ""}`
          }
        >
          <div className="library-line">
            <strong>
              {videoMode
                ? videoRoot
                  ? videoRoot.split(/[\\/]/).filter(Boolean).pop() || "影匣库"
                  : "影匣库"
                : (library.libraryName ?? "未命名库")}
            </strong>
            <span>
              {videoMode
                ? `${videoTotal} 个视频`
                : `${library.archiveCount} 个 · ${formatBytes(library.totalSize)}`}
            </span>
          </div>
          {videoMode && videoError ? (
            <div className="missing-chip">
              <AlertIcon width={12} height={12} />
              影匣库没连上
            </div>
          ) : null}
          {!videoMode && library.missingCount > 0 && (
            <div className="missing-chip">
              <AlertIcon width={12} height={12} />
              {library.missingCount} 个文件缺失
            </div>
          )}
        </section>

        <nav className="sidebar-nav" ref={sidebarNavRef} aria-label={videoMode ? "影匣导航" : "画廊导航"}>
          <span
            className={`nav-active-indicator${navIndicator.visible ? "" : " is-hidden"}`}
            style={{
            transform: `translateY(${navIndicator.top}px)`,
            height: navIndicator.height,
          }}
            aria-hidden="true"
          />
          {/*
            1.4.1：影匣形态的独立导航。
            位置与画匣导航完全一致（同一个 nav 容器、同样的 nav-item 结构），
            只有名字和功能不同——管理员要求「视觉元素的位置要一致」。
          */}
          {videoMode ? (
            <>
              <button
                type="button"
                className={`nav-item${videoCollection === 0 ? " is-active" : ""}`}
                onClick={() => setVideoCollection(0)}
                title="影匣全部视频"
              >
                <FilmIcon />
                <span className="nav-label">全部视频</span>
              </button>

              {/* 1.4.11（管理员点名「影匣缺少链接下载按钮，画匣同源」）：
                  影匣导航以前没有下载入口。这里补上，点开的是同一个下载页
                  （onOpenTab("net")），下完按分类进影匣。 */}
              <button
                type="button"
                className="nav-item"
                onClick={() => onOpenTab?.("net")}
                title="贴作品页链接，下载整本并入库（与画匣同一个下载器）"
              >
                <DownloadIcon />
                <span className="nav-label">链接下载</span>
              </button>

              <button
                type="button"
                className="nav-item nav-group-toggle"
                data-flyout-trigger="video"
                onClick={() => setVideoCollectionsCollapsed((v) => !v)}
                onContextMenu={(event) => {
                  // 1.4.16：右键弹浮层（与画匣收藏夹同一套语义）。
                  event.preventDefault();
                  event.stopPropagation();
                  measureAnchor(event.currentTarget);
                  setVideoCollectionsFlyout((open) => !open);
                }}
                aria-expanded={!videoCollectionsCollapsed}
                title={
                  videoCollectionsCollapsed
                    ? "展开影匣收藏夹（右键：快速跳转）"
                    : "折叠影匣收藏夹（右键：快速跳转）"
                }
              >
                <FolderIcon />
                <span className={`nav-caret${videoCollectionsCollapsed ? "" : " is-open"}`}>▸</span>
                <span className="nav-label">影匣收藏夹</span>
                <span className="nav-count">
                  <span className="count-roll" key={videoFavorites.length}>
                    {videoFavorites.length}
                  </span>
                </span>
              </button>

              <div
                className={`nav-collection-list${
                  videoCollectionsCollapsed
                    ? " is-collapsed"
                    : ""
                }`}
                aria-hidden={videoCollectionsCollapsed}
              >
                {videoFavorites.length === 0 ? (
                  <p className="nav-empty-hint">影匣库没连上，或还没有收藏夹</p>
                ) : (
                  videoFavorites.map((entry) => (
                    <div
                      className={`nav-row${videoCollection === entry.id ? " is-active" : ""}`}
                      key={entry.id}
                    >
                      <button
                        type="button"
                        className={`nav-item${videoCollection === entry.id ? " is-active" : ""}`}
                        onClick={() => setVideoCollection(entry.id)}
                        data-drop-action="collection"
                        data-drop-id={entry.id}
                        data-drop-label={entry.name}
                        title={`${entry.group ? `${entry.group} / ` : ""}${entry.name}（${entry.count}）`}
                      >
                        <CollectionGlyph icon="heart" color={undefined} size={18} />
                        <span className="nav-label">{entry.name}</span>
                        <span className="nav-count">
                          <span className="count-roll" key={entry.count}>
                            {entry.count}
                          </span>
                        </span>
                      </button>
                    </div>
                  ))
                )}
              </div>

              {/*
                1.4.16（管理员点名「影匣收藏夹里有 1、10、1400-1599、2…9 等收藏夹，
                这些收藏夹不属于收藏，是文件管理，应创建文件管理并导入这些文件夹，
                反应数据库真实物理格式和地址」）：

                实测 vault.db：这些是 `kind='auto'` 的集合，由影匣按磁盘目录自动
                生成，name 就是目录名（1/2/…/10/1400-1599），对应真实路径
                `F:\Hthings\Supervideo\<目录名>`。真正的收藏夹是 system/custom。
                所以这里单独开一组「文件管理」，按物理目录列，点进去就是那个文件夹
                里的视频——和「收藏」彻底分开。
              */}
              <button
                type="button"
                className="nav-item nav-group-toggle"
                onClick={() => setVideoFoldersCollapsed((v) => !v)}
                aria-expanded={!videoFoldersCollapsed}
                title={
                  videoFoldersCollapsed
                    ? "展开文件管理（影匣库的物理目录）"
                    : "折叠文件管理（影匣库的物理目录）"
                }
              >
                <FolderIcon />
                <span className={`nav-caret${videoFoldersCollapsed ? "" : " is-open"}`}>▸</span>
                <span className="nav-label">文件管理</span>
                <span className="nav-count">
                  <span className="count-roll" key={videoFolders.length}>
                    {videoFolders.length}
                  </span>
                </span>
              </button>

              <div
                className={`nav-collection-list${videoFoldersCollapsed ? " is-collapsed" : ""}`}
                aria-hidden={videoFoldersCollapsed}
              >
                {videoFolders.length === 0 ? (
                  <p className="nav-empty-hint">影匣库里没有按目录归档的视频</p>
                ) : (
                  videoFolders.map((entry) => (
                    <div
                      className={`nav-row${videoCollection === entry.id ? " is-active" : ""}`}
                      key={entry.id}
                    >
                      <button
                        type="button"
                        className={`nav-item${videoCollection === entry.id ? " is-active" : ""}`}
                        onClick={() => setVideoCollection(entry.id)}
                        data-drop-action="collection"
                        data-drop-id={entry.id}
                        data-drop-label={entry.name}
                        title={`${entry.path || entry.name}\n${entry.count} 个视频`}
                      >
                        <FolderIcon width={16} height={16} />
                        <span className="nav-label">{entry.name}</span>
                        <span className="nav-count">
                          <span className="count-roll" key={entry.count}>
                            {entry.count}
                          </span>
                        </span>
                      </button>
                    </div>
                  ))
                )}
              </div>

              <div className="nav-divider" aria-hidden="true" />

              {/* 1.4.3：影匣形态补齐与画匣同源的三项。
                  管理员点名：tag 管理中心（与画匣同源）、待看目录（影匣独立）、
                  设置（全局同源）。位置与画匣导航完全一致。 */}
              <button
                type="button"
                className="nav-item nav-item-tags"
                onClick={() => onOpenTab?.("tags")}
                title="管理标签、搜索标签（与画匣同源）"
              >
                <TagIcon width={16} height={16} />
                <span className="nav-label">标签中心</span>
                <span className="nav-count">
                  <span className="count-roll" key={tags.length}>
                    {tags.length}
                  </span>
                </span>
              </button>

              <button
                type="button"
                className="nav-item"
                onClick={() => setVideoQueueOpen(true)}
                title="影匣独立的待看目录：随机挑一批视频排队看"
              >
                <BookIcon width={16} height={16} />
                <span className="nav-label">待看目录</span>
              </button>

              {/* 1.4.17：影匣回收站（与画匣同源，只读影匣库的 trashed=1）。 */}
              <button
                type="button"
                className="nav-item"
                onClick={() => setVideoTrashOpen(true)}
                data-drop-action="trash"
                data-drop-label="影匣回收站"
                title="影匣回收站：查看已删除的视频（恢复与彻底删除由影匣负责）"
              >
                <TrashIcon width={16} height={16} />
                <span className="nav-label">回收站</span>
              </button>

              <div className="nav-divider" aria-hidden="true" />

              <button
                type="button"
                className="nav-item"
                onClick={() => setVideoRefreshToken((v) => v + 1)}
                title="重新读取影匣库（外接盘唤醒后点这个）"
              >
                <RefreshIcon width={16} height={16} />
                <span className="nav-label">刷新影匣</span>
              </button>

              <button
                type="button"
                className="nav-item"
                onClick={() => onOpenTab?.("settings")}
                title="统一设置（全局同源，含浏览器内部设置）"
              >
                <GearIcon width={16} height={16} />
                <span className="nav-label">设置</span>
              </button>
            </>
          ) : (
          <>
          <button
            type="button"
            className={`nav-item${
              activeCollectionId === null && !activeQueue ? " is-active" : ""
            }`}
            onClick={() => {
              setLooseView(false);
              setActiveCollectionId(null);
              clearActiveQueue();
            }}
            title="全部画集"
          >
            <BookIcon />
            <span className="nav-label">全部画集</span>
            <span className="nav-count">
              <span className="count-roll" key={library.archiveCount}>
                {library.archiveCount}
              </span>
            </span>
          </button>

          <button
            type="button"
            className="nav-item"
            onClick={() => onOpenTab?.("net")}
            title="贴作品页链接，下载整本并入库"
          >
            <DownloadIcon />
            <span className="nav-label">链接下载</span>
          </button>

          {/*
            1.4.3（管理员点名）：删掉这里的「视频库」入口。
            最上面的影匣/画匣主按钮已经能切到影匣形态，这里再放一个是多余的。
          */}

          <button
            type="button"
            className="nav-item nav-group-toggle"
            data-flyout-trigger="collections"
            onClick={toggleCollectionsCollapsed}
            onContextMenu={(event) => {
              /*
                1.4.16（管理员澄清）：浮层是「右键菜单」的形态，不是左键行为。
                左键 = 折叠/展开导航条里的收藏夹子项（宽窄都一样）；
                右键 = 弹出收藏夹浮层（快速跳转，不用先展开列表）。
              */
              event.preventDefault();
              event.stopPropagation();
              measureAnchor(event.currentTarget);
              setCollectionsFlyout((open) => !open);
            }}
            aria-expanded={!collectionsCollapsed}
            title={
              collectionsCollapsed
                ? "展开收藏夹列表（右键：快速跳转）"
                : "折叠收藏夹列表（右键：快速跳转）"
            }
          >
            {/* 管理员 2026-11-28：折叠按钮要有自己的图标——紧凑模式只留图标时
                它才可见可点（以前 compact 下 caret/文字/计数全隐藏 = 空白框）。 */}
            <FolderIcon />
            <span className={`nav-caret${collectionsCollapsed ? "" : " is-open"}`}>▸</span>
            <span className="nav-label">收藏夹</span>
            <span className="nav-count">
              <span className="count-roll" key={collections.length}>
                {collections.length}
              </span>
            </span>
          </button>

          <div
            className={`nav-collection-list${
              collectionsCollapsed
                ? " is-collapsed"
                : ""
            }`}
            aria-hidden={collectionsCollapsed}
          >
            {collections.map((collection, index) => {
            const isRenaming = renamingCollectionId === collection.id;
            if (isRenaming) {
              return (
                <form
                  key={collection.id}
                  className="nav-create"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submitRenameCollection();
                  }}
                >
                  <input
                    autoFocus
                    value={renameDraft}
                    disabled={renameBusy}
                    placeholder="新的收藏夹名称"
                    onChange={(event) => setRenameDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        setRenamingCollectionId(null);
                        setRenameDraft("");
                      }
                    }}
                  />
                  <button
                    type="submit"
                    className="btn btn-primary btn-compact"
                    disabled={renameBusy || !renameDraft.trim()}
                  >
                    保存
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet btn-compact"
                    onClick={() => {
                      setRenamingCollectionId(null);
                      setRenameDraft("");
                    }}
                  >
                    取消
                  </button>
                </form>
              );
            }

            const isActive = activeCollectionId === collection.id;
            // 默认收藏夹在界面上统一叫「默认收藏」（库里的名字不动，避免动用户数据）。
            const displayName = collection.isDefault ? "默认收藏" : collection.name;
            const confirmingDelete =
              pendingDeleteCollectionId === collection.id;
            return (
              <div
                className={`nav-row${isActive ? " is-active" : ""}${
                  removingCollectionId === collection.id ? " is-removing" : ""
                }`}
                key={collection.id}
                data-drop-action="collection"
                data-drop-id={collection.id}
                data-drop-label={displayName}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  setCollectionMenu({
                    collection,
                    x: event.clientX,
                    y: event.clientY,
                  });
                }}
              >
                <button
                  type="button"
                  className={`nav-item${isActive ? " is-active" : ""}`}
                  title={displayName}
                  onClick={() => {
                    setLooseView(false);
                    setActiveCollectionId(collection.id);
                  }}
                >
                  {/* 1.6.0：颜色直接上到图标描边，不再挂右下角色点。 */}
                  <CollectionGlyph
                    icon={collection.icon ?? "heart"}
                    color={collection.color}
                    size={18}
                  />
                  <span className="nav-label">{displayName}</span>
                  <span className="nav-count">
                    <span className="count-roll" key={collection.count}>
                      {collection.count}
                    </span>
                  </span>
                </button>
                <div className="nav-row-actions">
                  <button
                    type="button"
                    className="nav-mini"
                    onClick={(event) => {
                      event.stopPropagation();
                      setStyleEditing({
                        id: collection.id,
                        x: event.clientX,
                        y: event.clientY,
                      });
                    }}
                    title="自定义图标与颜色"
                    aria-label={`自定义 ${collection.name} 的图标`}
                  >
                    <CollectionGlyph
                      icon={collection.icon ?? "heart"}
                      color={collection.color}
                      size={12}
                    />
                  </button>
                  <button
                    type="button"
                    className="nav-mini"
                    disabled={index <= 1}
                    onClick={() => void moveCollection(collection.id, -1)}
                    title="上移收藏夹"
                    aria-label={`上移 ${collection.name}`}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="nav-mini"
                    disabled={index >= collections.length - 1}
                    onClick={() => void moveCollection(collection.id, 1)}
                    title="下移收藏夹"
                    aria-label={`下移 ${collection.name}`}
                  >
                    ↓
                  </button>
                  <button
                    type="button"
                    className="nav-mini"
                    onClick={() => startRenameCollection(collection)}
                    title="重命名收藏夹"
                    aria-label={`重命名 ${collection.name}`}
                  >
                    改
                  </button>
                  <button
                    type="button"
                    className={`nav-mini${confirmingDelete ? " is-danger" : ""}`}
                    disabled={collection.isDefault}
                    onClick={() => void removeCollection(collection)}
                    title={
                      collection.isDefault
                        ? "默认收藏夹不可删除"
                        : confirmingDelete
                          ? "再次点击确认删除"
                          : "删除收藏夹"
                    }
                    aria-label={`删除 ${collection.name}`}
                  >
                    {confirmingDelete ? "确认" : "删"}
                  </button>
                </div>
              </div>
            );
            })}

            {/* 散图收藏夹并入收藏夹组（管理员 2026-11-26：取消分栏，都折叠进收藏夹） */}
          <div className={`nav-row${looseView ? " is-active" : ""}`}>
            <button
              type="button"
              className={`nav-item${looseView ? " is-active" : ""}`}
              onClick={() => { setLooseEntryId(null); setLooseView((open) => !open); }}
              title="散图收藏夹：单图多区收藏，文件夹形式只记引用"
            >
              {/* 1.4.3：散图收藏夹用「相框」图标，和普通收藏夹的爱心区分开。 */}
              <CollectionGlyph icon="image" size={16} />
              <span className="nav-label">散图收藏夹</span>
            </button>
          </div>

          {/* 1.4.1（管理员点名）：新建收藏夹挪到列表末尾。
              以前它挂在 nav 最底部、在回收站下面，离收藏夹列表隔着一整段，
              新建完还得往上找——现在紧跟最后一个收藏夹，位置符合直觉。 */}
          <button
            type="button"
            className="nav-item nav-item-add"
            onClick={() => setCollectionCreateIntent("browse")}
            title="新建收藏夹"
          >
            <PlusIcon width={15} height={15} />
            <span className="nav-label">新建收藏夹</span>
          </button>
          </div>

          <div className="nav-divider" aria-hidden="true" />

          <button
            type="button"
            className="nav-item nav-item-tags"
            onClick={() => {
              setLooseView(false);
              onOpenTab?.("tags");
            }}
            title="管理标签、搜索标签、生成标签导图"
            data-drop-action="taganalyze"
            data-drop-label="标签分析"
          >
            <TagIcon width={16} height={16} />
            <span className="nav-label">标签中心</span>
            <span className="nav-count">
              <span className="count-roll" key={tags.length}>
                {tags.length}
              </span>
            </span>
          </button>

          <button
            type="button"
            className="nav-item"
            onClick={() => {
              setLooseView(false);
              setQueuePanelOpen(true);
            }}
            title="随机挑一批画集排队看，带进度"
          >
            <BookIcon width={16} height={16} />
            <span className="nav-label">待看目录</span>
          </button>

          <div className="nav-divider" aria-hidden="true" />

          <button
            type="button"
            className="nav-item"
            onClick={() => void refreshLibrary()}
            title="刷新画廊：重新扫描库里的画集（检查新版本请到 设置 → 通用）"
          >
            <RefreshIcon width={16} height={16} />
            <span className="nav-label">刷新画廊</span>
          </button>

          <button
            type="button"
            className="nav-item"
            onClick={() => onOpenTab?.("settings")}
            title="统一设置：视图 / 快捷键 / 存储 / 各面板入口"
          >
            <GearIcon width={16} height={16} />
            <span className="nav-label">设置</span>
          </button>

          {activeQueue && (
            <div className="nav-row is-active">
              <button
                type="button"
                className="nav-item is-active"
                onClick={() => setQueuePanelOpen(true)}
                title={`${activeQueue.name}：${activeQueue.finished}/${activeQueue.count} 已读完`}
              >
                <BookIcon width={16} height={16} />
                <span className="nav-label">{activeQueue.name}</span>
                <span className="nav-count">
                  <span
                    className="count-roll"
                    key={`${activeQueue.finished}/${activeQueue.count}`}
                  >
                    {activeQueue.finished}/{activeQueue.count}
                  </span>
                </span>
              </button>
              <div className="nav-row-actions">
                <button
                  type="button"
                  className="nav-mini"
                  onClick={clearActiveQueue}
                  title="退出待看目录"
                  aria-label="退出待看目录"
                >
                  ×
                </button>
              </div>
            </div>
          )}

          <button
            type="button"
            className="nav-item"
            onClick={() => onOpenTab?.("trash")}
            title="恢复或清理画集、收藏夹、标签与散图"
            data-drop-action="trash"
            data-drop-label="回收站"
            data-loose-drop="trash" data-hint="松开移入回收站 · 可恢复，保留原图"
          >
            <TrashIcon width={16} height={16} />
            <span className="nav-label">回收站</span>
          </button>
          </>
          )}
        </nav>



        <div className="sidebar-footer">
          <span className="footer-dot" />
          <button
            type="button"
            className="footer-version"
            onClick={onVersionClick}
            title="版本号"
          >
            {appVersion ? `v${appVersion}` : "画匣"}
          </button>
          {" · ZIP/CBZ/7Z/RAR · 完全离线"}
        </div>
      </aside>

      {/* 1.4.11：侧栏收窄时的收藏夹浮层。贴着按钮右侧展开，侧栏宽度不动。 */}
      {collectionsFlyout && flyoutAnchor ? (
        <NavFlyout
          anchor={flyoutAnchor}
          title="收藏夹"
          emptyHint="还没有收藏夹"
          items={collections.map((collection) => ({
            id: collection.id,
            label: collection.isDefault ? "默认收藏" : collection.name,
            count: collection.count,
            active: activeCollectionId === collection.id,
          }))}
          onPick={(id) => {
            setLooseView(false);
            setActiveCollectionId(id);
          }}
          onClose={() => setCollectionsFlyout(false)}
        />
      ) : null}

      {videoCollectionsFlyout && flyoutAnchor ? (
        <NavFlyout
          anchor={flyoutAnchor}
          title="影匣收藏夹"
          emptyHint="影匣库没连上，或还没有收藏夹"
          items={videoCollections.map((entry) => ({
            id: entry.id,
            label: entry.name,
            count: entry.count,
            hint: entry.group || undefined,
            active: videoCollection === entry.id,
          }))}
          onPick={(id) => setVideoCollection(id)}
          onClose={() => setVideoCollectionsFlyout(false)}
        />
      ) : null}

      {!videoMode && !looseView && !selectionMode && (
        <nav aria-label="大类书签" className="hx-jumps" style={{ left: `var(--hx-sidebar-w, ${sidebarWidth}px)` }}>
          {(["图集", "合集", "散集"] as const).map((name, i) => (
            <button key={name} disabled={i === 0 ? !looseCollections.length : i === 1 ? !seriesList.length : false}
              onClick={() => {
                [setLooseSetCollapsed, setSeriesCollapsed, setLooseCollapsed][i](false);
                requestAnimationFrame(() => {
                  const section = contentRef.current?.querySelector(`.series-strip[aria-label="${name}"]`) ?? (i === 2 ? gridRef.current : null);
                  section?.scrollIntoView({ block: "start", behavior: motionIsOff() ? "auto" : "smooth" });
                });
              }}>{name}</button>
          ))}
        </nav>
      )}
      <Splitter
        label="侧栏"
        value={sidebarWidth}
        min={62}
        max={420}
        onChange={(next) => setSidebarWidth(next)}
        /* 拖动中只写 CSS 变量：整棵 LibraryView 不重渲染（原来每 move 一次就重渲染）。 */
        onPreview={(next) =>
          document.documentElement.style.setProperty("--hx-sidebar-w", `${next}px`)
        }
        onReset={resetSidebarWidth}
        onToggle={undefined}
      />

      <main
        className={`main-panel${modeSwitching ? " is-mode-switching" : ""}`}
        onClick={(event) => {
          // 1.4.0：影匣形态下主内容区是视频库，画廊的选区逻辑不参与。
          if (videoMode) return;
          // 1.4.21：刚框选/刚拖拽完，浏览器补发的 click 不算「点空白区」。
          if (performance.now() - suppressBlankClickRef.current < 300) return;
          // M4：点画廊空白区 = 清空选择（对齐资源管理器）。
          // 卡片、按钮、工具条各有自己的点击处理，别在这里把选区清掉。
          if (!selectionMode) return;
          const target = event.target as HTMLElement;
          if (
            target.closest(
              ".archive-card, button, input, select, textarea, a, [role='dialog'], .modal-backdrop, .selection-bar",
            )
          ) {
            return;
          }
          exitSelection();
        }}
        onContextMenu={(event) => {
          // 卡片自己的右键菜单已经 preventDefault，这里只管空白处。
          if (event.defaultPrevented) return;
          const target = event.target as HTMLElement;
          if (
            target.closest(
              ".archive-card, button, input, select, textarea, a, .modal-backdrop",
            )
          ) {
            return;
          }
          event.preventDefault();
          setBgMenu({ x: event.clientX, y: event.clientY });
        }}
      >
        {looseView && !videoMode && activeKind === "home" && <LoosePanel variant="page" onNotify={notify} initialCollectionId={looseEntryId} />}
        {/*
          1.4.4（管理员点名「来回按就会卡住白屏」）：
          以前切形态是三元表达式，切走就把 VideoLibraryView 整个卸载，
          切回来重新挂载 → 重新拉数据 → 白屏一下。
          现在视频库常驻 DOM，只用 CSS 隐藏；画廊那半边仍是三元（它本来就常驻，
          由 activeKind 控制显隐）。切回来视频库是热的，不白屏。
        */}
        <div
          style={{
            display: videoMode ? "block" : "none",
            position: "absolute",
            inset: 0,
          }}
        >
          <VideoLibraryView
            active={videoMode && activeKind === "home"}
            collection={videoCollection}
            onCollectionChange={setVideoCollection}
            refreshToken={videoRefreshToken}
            onOpenDownload={() => onOpenTab?.("net")}
            onNotify={notify}
          />
        </div>
        {!videoMode && (
        <>
        {/*
          1.4.11（管理员点名「上方导航条占幅巨大，全部画集/多选/标签/筛选/
          分组/排序等按钮全部收窄，信息重排，不要留空，节省空间」）：

          以前顶栏是 flex-wrap 的两块：左边标题块（eyebrow + h1 + meta +
          收藏夹操作），右边工具条（历史/搜索/多选/标签/筛选/分组/排序/
          升降序/滚动分页/每页/自动翻页/间隔）。窗口一窄就折成三四行，
          每行都留大片空白，画廊被挤到只剩一条。

          现在重排成**一行**：
          - 标题压成单行（eyebrow 砍掉，meta 并进标题后面）；
          - 工具条全部用紧凑尺寸，分组/排序/每页的「标签文字」收进 select
            的 title，不再各占一个 span；
          - 自动翻页/间隔只在分页模式下出现，且并进同一个 segmented；
          - 放不下时横向滚动而不是折行——高度恒定，画廊不再被顶下去。
        */}
        <header className="topbar is-dense" {...dragRegionProps()}>
          <div className="topbar-title">
            <h1>
              {searchTerm
                ? `搜索“${searchTerm}”`
                : hasAdvancedFilter
                  ? "筛选结果"
                  : hasTagFilter
                    ? activeTags
                        .map((tag) => `#${tag.translatedName || tag.name}`)
                        .join(" ")
                    : (activeCollection
                        ? activeCollection.isDefault
                          ? "默认收藏"
                          : activeCollection.name
                        : "全部画集")}
            </h1>
            <span className="title-meta">
              {total} 个画集
              {groupBy === "rating"
                ? " · 按评分分组"
                : groupBy === "tag"
                  ? " · 按标签分组"
                  : groupBy === "collection"
                    ? " · 按收藏夹分组"
                    : ""}
              {activeCollection || hasFilter || searchTerm
                ? ""
                : ` · ${formatBytes(library.totalSize)}`}
            </span>
            {activeCollection && (
              <div className="collection-page-actions">
                <button
                  type="button"
                  className="btn btn-ghost btn-compact"
                  onClick={() => setCollectionCreateIntent("browse")}
                  title="新建收藏夹并自定义名称"
                >
                  <PlusIcon width={13} height={13} />
                  新建收藏夹
                </button>
              </div>
            )}
          </div>

          <div className={`topbar-tools${toolsCompact ? " is-compact" : ""}${toolsExpanded ? " is-expanded" : ""}`} ref={toolsRef}>
            {scanning && (
              <span className="status-chip">
                <span className="spinner" />
                同步中
              </span>
            )}

            <div className="history-nav" role="group" aria-label="浏览历史">
              <button
                type="button"
                className="icon-button"
                onClick={goBack}
                disabled={!canGoBack}
                title="后退（鼠标侧键）"
                aria-label="后退"
              >
                <ChevronLeftIcon width={16} height={16} />
              </button>
              <button
                type="button"
                className="icon-button"
                onClick={goForward}
                disabled={!canGoForward}
                title="前进（鼠标侧键）"
                aria-label="前进"
              >
                <ChevronRightIcon width={16} height={16} />
              </button>
            </div>

            {/*
              1.5.0：工具条原来 10 个控件一字排开，没有分组，
              眼睛要在「后退/前进/搜索/多选/标签/筛选/分组/排序/升降/视图/每页」
              之间逐个辨认才能找到想要的那个。
              插入分隔线后分成 5 簇：导航 | 搜索 | 选择 | 筛选 | 视图。
              纯视觉元素，对读屏隐藏。
            */}
            <span className="toolbar-sep" aria-hidden="true" />

            <div className="search-field">
              <SearchIcon width={14} height={14} />
              <input
                type="search"
                value={search}
                placeholder="搜索标题 / 文件名 / 备注"
                aria-label="搜索画集"
                onChange={(event) => setSearch(event.target.value)}
              />
              {search && (
                <button
                  type="button"
                  className="search-clear"
                  onClick={() => setSearch("")}
                  aria-label="清空搜索"
                >
                  <CloseIcon width={12} height={12} />
                </button>
              )}
            </div>

            <span className="toolbar-sep" aria-hidden="true" />

            <button
              type="button"
              className={`btn btn-ghost btn-compact${
                selectionMode ? " is-filtering" : ""
              }`}
              onClick={() =>
                selectionMode ? exitSelection() : setSelectionMode(true)
              }
              title="多选画集后批量加入收藏夹（Ctrl+A 全选 · Ctrl+点击多选 · Shift+点击连选）"
              data-hint="select"
            >
              <CheckIcon width={14} height={14} />
              {selectionMode ? `已选 ${selectedIds.length}` : "多选"}
            </button>

            <span className="toolbar-sep" aria-hidden="true" />

            <div className="tag-filter-wrap" ref={tagFilterRef}>
              <button
                type="button"
                className={`btn btn-ghost btn-compact${
                  hasTagFilter ? " is-filtering" : ""
                }`}
                onClick={() => {
                  setFilterOpen(false);
                  setTagFilterOpen((current) => !current);
                }}
                title="标签筛选：AND 同时含 / OR 任一 / 排除；不选标签则不筛选"
                data-hint="tag"
              >
                <TagIcon width={15} height={15} />
                标签
                {hasTagFilter && (
                  <span className="filter-count">{activeTagIds.length}</span>
                )}
              </button>

              {tagFilterOpen && (
                <div
                  className="tag-filter-popover is-fixed"
                  style={
                    tagPanelPos
                      ? { left: tagPanelPos.left, top: tagPanelPos.top }
                      : { visibility: "hidden" }
                  }
                >
                  <div className="tag-filter-search">
                    <SearchIcon width={14} height={14} />
                    <input
                      autoFocus
                      value={tagQuery}
                      placeholder="搜索标签或中文译名"
                      onChange={(event) => setTagQuery(event.target.value)}
                    />
                  </div>
                  <div className="tag-filter-list">
                    {filteredTagOptions.length === 0 ? (
                      <p className="tag-filter-empty">没有匹配的标签</p>
                    ) : (
                      filteredTagOptions.map((tag) => {
                        const active = activeTagIds.includes(tag.id);
                        return (
                          <button
                            key={tag.id}
                            type="button"
                            className={`tag-filter-option${
                              active ? " is-active" : ""
                            }`}
                            onClick={() => toggleTagFilter(tag.id)}
                            disabled={tag.count === 0 && !active}
                            title={
                              tag.count === 0
                                ? "这个标签还没有被使用"
                                : `${tag.count} 个画集`
                            }
                          >
                            <span className="collection-check">
                              {active && <CheckIcon width={12} height={12} />}
                            </span>
                            <span className="tag-filter-name">
                              {tag.translatedName || tag.name}
                              {tag.translatedName &&
                                tag.translatedName !== tag.name && (
                                  <small>{tag.name}</small>
                                )}
                            </span>
                            <span className="tag-filter-count">
                              {tag.count}
                            </span>
                          </button>
                        );
                      })
                    )}
                  </div>
                  <div className="tag-filter-mode">
                    <span>匹配方式</span>
                    <div className="segmented segmented-mini">
                      <button
                        type="button"
                        className={tagMode === "and" ? "is-active" : ""}
                        onClick={() => setTagMode("and")}
                        title="AND：画集必须同时包含所有选中标签"
                      >
                        AND 同时含
                      </button>
                      <button
                        type="button"
                        className={tagMode === "or" ? "is-active" : ""}
                        onClick={() => setTagMode("or")}
                        title="OR：画集包含任意一个选中标签即可"
                      >
                        OR 任一
                      </button>
                      <button
                        type="button"
                        className={tagMode === "exclude" ? "is-active" : ""}
                        onClick={() => setTagMode("exclude")}
                        title="排除：隐藏包含选中标签的画集"
                      >
                        排除
                      </button>
                    </div>
                  </div>
                  <div className="tag-filter-guide">
                    <p>
                      <strong>空</strong>
                      <span>一个标签都不选，不按标签筛选</span>
                    </p>
                    <p>
                      <strong>AND</strong>
                      <span>同时含：每一枚已选标签都必须存在</span>
                    </p>
                    <p>
                      <strong>OR</strong>
                      <span>任一：包含任意一枚已选标签即可</span>
                    </p>
                    <p>
                      <strong>排除</strong>
                      <span>隐藏包含任意一枚已选标签的画集</span>
                    </p>
                  </div>
                  <div className="tag-filter-foot">
                    <span>
                      {tags.length} 个标签 ·{" "}
                      {tagMode === "and"
                        ? "多选为同时包含"
                        : tagMode === "or"
                          ? "多选为任一匹配"
                          : "多选为排除这些标签"}
                    </span>
                    <button
                      type="button"
                      className="btn btn-quiet btn-compact"
                      onClick={() => setActiveTagIds([])}
                      disabled={!hasTagFilter}
                    >
                      清除
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="tag-filter-wrap" ref={filterRef}>
              <button
                type="button"
                className={`btn btn-ghost btn-compact${
                  hasAdvancedFilter ? " is-filtering" : ""
                }`}
                onClick={() => {
                  setTagFilterOpen(false);
                  setFilterOpen((current) => !current);
                }}
                title="组合筛选：评分范围、阅读状态、缺失文件，可与标签、收藏夹和搜索叠加"
              >
                <FilterIcon width={15} height={15} />
                筛选
                {filterCount > 0 && (
                  <span className="filter-count">{filterCount}</span>
                )}
              </button>

              {filterOpen && (
                <div
                  className="tag-filter-popover filter-popover is-fixed"
                  style={
                    filterPanelPos
                      ? { left: filterPanelPos.left, top: filterPanelPos.top }
                      : { visibility: "hidden" }
                  }
                >
                  <div className="filter-section">
                    <div className="filter-section-head">
                      <span>评分范围</span>
                      <small>可多选</small>
                    </div>
                    <div className="filter-chip-grid">
                      {RATING_FILTER_OPTIONS.map((option) => {
                        const active = ratingBuckets.includes(option.bucket);
                        return (
                          <button
                            key={option.bucket}
                            type="button"
                            className={`filter-chip${active ? " is-active" : ""}`}
                            onClick={() => toggleRatingBucket(option.bucket)}
                            title={`评分 ${RATING_GROUP_LABELS[option.bucket]}`}
                          >
                            {active && <CheckIcon width={11} height={11} />}
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="filter-section">
                    <div className="filter-section-head">
                      <span>阅读状态</span>
                      <small>可多选</small>
                    </div>
                    <div className="filter-chip-grid filter-chip-grid-read">
                      {READ_STATUS_OPTIONS.map((option) => {
                        const active = readStatuses.includes(option.value);
                        return (
                          <button
                            key={option.value}
                            type="button"
                            className={`filter-chip${active ? " is-active" : ""}`}
                            onClick={() => toggleReadStatus(option.value)}
                          >
                            {active && <CheckIcon width={11} height={11} />}
                            {option.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <label className="filter-check">
                    <input
                      type="checkbox"
                      checked={missingOnly}
                      onChange={(event) =>
                        setMissingOnly(event.target.checked)
                      }
                    />
                    <span>只看文件缺失的画集</span>
                  </label>

                  <p className="filter-hint">
                    不同条件之间取交集；同一条件内多选为任一匹配，可与标签、收藏夹和搜索叠加。
                  </p>

                  <div className="tag-filter-foot">
                    <span>
                      {hasAdvancedFilter
                        ? `已选 ${filterCount} 项`
                        : "尚未选择筛选条件"}
                    </span>
                    <button
                      type="button"
                      className="btn btn-quiet btn-compact"
                      onClick={clearAdvancedFilters}
                      disabled={!hasAdvancedFilter}
                    >
                      重置
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/*
              1.5.0：分组/排序/升降序是一簇（都是「怎么排」），视图/每页/自动翻页
              是另一簇（都是「怎么看」）。中间插分隔线。
            */}
            <span className="toolbar-sep" aria-hidden="true" />

            {/* 1.4.11：分组/排序/每页的「标签文字」收进 select 的 title，
                不再各占一个 span——三个 label 省下约 90px 宽度。 */}
            <div className="toolbar-cluster" data-priority="low">
            <label className="select-field is-bare" title="分组方式">
              <select
                value={groupBy}
                onChange={(event) =>
                  setGroupBy(event.target.value as GroupMode)
                }
                title="分组：按标签分组时每个画集归入自然排序最靠前的标签；按收藏夹分组时优先默认收藏夹、再按收藏夹顺序；未分类/未收藏排在最后"
              >
                <option value="none">不分组</option>
                <option value="rating">按评分</option>
                <option value="tag">按标签</option>
                <option value="collection">按收藏夹</option>
              </select>
            </label>

            <label className="select-field is-bare" title="排序方式">
              <select
                value={sort}
                onChange={(event) => setSort(event.target.value as SortKey)}
                title="排序方式"
              >
                {SORT_OPTIONS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>

            <button
              className="btn btn-ghost btn-compact"
              onClick={() =>
                setDirection((current) => (current === "asc" ? "desc" : "asc"))
              }
              /*
                1.4.22：进度排序自带固定键序（读完沉底 → 进度升序 → 最近阅读降序），
                升降序对它没有意义，禁用掉，免得按了没反应。
              */
              disabled={sort === "progress"}
              title={
                sort === "progress"
                  ? "进度排序的键序是固定的（看得少的在前、读完的沉底）"
                  : direction === "asc"
                    ? "当前升序"
                    : "当前降序"
              }
            >
              <SwapIcon width={15} height={15} />
              {sort === "progress"
                ? "固定"
                : direction === "asc"
                  ? "升序"
                  : "降序"}
            </button>

            </div>
            {toolsCompact && (
              <button
                type="button"
                className="btn btn-ghost btn-compact toolbar-more"
                onClick={() => setToolsExpanded((value) => !value)}
                title="展开被收起的排序与视图控件"
              >
                更多
              </button>
            )}
            <span className="toolbar-sep" aria-hidden="true" />

            <div className="segmented" aria-label="浏览模式">
              <button
                className={viewMode === "scroll" ? "is-active" : ""}
                onClick={() => setViewMode("scroll")}
                type="button"
              >
                <GridIcon width={15} height={15} />
                滚动
              </button>
              <button
                className={viewMode === "pages" ? "is-active" : ""}
                onClick={() => setViewMode("pages")}
                type="button"
              >
                <BookIcon width={15} height={15} />
                分页
              </button>
            </div>

            <label className="select-field is-bare" title="每页显示多少个画集">
              <select
                value={pageSize}
                onChange={(event) => setPageSize(Number(event.target.value))}
                title="每页显示多少个画集"
              >
                {PAGE_SIZES.map((size) => (
                  <option key={size} value={size}>
                    {size} / 页
                  </option>
                ))}
              </select>
            </label>

            {viewMode === "pages" && (
              <>
                <button
                  type="button"
                  className={`btn btn-ghost btn-compact auto-toggle${
                    autoPaging ? " is-active" : ""
                  }`}
                  disabled={totalPages <= 1}
                  aria-pressed={autoPaging}
                  title={
                    autoPaging
                      ? "暂停自动翻页"
                      : `每 ${autoPageSeconds} 秒自动翻到下一页`
                  }
                  onClick={() => setAutoPaging((value) => !value)}
                >
                  {autoPaging ? (
                    <PauseIcon width={14} height={14} />
                  ) : (
                    <PlayIcon width={14} height={14} />
                  )}
                  {autoPaging ? "暂停" : "自动翻页"}
                </button>
                <label className="select-field is-bare" title="自动翻页间隔">
                  <select
                    value={autoPageSeconds}
                    disabled={totalPages <= 1}
                    onChange={(event) =>
                      setAutoPageSeconds(Number(event.target.value))
                    }
                    title="自动翻页间隔"
                  >
                    {AUTO_PAGE_SECONDS.map((seconds) => (
                      <option key={seconds} value={seconds}>
                        {seconds}s
                      </option>
                    ))}
                  </select>
                </label>
              </>
            )}
          </div>
        </header>

        <div
          className="content-shell"
          style={{ ["--drawer-w" as string]: `${drawerWidth}px` } as React.CSSProperties}
        >
          <div className="content-scroll" ref={contentRef}>
          {hasFilter && (
            <div className="active-filter-bar">
              {hasTagFilter && (
                <Fragment>
                  <span className="active-filter-label">
                    {tagMode === "and"
                      ? "标签筛选 · 同时含"
                      : tagMode === "or"
                        ? "标签筛选 · 任一"
                        : "标签筛选 · 排除"}
                  </span>
                  {activeTags.map((tag) => (
                    <button
                      key={tag.id}
                      type="button"
                      className="active-filter-chip"
                      onClick={() => toggleTagFilter(tag.id)}
                      title={`移除标签 ${tag.name}`}
                    >
                      {tag.translatedName || tag.name}
                      <CloseIcon width={11} height={11} />
                    </button>
                  ))}
                </Fragment>
              )}
              {hasRatingFilter && (
                <Fragment>
                  <span className="active-filter-label">评分</span>
                  {activeRatingBuckets.map((option) => (
                    <button
                      key={option.bucket}
                      type="button"
                      className="active-filter-chip"
                      onClick={() => toggleRatingBucket(option.bucket)}
                      title={`移除评分范围 ${option.label}`}
                    >
                      {option.label}
                      <CloseIcon width={11} height={11} />
                    </button>
                  ))}
                </Fragment>
              )}
              {hasReadFilter && (
                <Fragment>
                  <span className="active-filter-label">阅读</span>
                  {activeReadStatuses.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      className="active-filter-chip"
                      onClick={() => toggleReadStatus(option.value)}
                      title={`移除阅读状态 ${option.label}`}
                    >
                      {option.label}
                      <CloseIcon width={11} height={11} />
                    </button>
                  ))}
                </Fragment>
              )}
              {missingOnly && (
                <button
                  type="button"
                  className="active-filter-chip"
                  onClick={() => setMissingOnly(false)}
                  title="移除缺失文件筛选"
                >
                  仅缺失文件
                  <CloseIcon width={11} height={11} />
                </button>
              )}
              <button
                type="button"
                className="btn btn-quiet btn-compact"
                onClick={clearAllFilters}
              >
                清除全部
              </button>
            </div>
          )}

          {listError && (
            <div className="inline-alert" role="alert">
              <AlertIcon />
              <span>{listError}</span>
              <button
                className="btn btn-ghost btn-compact"
                onClick={() => void loadPage(1, true, true)}
              >
                重试
              </button>
            </div>
          )}

          {loading && items.length === 0 ? (
            <SkeletonGrid count={pageSize} />
          ) : total === 0 && searchTerm ? (
            <div className="empty-state">
              <div className="empty-icon">
                <SearchIcon width={28} height={28} />
              </div>
              <h2>没有找到“{searchTerm}”</h2>
              <p>
                搜索会匹配标题、文件名和备注。三个字以上走全文索引，一两个字自动退化为模糊匹配。
              </p>
              <div className="empty-next">
                <SearchIcon width={14} height={14} />
                <span>
                  试试只输入标题里的连续两个字，或者按{" "}
                  <kbd>Esc</kbd> 直接退出搜索。
                </span>
              </div>
              <div className="empty-actions">
                <button
                  className="btn btn-primary btn-large"
                  onClick={() => setSearch("")}
                >
                  <CloseIcon />
                  清除搜索
                </button>
              </div>
            </div>
          ) : total === 0 && hasAdvancedFilter ? (
            <div className="empty-state">
              <div className="empty-icon">
                <FilterIcon width={30} height={30} />
              </div>
              <h2>没有符合筛选条件的画集</h2>
              <p>
                当前条件：
                {[
                  hasRatingFilter
                    ? `评分 ${activeRatingBuckets.map((option) => option.label).join(" / ")}`
                    : null,
                  hasReadFilter
                    ? `阅读 ${activeReadStatuses.map((option) => option.label).join(" / ")}`
                    : null,
                  missingOnly ? "仅缺失文件" : null,
                  hasTagFilter
                    ? `标签 ${activeTags.map((tag) => `#${tag.translatedName || tag.name}`).join(" ")}`
                    : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
                。可以减少条件，或清除筛选后重新浏览。
              </p>
              <div className="empty-actions">
                <button
                  className="btn btn-primary btn-large"
                  onClick={clearAllFilters}
                >
                  <CloseIcon />
                  清除筛选
                </button>
              </div>
            </div>
          ) : total === 0 && hasTagFilter ? (
            <div className="empty-state">
              <div className="empty-icon">
                <TagIcon width={30} height={30} />
              </div>
              <h2>没有匹配的画集</h2>
              <p>
                {tagMode === "exclude"
                  ? "排除这些标签后没有剩余画集："
                  : tagMode === "or"
                    ? "没有任何画集包含这些标签中的任意一个："
                    : "当前筛选要求画集同时包含："}
                {activeTags
                  .map((tag) => `#${tag.translatedName || tag.name}`)
                  .join("、")}
                。可以移除部分标签，或清除筛选后再看。
              </p>
              <div className="empty-actions">
                <button
                  className="btn btn-primary btn-large"
                  onClick={() => setActiveTagIds([])}
                >
                  <BookIcon />
                  清除标签筛选
                </button>
                <button
                  className="btn btn-ghost btn-large"
                  onClick={() => onOpenTab?.("tags")}
                >
                  <TagIcon />
                  打开标签中心
                </button>
              </div>
            </div>
          ) : total === 0 && activeCollection ? (
            <div className="empty-state">
              <div className="empty-icon">
                <HeartIcon width={30} height={30} />
              </div>
              <h2>收藏夹还是空的</h2>
              <p>
                打开任意画集详情，在「收藏夹」里勾选「{activeCollection.name}
                」，画集就会出现在这里。
              </p>
              <div className="empty-next">
                <HeartIcon width={14} height={14} />
                <span>
                  批量加更省事：顶栏点「多选」，勾几本后一次性加入这个收藏夹。
                </span>
              </div>
              <div className="empty-actions">
                <button
                  className="btn btn-primary btn-large"
                  onClick={() => setActiveCollectionId(null)}
                >
                  <BookIcon />
                  浏览全部画集
                </button>
              </div>
            </div>
          ) : total === 0 ? (
            <div className="empty-state">
              <div className="empty-icon">
                <LogoIcon width={34} height={34} />
              </div>
              <h2>画廊还是空的</h2>
              <p>
                把 ZIP / CBZ 压缩包导入进来。画集会复制到库目录，源文件保持不动。
              </p>
              <div className="empty-next">
                <ImportIcon width={14} height={14} />
                <span>
                  导入后会自动扫描封面、页数和标签；也可以直接把文件拖进这个窗口。
                </span>
              </div>
              <div className="empty-actions">
                <button
                  className="btn btn-primary btn-large"
                  onClick={() => void pickFiles()}
                  disabled={importing}
                >
                  <ImportIcon />
                  导入压缩包
                </button>
                <button
                  className="btn btn-ghost btn-large"
                  onClick={() => void pickFolder()}
                  disabled={importing}
                >
                  <FolderIcon />
                  导入文件夹
                </button>
              </div>
            </div>
          ) : (
            <>
              {/*
                1.4.11（管理员点名「画匣翻页后合集被遮蔽再也找不到了」）：
                以前这里带 `page === 1`，翻到第 2 页合集条整块消失，而且
                没有任何入口能回去——用户以为合集被删了。
                现在合集条常驻（只要当前视图有合集），翻页也一直在；
                折叠状态仍由 seriesCollapsed 记忆，用户自己收起来才收。
              */}
              {looseCollections.length > 0 && !selectionMode && (
                <section className="series-strip" aria-label="图集">
                  <header
                    className="series-strip-head is-toggle"
                    role="button"
                    tabIndex={0}
                    aria-expanded={!looseSetCollapsed}
                    title={looseSetCollapsed ? "展开图集" : "折叠图集（下次进入保持）"}
                    onClick={() => setLooseSetCollapsed(!looseSetCollapsed)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setLooseSetCollapsed(!looseSetCollapsed);
                      }
                    }}
                  >
                    <span className="eyebrow">LOOSE SETS</span>
                    <strong>图集 · {looseCollections.length}</strong>
                    <span
                      className={`series-strip-caret${looseSetCollapsed ? "" : " is-open"}`}
                      aria-hidden="true"
                    >
                      ▾
                    </span>
                  </header>
                  {!looseSetCollapsed && (
                    <div className="loose-set-grid" style={{ gridTemplateColumns: gridTemplateFor(cardsPerRow) }}>
                      {looseCollections.map((collection) => (
                        <button
                          key={collection.id}
                          type="button"
                          className="loose-set-card"
                          onContextMenu={(event) => {
                            // 1.6.17/1.6.24：右键换封面，本机记住这个文件夹的封面图
                            event.preventDefault();
                            void pickLooseCover(collection.id);
                          }}
                          title={`${collection.name}（${collection.count} 张）· 右键换封面`}
                          onClick={() => {
                            setLooseEntryId(collection.id);
                            setLooseView(true);
                          }}
                        >
                          <div className="loose-set-cover">
                            <LooseSetCover covers={looseCovers[collection.id] ?? []} />
                            <span
                              className="loose-set-swap"
                              role="button"
                              tabIndex={0}
                              title="换封面"
                              onClick={(event) => {
                                event.stopPropagation();
                                void pickLooseCover(collection.id);
                              }}
                              onKeyDown={(event) => {
                                if (event.key !== "Enter" && event.key !== " ") return;
                                event.stopPropagation();
                                event.preventDefault();
                                void pickLooseCover(collection.id);
                              }}
                            >
                              换封面
                            </span>
                          </div>
                          <span className="loose-set-name">{collection.name}</span>
                          <span className="loose-set-count">{collection.count} 张</span>
                        </button>
                      ))}
                    </div>
                  )}
                </section>
              )}
              {seriesList.length > 0 && !selectionMode && (
                <section className="series-strip" aria-label="合集">
                  <header
                    className="series-strip-head is-toggle"
                    role="button"
                    tabIndex={0}
                    aria-expanded={!seriesCollapsed}
                    title={seriesCollapsed ? "展开合集" : "折叠合集（下次进入保持）"}
                    onClick={() => setSeriesCollapsed(!seriesCollapsed)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setSeriesCollapsed(!seriesCollapsed);
                      }
                    }}
                  >
                    <span className="eyebrow">SERIES</span>
                    <strong>合集 · {seriesList.length}</strong>
                    <span
                      className={`series-strip-caret${seriesCollapsed ? "" : " is-open"}`}
                      aria-hidden="true"
                    >
                      ▾
                    </span>
                  </header>
                  <div
                    className={`series-strip-body${seriesCollapsed ? " is-collapsed" : ""}`}
                  >
                    <div
                      className="series-strip-grid"
                      style={{ gridTemplateColumns: gridTemplateFor(seriesCardWidth) }}
                    >
                      {seriesList.map((entry) => (
                        <div
                          key={entry.id}
                          data-drop-action="series"
                          data-drop-id={entry.id}
                          data-drop-label={entry.name}
                        >
                          <SeriesCard
                            series={entry}
                            onContextMenu={openSeriesMenu}
                            onOpen={(next) => {
                              // 合集详情与画廊详情是两块独立浮层，打开一个就收另一个。
                              setSelected(null);
                              setOpenSeries(next);
                            }}
                            onOpenInTab={(next) => {
                              /*
                                1.4.20（管理员点名「合集缺失卡片展示，并入合集的
                                画廊卡片很少有展示的机会，大改合集详情模式，
                                双击合集直接开新页，展示合集内画廊卡片封面，
                                合集内拖拽改变画廊排序，排序对应话数」）：

                                双击合集 = 开一个独立标签页，里面是合集内
                                全部画廊卡片的封面墙，可以拖拽调顺序。
                                以前只能开一个浮层抽屉，卡片小、还挡着主界面。
                              */
                              setSelected(null);
                              setOpenSeries(null);
                              onOpenSeriesTab?.(next);
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  </div>
                </section>
              )}
              {seriesList.length > 0 && !selectionMode && (
                <section className="series-strip" aria-label="散集">
                  <header
                    className="series-strip-head is-toggle"
                    role="button"
                    tabIndex={0}
                    aria-expanded={!looseCollapsed}
                    title={looseCollapsed ? "展开散集" : "折叠散集（下次进入保持）"}
                    onClick={() => setLooseCollapsed(!looseCollapsed)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" || event.key === " ") {
                        event.preventDefault();
                        setLooseCollapsed(!looseCollapsed);
                      }
                    }}
                  >
                    <span className="eyebrow">LOOSE</span>
                    <strong>散集 · {items.filter((card) => !seriesArchiveIds.has(card.id)).length}</strong>
                    <span
                      className={`series-strip-caret${looseCollapsed ? "" : " is-open"}`}
                      aria-hidden="true"
                    >
                      ▾
                    </span>
                  </header>
                </section>
              )}
              <div
                className={`archive-grid${looseCollapsed ? " is-loose-collapsed" : ""}${gridIntro ? " hx-grid-intro" : ""}${gridStagger ? " stagger" : ""}${viewSwitching ? " hx-view-switch" : ""}${refreshing ? " is-refreshing" : ""}${items.length <= 40 ? " is-light" : ""}${idle ? " is-idle" : ""}`}
                ref={gridRef}
                style={{ gridTemplateColumns: gridTemplateFor(cardsPerRow) }}
                onPointerDown={startMarquee}
              >
                {loadingMore &&
  viewMode === "scroll" &&
  Array.from({ length: 3 }).map((_, index) => (
    <div className="archive-card skeleton-card" key={`more-${index}`}>
      <div className="skeleton-cover" />
      <div className="archive-body">
        <div className="skeleton-line skeleton-line-title" />
        <div className="skeleton-line" />
      </div>
    </div>
  ))}
{groupedItems.map((group, groupIndex) => (
                  <Fragment
                    key={
                      group.bucket === -1
                        ? "all"
                        : `${groupBy}-${group.bucket}-${groupIndex}`
                    }
                  >
                    {groupBy === "rating" && (
                      <div className="archive-group-header">
                        <span className="archive-group-title">
                          <StarIcon width={14} height={14} />
                          <strong>
                            {RATING_GROUP_LABELS[group.bucket] ??
                              `${group.bucket}`}
                          </strong>
                        </span>
                        <span className="archive-group-count">
                          {groupCounts?.[group.bucket] ?? group.items.length}{" "}
                          个画集
                        </span>
                      </div>
                    )}
                    {groupBy === "tag" && (
                      <div
                        className={`archive-group-header${
                          group.bucket === 0 ? " is-uncategorized" : ""
                        }`}
                      >
                        <span className="archive-group-title">
                          <TagIcon width={14} height={14} />
                          <strong>
                            {group.items[0]?.groupLabel ?? "未分类"}
                          </strong>
                          {group.items[0]?.groupCategory && (
                            <span className="archive-group-category">
                              {group.items[0].groupCategory}
                            </span>
                          )}
                        </span>
                        <span className="archive-group-count">
                          {groupCounts?.[group.bucket] ?? group.items.length}{" "}
                          个画集
                        </span>
                      </div>
                    )}
                    {groupBy === "collection" && (
                      <div
                        className={`archive-group-header${
                          group.bucket === 0 ? " is-uncategorized" : ""
                        }`}
                      >
                        <span className="archive-group-title">
                          <HeartIcon width={14} height={14} />
                          <strong>
                            {group.items[0]?.groupLabel ?? "未收藏"}
                          </strong>
                        </span>
                        <span className="archive-group-count">
                          {groupCounts?.[group.bucket] ?? group.items.length}{" "}
                          个画集
                        </span>
                      </div>
                    )}
                    {group.items.filter((card) => !(seriesList.length > 0 && !selectionMode) || !seriesArchiveIds.has(card.id)).map((card) => (
                      <ArchiveCard
                        key={card.id}
                        card={card}
                        onOpen={setSelected}
                        onOpenReader={(next, asQueue) => {
                          const mode =
                            window.localStorage.getItem(
                              "huaxia.ui.cardDoubleOpen",
                            ) ?? "immersive";
                          if (mode === "off") {
                            // 关掉双击功能时，双击仍等同单击（打开详情）。
                            setSelected(next);
                            return;
                          }
                          setSelected(null);
                          /*
                            1.4.21（管理员点名「框选文件双击框选组直接播放框选队列」）：
                            多选状态下双击 = 把整个选区按当前顺序当队列播，
                            而不是只播这一张。队列顺序 = 选区顺序（框选/点选的先后）。
                          */
                          if (asQueue && selectedIds.length > 1) {
                            setReaderSeriesIds([...selectedIds]);
                            notify(`按队列播放 ${selectedIds.length} 本`, "success");
                          } else {
                            setReaderSeriesIds(null);
                          }
                          openReader(next);
                        }}
                        selectionMode={selectionMode}
                        selected={selectedIds.includes(card.id)}
                        onToggleSelect={handleCardSelect}
                        onQuickEdit={setQuickEditCard}
                        onRead={setReaderCard}
                        eager={viewMode === "pages"}
                        onQueueMove={
                          activeQueue && !selectionMode
                            ? (direction) => void moveQueueCard(card.id, direction)
                            : undefined
                        }
                        onContextMenu={openCardMenu}
                        onDragStart={
                          cardPress
                        }
                        queueEdges={
                          queueEdgeIds
                            ? {
                                upDisabled: card.id === queueEdgeIds.first,
                                downDisabled: card.id === queueEdgeIds.last,
                              }
                            : undefined
                        }
                      />
                    ))}
                  </Fragment>
                ))}
              </div>

              {viewMode === "scroll" ? (
                <div className="load-area" ref={sentinelRef}>
                  {loadingMore ? (
                    <span className="load-status">
                      <span className="spinner" />
                      正在加载更多…
                    </span>
                  ) : (
                    <span className="load-status">
                      <span className={`hx-stats-tide${statsTide ? " is-tide" : ""}`}>已加载全部 <RollingNumber value={total} /> 个画集</span>
                    </span>
                  )}
                </div>
              ) : (
                <>
                  <div className="pager">
                  <button
                    className="btn btn-ghost"
                    disabled={page <= 1 || loading}
                    onClick={() => goToPage(page - 1)}
                  >
                    <ChevronLeftIcon />
                    上一页
                  </button>
                  <span className="pager-status" aria-live="polite">
                    {loading && <span className="spinner" />}
                    第 <span className="hx-page-roll" key={page}>{page}</span> / {totalPages} 页
                  </span>
                  <button
                    className="btn btn-ghost"
                    disabled={page >= totalPages || loading}
                    onClick={() => goToPage(page + 1)}
                  >
                    下一页
                    <ChevronRightIcon />
                  </button>
                  </div>
                  <p className="pager-hint">
                    ← ↑ 上一页 · → ↓ 下一页 · 点击两侧边缘 · 滚轮上下左右翻页
                  </p>
                </>
              )}

              {selectionMode && (
                <div className="selection-bar">
                  <span className="selection-count">
                    已选{" "}
                    <span
                      className="hx-count"
                      style={{ ["--n" as string]: selectedIds.length } as React.CSSProperties}
                    />{" "}
                    个画集
                  </span>
                  <button
                    type="button"
                    className="btn btn-ghost btn-compact"
                    onClick={selectAllVisible}
                    disabled={items.length === 0 || batchBusy}
                    title="Ctrl+A：全选当前页／当前已加载的画集"
                  >
                    全选当前页
                  </button>
                  <span className="selection-hint">
                    Ctrl+A 全选 · Ctrl+点击多选 · Shift+点击连选
                  </span>
                  <select
                    value={batchCollectionId}
                    aria-label="选择收藏夹"
                    onChange={(event) =>
                      setBatchCollectionId(
                        event.target.value
                          ? Number(event.target.value)
                          : "",
                      )
                    }
                  >
                    <option value="">选择收藏夹…</option>
                    {collections.map((collection) => (
                      <option key={collection.id} value={collection.id}>
                        {collection.name}（{collection.count}）
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-ghost btn-compact"
                    onClick={() => setCollectionCreateIntent("batch")}
                    title="新建收藏夹并命名"
                    disabled={batchBusy}
                  >
                    <PlusIcon width={13} height={13} />
                    新建
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-compact"
                    disabled={
                      selectedIds.length === 0 ||
                      !batchCollectionId ||
                      batchBusy
                    }
                    onClick={() => void addSelectedToCollection()}
                  >
                    <HeartIcon width={14} height={14} />
                    {batchBusy ? "加入中…" : "加入收藏夹"}
                  </button>
                  <select
                    value={batchQueueId}
                    aria-label="选择待看目录"
                    onChange={(event) =>
                      setBatchQueueId(
                        event.target.value ? Number(event.target.value) : "",
                      )
                    }
                  >
                    <option value="">选择待看目录…</option>
                    {queues.map((queue) => (
                      <option key={queue.id} value={queue.id}>
                        {queue.name}（{queue.count}）
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="btn btn-primary btn-compact"
                    disabled={
                      selectedIds.length === 0 || !batchQueueId || batchBusy
                    }
                    onClick={() => void addSelectedToQueue()}
                    title="按选择顺序追加进待看目录，数量不限"
                  >
                    <PlusIcon width={14} height={14} />
                    {batchBusy ? "加入中…" : "加入待看"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-compact"
                    disabled={selectedIds.length < 2 || batchBusy}
                    onClick={() => {
                      // 1.4.11：多选建合集走 selectedIds，显式列表清空。
                      setSeriesCreateIds(null);
                      setSeriesCreateOpen(true);
                    }}
                    title="把选中的画集合成一个合集：主网格只留一张轮换封面的卡，详情里可调顺序与集数"
                  >
                    <BookIcon width={14} height={14} />
                    合成合集
                  </button>
                  <button
                    type="button"
                    className={`btn btn-compact${
                      batchDeleteConfirm ? " btn-danger" : " btn-quiet"
                    }`}
                    disabled={selectedIds.length === 0 || batchBusy}
                    onClick={() => void deleteSelected()}
                    title={
                      batchDeleteConfirm
                        ? "再次点击确认移入回收站"
                        : "把选中的画集移入回收站，不会删除原始文件"
                    }
                  >
                    <TrashIcon width={14} height={14} />
                    {batchDeleteConfirm ? "确认删除" : "移入回收站"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-compact"
                    onClick={exitSelection}
                  >
                    完成
                  </button>
                </div>
              )}
            </>
          )}
          </div>

          {viewMode === "pages" && warmCovers.length > 0 && (
            <div className="cover-warm" aria-hidden="true">
              {warmCovers.map((url) => (
                <img
                  key={url}
                  src={url}
                  alt=""
                  decoding="sync"
                  loading="eager"
                  draggable={false}
                />
              ))}
            </div>
          )}

          {viewMode === "pages" && totalPages > 1 && (
            <>
              <button
                type="button"
                className="page-rail is-prev"
                title="上一页（← / ↑）"
                aria-label="上一页"
                disabled={page <= 1 || loading}
                onClick={() => goToPage(page - 1)}
              >
                <ChevronLeftIcon width={22} height={22} />
              </button>
              <button
                type="button"
                className="page-rail is-next"
                title="下一页（→ / ↓）"
                aria-label="下一页"
                disabled={page >= totalPages || loading}
                onClick={() => goToPage(page + 1)}
              >
                <ChevronRightIcon width={22} height={22} />
              </button>
            </>
          )}

          {/* 详情「外拓」停靠：作为 content-shell 的 flex 兄弟节点渲染，
              画廊网格 repeat(auto-fill) 自动让位重排，不铺遮罩不遮挡。 */}
          {selected && detailDock === "dock" && (
            <>
              <Splitter
                label="详情面板"
                value={drawerWidth}
                min={320}
                max={760}
                direction={-1}
                onChange={setDrawerWidth}
                onReset={resetDrawerWidth}
              />
              <DetailDrawer
                docked
                dock={detailDock}
                onDockChange={setDetailDock}
                card={selected}
                collections={collections}
                onClose={() => detailTransition(null)}
                onRead={() => {
                  if (selected) openReader(selected);
                  setSelected(null);
                }}
                onNotify={notify}
                onRatingChange={updateRating}
          onFavoriteChange={toggleFavorite}
                onCollectionToggle={toggleCollectionMembership}
                onCollectionCover={setCollectionCover}
                onNoteChange={updateNote}
                onTagsChanged={loadTags}
                onDelete={removeArchive}
              />
            </>
          )}
        </div>
        </>
        )}
      </main>

      {selected && detailDock === "float" && (
        <DetailDrawer
          dock={detailDock}
          onDockChange={setDetailDock}
          card={selected}
          collections={collections}
          onClose={() => setSelected(null)}
          onRead={() => {
            setReaderCard(selected);
            setSelected(null);
          }}
          onNotify={notify}
          onRatingChange={updateRating}
          onFavoriteChange={toggleFavorite}
          onCollectionToggle={toggleCollectionMembership}
          onCollectionCover={setCollectionCover}
          onNoteChange={updateNote}
          onTagsChanged={loadTags}
          onDelete={removeArchive}
        />
      )}

      {seriesCreateOpen && (
        <CollectionNameDialog
          title="新建合集"
          noun="合集"
          placeholder="合集名，例如「入り浸りギャル」"
          presets={[]}
          busy={seriesBusy}
          existingNames={seriesList.map((entry) => entry.name)}
          onCreate={(name) => void createSeriesFromSelection(name, seriesCreateIds ?? undefined)}
          onClose={() => {
            setSeriesCreateOpen(false);
            setSeriesCreateIds(null);
          }}
        />
      )}

      {openSeries && (
        <div
          className="series-drawer-backdrop"
          onClick={() => setOpenSeries(null)}
          aria-hidden="true"
        />
      )}

      {openSeries && (
        <SeriesDrawer
          series={openSeries}
          onClose={() => setOpenSeries(null)}
          onChanged={() => {
            void (async () => {
              try {
                const list = await api.listSeries();
                setSeriesList(list);
                setOpenSeries(
                  list.find((entry) => entry.id === openSeries.id) ?? null,
                );
              } catch {
                // 拉不到就保持原样，下次操作会再试
              }
              void loadPage(page, true, true);
            })();
          }}
          onReadArchive={(archiveId) => {
            void (async () => {
              try {
                const result = await api.queryArchives({
                  archiveIds: [archiveId],
                  pageSize: 12,
                });
                const card = result.items[0];
                if (!card) {
                  notify("这一话已经不在库里了", "error");
                  return;
                }
                // 记下这合集的集数顺序，阅读器读完一话自动接下一话。
                setReaderSeriesIds(
                  openSeries.items.map((entry) => entry.archiveId),
                );
                openReader(card);
                setOpenSeries(null);
              } catch (error) {
                notify(`打开失败：${String(error)}`, "error");
              }
            })();
          }}
          onNotify={notify}
        />
      )}

      {bgMenu && (
        <ReaderMenu
          x={bgMenu.x}
          y={bgMenu.y}
          entries={[
            { label: "导入压缩包", onClick: () => void pickFiles() },
            { label: "导入文件夹", onClick: () => void pickFolder() },
            {
              label: "刷新当前视图",
              onClick: () => void loadPage(page, true, true),
            },
            {
              label:
                viewMode === "pages" ? "切换为网格滚动" : "切换为分页浏览",
              dividerBefore: true,
              onClick: () => setViewMode(viewMode === "pages" ? "scroll" : "pages"),
            },
            {
              label:
                detailDock === "dock" ? "详情浮层改为浮动" : "详情浮层改为停靠",
              onClick: () => setDetailDock(detailDock === "dock" ? "float" : "dock"),
            },
            { label: "打开标签中心", dividerBefore: true, onClick: () => onOpenTab?.("tags") },
            { label: "打开更新面板", onClick: () => onOpenTab?.("release") },
            {
              label: "在资源管理器中显示库目录",
              onClick: () => {
                if (library.libraryPath) void api.revealInExplorer(library.libraryPath);
              },
            },
            { label: "设置…", dividerBefore: true, onClick: () => onOpenTab?.("settings") },
          ]}
          onClose={() => setBgMenu(null)}
        />
      )}

      {styleEditing && (
        <>
          <div
            className="style-popover-backdrop"
            onClick={() => setStyleEditing(null)}
          />
          {(() => {
            const editingCollection = collections.find(
              (entry) => entry.id === styleEditing.id,
            );
            if (!editingCollection) return null;
            const applyStyle = (icon: CollectionIcon, color: string) => {
              void api
                .updateCollectionStyle(editingCollection.id, icon, color)
                .then(() => {
                  setCollections((previous) =>
                    previous.map((entry) =>
                      entry.id === editingCollection.id
                        ? { ...entry, icon, color }
                        : entry,
                    ),
                  );
                })
                .catch((error) =>
                  notify(`更新图标失败：${String(error)}`, "error"),
                );
            };
            return (
              <div
                className="style-popover"
                style={{ left: styleEditing.x, top: styleEditing.y }}
              >
                <div className="style-popover-row is-shapes">
                  {COLLECTION_ICONS.map((icon) => (
                    <button
                      key={icon}
                      type="button"
                      className={`style-shape${
                        editingCollection.icon === icon ? " is-active" : ""
                      }`}
                      title={COLLECTION_ICON_LABELS[icon]}
                      aria-label={`图标 ${COLLECTION_ICON_LABELS[icon]}`}
                      onClick={() =>
                        applyStyle(icon, editingCollection.color)
                      }
                    >
                      <CollectionGlyph
                        icon={icon}
                        color={editingCollection.color}
                        size={18}
                      />
                    </button>
                  ))}
                </div>
                <div className="style-popover-row">
                  {COLLECTION_COLORS.map((color) => (
                    <button
                      key={color}
                      type="button"
                      className={`style-swatch${
                        editingCollection.color === color ? " is-active" : ""
                      }`}
                      style={{ background: color }}
                      title={color}
                      aria-label={`填充色 ${color}`}
                      onClick={() =>
                        applyStyle(editingCollection.icon, color)
                      }
                    />
                  ))}
                </div>
              </div>
            );
          })()}
        </>
      )}

      {readerCard && (
        <Reader
          card={readerCard}
          enterMode={readerEntryMode}
          onClose={() => {
            setReaderCard(null);
            setReaderSeriesIds(null);
            setReaderEntryMode(null);
          }}
          onNotify={notify}
          onProgress={updateReaderProgress}
          onSwitchArchive={switchReaderArchive}
          hasPrevArchive={
            readerSeriesNav
              ? readerSeriesNav.prev != null
              : readerIndex > 0 || (readerIndex === 0 && page > 1)
          }
          hasNextArchive={
            readerSeriesNav
              ? readerSeriesNav.next != null
              : readerIndex >= 0 &&
                (readerIndex < items.length - 1 ||
                  page < totalPagesRef.current)
          }
          continuousNext={readerSeriesNav != null}
          onOpenDetail={() => setReaderDetailOpen(true)}
          detailOpen={readerDetailOpen}
          onCloseDetail={() => setReaderDetailOpen(false)}
        />
      )}

      {readerCard && readerDetailOpen && (
        <DetailDrawer
          card={readerCard}
          collections={collections}
          embeddedInReader
          dock="float"
          onClose={() => setReaderDetailOpen(false)}
          onRead={() => setReaderDetailOpen(false)}
          onNotify={notify}
          onRatingChange={updateRating}
          onFavoriteChange={toggleFavorite}
          onCollectionToggle={toggleCollectionMembership}
          onCollectionCover={setCollectionCover}
          onNoteChange={updateNote}
          onTagsChanged={loadTags}
          onDelete={async (id) => {
            await removeArchive(id);
            setReaderDetailOpen(false);
            setReaderCard(null);
          }}
        />
      )}

      {quickEditCard && (
        <CollectionEditor
          card={quickEditCard}
          collections={collections}
          onClose={() => setQuickEditCard(null)}
          onOpenDetail={() => {
            detailTransition(quickEditCard);
            setQuickEditCard(null);
          }}
          onChanged={refreshCollectionsAfterEdit}
          onNotify={notify}
        />
      )}

      {hiddenStats && (
        <div className="modal-backdrop" onClick={() => setHiddenStats(null)}>
          <section className="modal hidden-stats" role="dialog" aria-label="幕后统计">
            <div className="modal-title-row">
              <h2>幕后统计</h2>
            </div>
            <ul className="hidden-stats-list stagger">
              <li>入库总数：{String(hiddenStats.archiveCount ?? "-")}</li>
              <li>总页数：{String(hiddenStats.pageCount ?? "-")}</li>
              <li>总大小：{formatBytes(Number(hiddenStats.totalSize ?? 0))}</li>
              <li>
                平均评分：
                {hiddenStats.avgRating !== undefined
                  ? Math.round(Number(hiddenStats.avgRating))
                  : "-"}
              </li>
              <li>
                最常看的标签：
                {Array.isArray(hiddenStats.topTags) && hiddenStats.topTags.length > 0
                  ? (hiddenStats.topTags as Array<{ name: string; count: number }>)
                      .map((tag) => `${tag.name}（${tag.count}）`)
                      .join("、")
                  : "还没有标签"}
              </li>
              <li>最早入库的一张：{String(hiddenStats.oldestTitle ?? "-")}</li>
            </ul>
          </section>
        </div>
      )}

      <Hint id="select" target='[data-hint="select"]' text="按住 Shift 可连选，多选后可批量加入收藏夹" />
      <Hint id="tag" target='[data-hint="tag"]' text="点「标签」可以按标签筛出想看的画集" />

      {dragActive && !importOpen && (
        <div className="drop-overlay is-catching" aria-hidden="true">
          <div className="drop-card">
            <span className="drop-icon">
              <ImportIcon width={30} height={30} />
            </span>
            <strong>松开后核对并导入</strong>
            <p>支持 ZIP / CBZ 压缩包，或包含压缩包的文件夹</p>
            <small>会先列出清单与标签，确认之后才写入库</small>
          </div>
        </div>
      )}

        {cardMenu && (
          /*
            1.6.25：画匣卡片菜单收进统一底座（原来是内联 .ctx-menu + backdrop）。
            以前夹位先在 openCardMenu 里按 224×252 硬估一次、再在 ref 里量一次，
            两处估算不一致；换窗口尺寸、条目增减都不会重算。现在交给 ContextMenu：
            portal 定位 + ResizeObserver + 七路关闭。评分星条作为 custom 行保留原样。
          */
          <ContextMenu
            x={cardMenu.x}
            y={cardMenu.y}
            width={210}
            onClose={closeCardMenu}
            entries={[
              { label: cardMenu.card.title, heading: true },
              { label: "开始阅读", onClick: () => openReader(cardMenu.card) },
              { label: "查看详情", onClick: () => detailTransition(cardMenu.card) },
              SEP,
              { label: "加入待看目录", onClick: () => void addCardToQueue(cardMenu.card) },
              { label: "收藏到…", onClick: () => setQuickEditCard(cardMenu.card) },
              {
                label: cardMenu.card.favorite ? "取消心仪" : "设为心仪",
                checked: cardMenu.card.favorite,
                onClick: () => void toggleFavorite(cardMenu.card.id, !cardMenu.card.favorite),
              },
              SEP,
              {
                label: "评分",
                custom: (
                  <div className="ctx-rating">
                    <span className="ctx-rating-label">评分</span>
                    <div className="ctx-rating-stars">
                      {[20, 40, 60, 80, 100].map((score) => (
                        <button
                          key={score}
                          type="button"
                          className={`ctx-star${cardMenu.card.rating >= score ? " is-on" : ""}`}
                          title={`评分 ${score}`}
                          onClick={() => {
                            void updateRating(cardMenu.card.id, score);
                            closeCardMenu();
                          }}
                        >
                          ★
                        </button>
                      ))}
                      <button
                        type="button"
                        className="ctx-star is-clear"
                        title="清除评分"
                        onClick={() => {
                          void updateRating(cardMenu.card.id, 0);
                          closeCardMenu();
                        }}
                      >
                        ×
                      </button>
                    </div>
                  </div>
                ),
              },
              SEP,
              {
                label: "在资源管理器中显示",
                onClick: () => {
                  void api
                    .revealInExplorer(cardMenu.card.filePath)
                    .catch((error) => notify(`定位失败：${String(error)}`, "error"));
                },
              },
              SEP,
              {
                label: selectedIds.includes(cardMenu.card.id) ? "取消选择此画集" : "加入多选",
                onClick: () => {
                  const id = cardMenu.card.id;
                  const next = selectedIds.includes(id) ? selectedIds.filter((v) => v !== id) : [...selectedIds, id];
                  setSelectionMode(next.length > 0);
                  setSelectedIds(next);
                  selectionAnchorRef.current = next.includes(id) ? id : next[next.length - 1] ?? null;
                },
              },
              {
                label: "移入回收站",
                danger: true,
                onClick: () => void trashFromMenu(cardMenu.card),
              },
            ]}
          />
        )}

        {/*
          1.6.25：主页合集卡右键。以前合集卡完全没绑 contextmenu，右键会穿透到
          画廊空白区，弹出「导入压缩包 / 刷新当前视图」——对着一张合集卡说这话完全不对。
        */}
        {seriesMenu && (
          <ContextMenu
            x={seriesMenu.x}
            y={seriesMenu.y}
            width={214}
            onClose={closeSeriesMenu}
            entries={[
              {
                label: `${seriesMenu.series.name} · ${seriesMenu.series.itemCount} 集`,
                heading: true,
              },
              {
                label: "打开合集详情",
                onClick: () => {
                  setSelected(null);
                  setOpenSeries(seriesMenu.series);
                },
              },
              {
                label: "在新标签页打开",
                disabled: !onOpenSeriesTab,
                onClick: () => {
                  setSelected(null);
                  setOpenSeries(null);
                  onOpenSeriesTab?.(seriesMenu.series);
                },
              },
              SEP,
              {
                label: "复制合集名",
                onClick: () => {
                  void navigator.clipboard
                    ?.writeText(seriesMenu.series.name)
                    .catch(() => {});
                },
              },
              SEP,
              {
                label: "解散合集…",
                danger: true,
                onClick: () => void dissolveSeriesFromMenu(seriesMenu.series),
              },
            ]}
          />
        )}

        {/* 1.6.25：侧栏收藏夹行右键——重命名/换图标/删除以前只能靠行尾小按钮。 */}
        {collectionMenu && (
          <ContextMenu
            x={collectionMenu.x}
            y={collectionMenu.y}
            width={206}
            onClose={() => setCollectionMenu(null)}
            entries={[
              {
                label: collectionMenu.collection.isDefault
                  ? "默认收藏"
                  : collectionMenu.collection.name,
                heading: true,
              },
              {
                label: "在画廊中打开",
                onClick: () => {
                  setLooseView(false);
                  setActiveCollectionId(collectionMenu.collection.id);
                },
              },
              {
                label: "重命名…",
                onClick: () => startRenameCollection(collectionMenu.collection),
              },
              {
                label: "换图标与颜色…",
                onClick: () =>
                  setStyleEditing({
                    id: collectionMenu.collection.id,
                    x: collectionMenu.x,
                    y: collectionMenu.y,
                  }),
              },
              SEP,
              {
                label: "移入回收站",
                danger: true,
                disabled: collectionMenu.collection.isDefault,
                onClick: () => void removeCollection(collectionMenu.collection),
              },
            ]}
          />
        )}
      {queuePanelOpen && (
        <QueuePanel
          tags={tags}
          onClose={() => setQueuePanelOpen(false)}
          onNotify={notify}
          onOpenQueue={openQueue}
          onChanged={() => void loadPage(1, true, true)}
        />
      )}

      {/*
        1.4.3：影匣独立的待看目录。
        与画匣的 QueuePanel 完全分开——影匣看的是视频，画匣看的是画集，
        两边的队列不该混。这里给一个轻量面板：随机挑一批视频排队，
        点一条就播放，看完自动下一条。
      */}
      {videoQueueOpen && (
        <VideoQueuePanel
          onClose={() => setVideoQueueOpen(false)}
          onNotify={notify}
        />
      )}

      {/* 1.4.17：影匣回收站（只读影匣库的 trashed=1）。 */}
      {videoTrashOpen && (
        <VideoTrashPanel
          onClose={() => setVideoTrashOpen(false)}
          onNotify={notify}
        />
      )}

      {d2PanelOpen && (
        <D2Panel
          onClose={() => setD2PanelOpen(false)}
          onNotify={notify}
          libraryPath={library.libraryPath ?? undefined}
        />
      )}

      {collectionCreateIntent !== null && (
        <CollectionNameDialog
          busy={savingCollection}
          existingNames={collections.map((collection) => collection.name)}
          onCreate={(name) => void submitCollection(name)}
          onClose={() => {
            if (!savingCollection) setCollectionCreateIntent(null);
          }}
        />
      )}

      {importOpen && (
        <ImportDialog
          ref={importDialogRef}
          initialPaths={importSeedPaths}
          collections={collections}
          knownTags={tags}
          dragActive={dragActive}
          importing={importing}
          progress={importProgress}
          onSubmit={(payload) => void startImport(payload)}
          onClose={() => {
            setImportOpen(false);
            setImportSeedPaths([]);
          }}
          onPickFiles={() => void pickFiles()}
          onPickFolder={() => void pickFolder()}
          onNotify={notify}
        />
      )}

      {importReport && (
        <ImportResultDialog
          report={importReport}
          onClose={() => setImportReport(null)}
        />
      )}

      </div>

      {/* 非 home 标签：统一分发嵌入式面板。
          2026-11-26：面板改为「始终挂载 + hidden 显隐」，不再条件渲染卸载。
          管理员反馈标签离开再返回状态全重置（搜索词/子页签/输入草稿/进度）。
          注意：隐藏的面板仍活着，所以给有全局键盘监听的面板传 active=false，
          避免它们抢 Esc / 快捷键。 */}
      <div className="panel-tab-host" hidden={activeKind === "home"}>
        <div hidden={activeKind !== "tags"} className="panel-tab-slot">
          <TagCenter
            embedded
            active={activeKind === "tags"}
            onClose={() => onActivateTab?.("home")}
            onNotify={notify}
            onChanged={loadTags}
            onBrowseTag={browseTag}
          />
        </div>
        <div hidden={activeKind !== "trash"} className="panel-tab-slot">
          <TrashCenter
            embedded
            active={activeKind === "trash"}
            onClose={() => onActivateTab?.("home")}
            onChanged={refreshAfterTrashChange}
            onNotify={notify}
          />
        </div>
        <div hidden={activeKind !== "release"} className="panel-tab-slot">
          <ReleasePanel
            embedded
            onClose={() => onActivateTab?.("home")}
            onNotify={notify}
          />
        </div>
        <div hidden={activeKind !== "settings"} className="panel-tab-slot">
          <SettingsDialog
            embedded
            active={activeKind === "settings"}
            library={library}
            libraryOps={{
              importing,
              scanning,
              onPickFiles: () => void pickFiles(),
              onPickFolder: () => void pickFolder(),
              onRunScan: () => void runScan(false),
              onSwitchLibrary,
            }}
            collections={collections}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            detailDock={detailDock}
            onDetailDockChange={setDetailDock}
            onOpenTagCenter={() => onOpenTab?.("tags")}
            onOpenD2={() => setD2PanelOpen(true)}
            onOpenRelease={() => onOpenTab?.("release")}
            onClose={() => onActivateTab?.("home")}
          />
        </div>
        <div hidden={activeKind !== "net"} className="panel-tab-slot">
          <NetGalleryDialog
            embedded
            onClose={() => onActivateTab?.("home")}
            onDone={() => void runScan(true)}
          />
        </div>
      </div>

      {toast && <Toast toast={toast} onClose={() => setToast(null)} />}
    </LibraryActionsContext.Provider>
  );
}

function SkeletonGrid({ count = 12 }: { count?: number }) {
  return (
    <div className="archive-grid" aria-label="正在加载画集">
      {Array.from({ length: Math.max(1, Math.min(count, 96)) }).map((_, index) => (
        <div className="archive-card skeleton-card" key={index}>
          <div className="skeleton-cover" />
          <div className="archive-body">
            <div className="skeleton-line skeleton-line-title" />
            <div className="skeleton-line" />
          </div>
        </div>
      ))}
    </div>
  );
}


/** 1.6.24：图集封面轮播——不悬停就停在第一张，悬停才换（参照合集卡的 1.6.20 修法） */
function LooseSetCover({ covers }: { covers: string[] }) {
  const [index, setIndex] = useState(0);
  const [hovered, setHovered] = useState(false);
  useEffect(() => {
    if (covers.length < 2 || !hovered || motionIsOff()) return;
    const timer = window.setInterval(() => setIndex((i) => (i + 1) % covers.length), 1200);
    return () => window.clearInterval(timer);
  }, [covers.length, hovered]);
  useEffect(() => { setIndex(0); }, [covers]);
  const source = covers[index] ?? covers[0];
  const [retry, setRetry] = useState(0);
  const retryTimer = useRef<number | undefined>(undefined);
  useEffect(() => {
    setRetry(0);
    return () => window.clearTimeout(retryTimer.current);
  }, [source]);
  if (!covers.length) return <span aria-hidden="true">☁</span>;
  return (
    <span
      className="loose-set-cover-inner"
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => { setHovered(false); setIndex(0); }}
    >
      <img key={`${source}:${retry}`} src={source.startsWith("cache:") ? source.slice(6) : assetUrl(source)}
        onError={() => {
          if (retry < 3) retryTimer.current = window.setTimeout(() => setRetry(retry + 1), 1500 * 3 ** retry);
        }} alt="" loading="lazy" draggable={false} />
    </span>
  );
}