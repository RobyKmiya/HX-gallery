/**
 * 工作台多标签（P1，方案见 docs/浏览器内置阅读器方案.md）。
 *
 * 形态：顶部标签条。主页与「标签中心 / 回收站 / 发版 / 设置 / 链接下载」
 * 都是标签，共用同一个 LibraryView 实例（按 activeKind 内部分发渲染），
 * 浏览器标签：url 为空时显示 React 新页（NewTab），有 url 才挂原生子 webview。
 *
 * 关键规则：
 * - 原生子 webview 是独立 HWND，React 模态盖不住 → 任何模态打开时必须
 *   notifyModalOpen() 让浏览器 host 整体隐藏，关掉再恢复；
 * - 引擎切标签只隐藏不销毁，回来原样（登录态/滚动都在）；
 * - 关浏览器标签 = d2_embed_close，绝不碰宿主窗；
 * - 非浏览器标签共享一个 LibraryView，切标签只换 activeKind，状态不丢。
 */
import { useEffect, useRef, useState } from "react";
import { usePointerDrag } from "../usePointerDrag";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { invoke } from "@tauri-apps/api/core";
import { api } from "../api";
import type { LibraryState, NavIntent } from "../types";
import LibraryView from "./LibraryView";
import NewTab from "./NewTab";
import BookmarkManager from "./BookmarkManager";
import BookmarkMenu, { type BookmarkMenuCtx } from "./BookmarkMenu";
import ContextMenu, { SEP, item as menuItem } from "./ContextMenu";
import LibraryOverviewDialog from "./LibraryOverviewDialog";
import VideoLibraryView from "./VideoLibraryView";
import SeriesTab from "./SeriesTab";
import GalleryTab from "./GalleryTab";
import {
  DEFAULT_TAB_GROUPS,
  TAB_SETTINGS_EVENT,
  defaultGroupOf,
  detectDetachedWindow,
  detachToken,
  readPersistedTabs,
  readStartupTarget,
  readTabSettings,
  savePersistedTabs,
  type StartupTarget,
  type TabGroup,
  type TabSettings,
} from "../tabSettings";
import { EVENT_MODAL, notifyModalClose, notifyModalOpen } from "../modalBus";
import { GROUP_PALETTE } from "../theme";
import { motionIsOff, startViewTransition } from "../motion";

export interface WorkTab {
  id: string;
  kind: TabKind;
  title: string;
  /** 仅浏览器标签用：null/undefined = 新页，有值 = 加载该网址的 webview。 */
  url?: string | null;
  /** 仅 gallery 标签用：要打开的画集 id。 */
  archiveId?: number;
  /** 1.6.12：这个标签一打开就展开单画廊详情（合集里点一话）。 */
  openDetail?: boolean;
}

export type TabKind =
  | "home"
  | "gallery"
  | "series"
  | "browser"
  | "tags"
  | "video"
  | "trash"
  | "release"
  | "settings"
  | "net";

/** 单例标签：已存在时再开就召回，不重复开。其余（browser / net）可多开。 */
const SINGLETON: TabKind[] = ["home", "tags", "video", "trash", "release", "settings"];

/**
 * 1.3.1：本窗口持有的引擎 label → 引擎占位矩形左上角（相对窗口的 CSS 像素）。
 * 引擎书签栏右键（bm-context 事件）带的是工具栏 webview 内部坐标，要加上
 * 这层偏移才是宿主 React 菜单的落点；同时用它判定「这个 label 归谁」——
 * 主窗和拆出的独立窗各自只响应自己的引擎，不抢事件。
 */
const engineRects = new Map<string, { left: number; top: number }>();

const TAB_GLYPH: Record<TabKind, string> = {
  home: "🏠",
  gallery: "📖",
  series: "📚",
  browser: "🌐",
  tags: "#️⃣",
  video: "🎬",
  trash: "🗑",
  release: "🚀",
  settings: "⚙️",
  net: "⬇️",
};

const TAB_TITLE: Record<TabKind, string> = {
  home: "主页",
  gallery: "阅读",
  series: "合集",
  browser: "新页",
  tags: "标签中心",
  video: "视频库",
  trash: "回收站",
  release: "发版",
  settings: "设置",
  net: "链接下载",
};

const KNOWN_KINDS = Object.keys(TAB_TITLE) as TabKind[];

function isTabKind(value: string): value is TabKind {
  return (KNOWN_KINDS as string[]).includes(value);
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/**
 * 窗口控制三键图标：— □ ✕。
 *
 * 以前用文字字形（分别是破折号、空心方框字符、✕），三者粗细/基线各不相同，
 * 排在一起明显不齐。改成同一 10×10 视口的描边路径，笔画统一 1.5，
 * 大小一致、基线一致（2026-11-28 反馈「控制三键太丑」）。
 */
function WindowControlIcon({ kind }: { kind: "min" | "max" | "close" }) {
  const common = {
    width: 11,
    height: 11,
    viewBox: "0 0 10 10",
    fill: "none",
    stroke: "currentColor",
    // 1.7：比系统默认（1px）粗一档，但不到「胖」的程度——用户要的「加粗不过粗」。
    strokeWidth: 1.7,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true,
  };
  if (kind === "min") {
    return (
      <svg {...common}>
        <path d="M1 5h8" />
      </svg>
    );
  }
  if (kind === "max") {
    return (
      <svg {...common}>
        <rect x="1.1" y="1.1" width="7.8" height="7.8" rx="0.9" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="M1.6 1.6l6.8 6.8M8.4 1.6l-6.8 6.8" />
    </svg>
  );
}

/** M5③：拆窗数据在主窗写入 localStorage，新窗按 token 读回（避免中文标题走 URL 编码失真）。 */
export const DETACH_KEY_PREFIX = "huaxia.detached.";

/** initialTabs() 与 initialActiveId() 会各调一次，token 只能消费一遍，故缓存。 */
let detachedTabCache: { done: true; tab: WorkTab | null } | null = null;

function readDetachedTab(): WorkTab | null {
  if (detachedTabCache) return detachedTabCache.tab;
  let result: WorkTab | null = null;
  try {
    const token = detachToken();
    if (!token) return null;
    const raw = window.localStorage.getItem(`${DETACH_KEY_PREFIX}${token}`);
    if (!raw) return null;
    const tab = JSON.parse(raw) as Partial<WorkTab>;
    window.localStorage.removeItem(`${DETACH_KEY_PREFIX}${token}`);
    if (!tab.id || typeof tab.kind !== "string" || !isTabKind(tab.kind)) return null;
    result = {
      id: tab.id,
      kind: tab.kind,
      title: tab.title ?? TAB_TITLE[tab.kind],
      url: tab.url ?? null,
      archiveId: typeof tab.archiveId === "number" ? tab.archiveId : undefined,
    };
  } catch {
    result = null;
  } finally {
    detachedTabCache = { done: true, tab: result };
  }
  return result;
}

/** 启动时决定初始标签集合：拆窗标签 / 主页 / 上次的完整标签快照 / 指定收藏。 */
function initialTabs(): WorkTab[] {
  const detached = readDetachedTab();
  if (detached) return [detached];
  // 拆出的新窗是「一个标签独立成窗」，**绝不能**回退到主窗的持久化快照：
  // 否则会把主窗的 browser 标签全复制过来，每个都往新窗身上挂一个原生引擎，
  // 新窗直接卡死（2026-11-28 实机反馈）。token 没读到就只给一个主页。
  if (detectDetachedWindow()) {
    return [{ id: "home", kind: "home", title: TAB_TITLE.home }];
  }
  const settings = readTabSettings();
  if (settings.startupMode === "last") {
    const persisted = readPersistedTabs();
    if (persisted) {
      // A4：优先完整快照（含 browser 的 url / gallery 的 archiveId）。
      if (persisted.tabs?.length) {
        const restored = persisted.tabs
          .filter((tab) => isTabKind(tab.kind))
          .filter(
            (tab) =>
              // gallery 必须有合法 archiveId；browser 允许空 url（新页）。
              (tab.kind !== "gallery" ||
                (typeof tab.archiveId === "number" && tab.archiveId > 0)),
          )
          .slice(0, 12)
          .map((tab) => ({
            id: tab.id,
            kind: tab.kind as TabKind,
            title: tab.title || TAB_TITLE[tab.kind as TabKind],
            url: tab.url ?? null,
            archiveId: tab.archiveId,
          }));
        if (restored.length) {
          // 保证主页总在（home 标签不可关）。
          if (!restored.some((tab) => tab.kind === "home")) {
            restored.unshift({
              id: "home",
              kind: "home",
              title: TAB_TITLE.home,
              url: null,
              archiveId: undefined,
            });
          }
          return restored;
        }
      }
      // 老数据兜底：只有 kinds 字符串数组。
      const kinds = persisted.kinds
        .filter(
          (kind): kind is TabKind =>
            isTabKind(kind) && kind !== "browser" && kind !== "gallery",
        )
        .filter((kind, index, list) => kind === "home" || list.indexOf(kind) === index);
      const ordered = (["home"] as TabKind[])
        .concat(kinds.filter((kind) => kind !== "home"))
        .slice(0, 8);
      return ordered.map((kind) => ({
        id: kind,
        kind,
        title: TAB_TITLE[kind],
      }));
    }
  }
  return [{ id: "home", kind: "home", title: TAB_TITLE.home }];
}

function initialActiveId(tabs: WorkTab[]): string {
  if (detectDetachedWindow()) {
    return tabs[0]?.id ?? "home";
  }
  const settings = readTabSettings();
  if (settings.startupMode === "last") {
    const persisted = readPersistedTabs();
    if (persisted) {
      // 新快照存的是 tab.id；老数据存的是 kind，两种都兼容。
      const byId = tabs.find((tab) => tab.id === persisted.active);
      if (byId) return byId.id;
      const byKind = tabs.find((tab) => tab.kind === persisted.active);
      if (byKind) return byKind.id;
    }
  }
  return tabs[0]?.id ?? "home";
}

function BrowserHost({
  url,
  visible,
  home,
  onHome,
  onClosed,
}: {
  url: string;
  visible: boolean;
  /** 工具栏 ⌂ 指向：huaxia:newtab（回画匣新页）或 bing 网址。 */
  home: string;
  onHome: () => void;
  /** 引擎把内嵌浏览器整个拆掉时（Ctrl+W 关最后一个标签），壳把这个标签一并关。 */
  onClosed: () => void;
}) {
  const holderRef = useRef<HTMLDivElement>(null);
  const [label, setLabel] = useState<string | null>(null);
  const modalCount = useRef(0);
  const [modalTick, setModalTick] = useState(0);
  /**
   * A4 恢复优化：只有「被激活过」的网页标签才真正创建引擎。
   *
   * 启动时如果一次恢复 5 个带网址的标签，等于同时建 5 个 WebView2 子进程，
   * 又慢又容易卡（2026-11-28 拆窗卡死的同一类问题）。这里让它懒到第一次
   * 可见时才挂载；一旦挂上就不再销毁，保持「切标签只隐藏」的既有语义。
   */
  const [everVisible, setEverVisible] = useState(visible);
  useEffect(() => {
    if (visible) setEverVisible(true);
  }, [visible]);
  /** onHome/onClosed 每次渲染都是新函数，用 ref 挡住重复订阅。 */
  const onHomeRef = useRef(onHome);
  onHomeRef.current = onHome;
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;

  // 引擎生命周期：挂载/换址时开，卸载时拆（切标签不卸载，只切 visible）。
  // 未被激活过的标签先不建引擎（见 everVisible 注释）。
  useEffect(() => {
    if (!everVisible) return;
    let dead = false;
    let mine: string | null = null;
    setLabel(null);
    void (async () => {
      try {
        // home 按设置走：默认 huaxia:newtab（⌂ 发事件 → 主窗切回新页），
        // 而不是把 e-hentai 当成主页（管理员 2026-11-25 反馈的小房子问题）。
        // 先量占位矩形再开引擎：Rust 从第一帧就把工具栏摆到位。
        // 以前不传，Rust 用 (0,0)+900px 建工具栏，首次 embed_sync 又必失败，
        // 顶栏会错位并列 ~800ms（管理员 2026-11-26 截图）。
        const rectEl = holderRef.current;
        const rect = rectEl?.getBoundingClientRect();
        // 宿主由 Rust 侧自动取「发起调用的窗口」（命令注入 Window），
        // 前端不再传 label——谁调用就挂谁，主窗和新窗各归各位。
        const opened = await api.d2EmbedOpen({
          url,
          adblock: true,
          home,
          rect: rect
            ? { x: rect.left, y: rect.top, w: rect.width, h: rect.height }
            : undefined,
        });
        if (dead) {
          void api.d2EmbedClose(opened).catch(() => {});
          return;
        }
        mine = opened;
        setLabel(opened);
      } catch {
        // 引擎开不了就留白（P2 会把失败提示接进标签条）
      }
    })();
    return () => {
      dead = true;
      if (mine) {
        void api.d2EmbedClose(mine).catch(() => {});
        engineRects.delete(mine);
      }
    };
  }, [url, everVisible]);

  // 工具栏 ⌂ → 主窗把该标签切回「画匣新页」（卸载 webview，由 React 接管）。
  useEffect(() => {
    if (!label) return;
    let dead = false;
    let unlisten: (() => void) | null = null;
    void listen<string>("huaxia://newtab", (event) => {
      if (event.payload === label) onHomeRef.current();
    }).then((un) => {
      if (dead) un();
      else unlisten = un;
    });
    return () => {
      dead = true;
      if (unlisten) unlisten();
    };
  }, [label]);

  // 引擎把内嵌浏览器整个拆掉（Ctrl+W 关掉最后一个内容标签）→ 壳把这个
  // 网页标签一并关掉，否则标签还挂着、内容区只剩一块黑（1.1.96）。
  // 注意自己拆（onClose / ⌂）也会走到 embed_close：closeTab 对已移除的
  // 标签是空操作，重复触发无害。
  useEffect(() => {
    if (!label) return;
    let dead = false;
    let unlisten: (() => void) | null = null;
    void listen<string>("huaxia://browser-closed", (event) => {
      if (event.payload === label) onClosedRef.current();
    }).then((un) => {
      if (dead) un();
      else unlisten = un;
    });
    return () => {
      dead = true;
      if (unlisten) unlisten();
    };
  }, [label]);

  // 只同步可见引擎。相同矩形不重复过桥，窗口拖动期间每帧最多量一次。
  useEffect(() => {
    const el = holderRef.current;
    if (!el || !label || !visible || modalCount.current > 0) return;
    let last = "";
    let frame = 0;
    const sync = () => {
      frame = 0;
      if (document.hidden) return;
      const { left: x, top: y, width: w, height: h } = el.getBoundingClientRect();
      if (!w || !h) return;
      const key = [x, y, w, h, window.devicePixelRatio].join(":");
      if (last === key) return;
      last = key;
      engineRects.set(label, { left: x, top: y });
      void api.d2EmbedSync({ label, x, y, w, h }).catch(() => {
        if (last === key) last = "";
      });
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(sync); };
    const observer = new ResizeObserver(schedule);
    observer.observe(el);
    window.addEventListener("resize", schedule);
    document.addEventListener("visibilitychange", schedule);
    const timer = window.setInterval(schedule, 1800);
    schedule();
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("visibilitychange", schedule);
      window.clearInterval(timer);
      cancelAnimationFrame(frame);
    };
  }, [label, visible, modalTick]);

  // 显隐 = 标签激活 且 没有模态挡着。
  useEffect(() => {
    if (!label) return;
    const visibleNow = visible && modalCount.current === 0;
    void api.d2EmbedShow({ label, visible: visibleNow }).catch(() => {});
  }, [label, visible, modalTick]);

  // 模态事件 → 隐藏/恢复浏览器。
  useEffect(() => {
    const onModal = (event: Event) => {
      const open = (event as CustomEvent).detail?.open === true;
      modalCount.current = Math.max(0, modalCount.current + (open ? 1 : -1));
      setModalTick((tick) => tick + 1);
    };
    window.addEventListener(EVENT_MODAL, onModal);
    return () => window.removeEventListener(EVENT_MODAL, onModal);
  }, []);

  return (
    <div
      ref={holderRef}
      className="browser-host"
      style={{
        position: "absolute",
        inset: 0,
        visibility: visible && label ? "visible" : "hidden",
      }}
    />
  );
}

export default function WorkspaceTabs({
  library,
  onLibraryChanged,
  onSwitchLibrary,
}: {
  library: LibraryState;
  onLibraryChanged: () => Promise<LibraryState>;
  onSwitchLibrary: () => void;
}) {
  const [settings, setSettings] = useState<TabSettings>(() => readTabSettings());
  const [tabs, setTabs] = useState<WorkTab[]>(() => initialTabs());
  const [activeId, setActiveId] = useState(() => initialActiveId(initialTabs()));
  // M5①：标签分组。从持久化的 groupOf/groups 恢复，老数据走默认方案。
  const [groups, setGroups] = useState<TabGroup[]>(() => {
    const saved = readPersistedTabs();
    return saved?.groups?.length ? saved.groups : DEFAULT_TAB_GROUPS.map((g) => ({ ...g }));
  });
  const [groupOf, setGroupOf] = useState<Record<string, string>>(() => {
    const saved = readPersistedTabs();
    return saved?.groupOf ?? {};
  });
  /** 标签右键菜单：定位 + 目标 tab。 */
  const [tabMenu, setTabMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  /** 组色块右键菜单（Edge 式：改名/换色/新建/取消组合/关组/移窗/删组）。 */
  const [groupMenu, setGroupMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  /** 原生拖拽影子：窗口位置/缩放缓存 + 是否已浮出（用于幂等收尾）。 */
  const ghostGeomRef = useRef<{ ox: number; oy: number; scale: number } | null>(null);
  const ghostShownRef = useRef(false);
  /** 拖拽跟手：被拖标签按指针位移平移（起点 = 按下时的指针位置）。 */
  const dragStartRef = useRef<{ x: number; y: number } | null>(null);
  /**
   * 拖拽中的高频视觉反馈全部**直接操作 DOM**，不走 React state：
   * 每次指针移动都 setState 会以 60fps 重渲染整条标签栏（含 LibraryView），
   * 「创建新标签后立马拖动明显卡顿」的元凶就是它（2026-11-29 实机反馈）。
   */
  const dragFollowElRef = useRef<HTMLElement | null>(null);
  /** 最近一次「鼠标是否悬在主窗上」的命中结果（松手时决定合并还是拆窗）。 */
  const dragHoverMainRef = useRef(false);
  /** 松手拆窗时是否真的拆（独立窗单标签拖到空白 = 取消，不拆）。 */
  const canDetachRef = useRef(false);
  /** A4/A7：当前是否为拆出的独立窗（带 ?detach=token）。 */
  const isDetachedWindow = detectDetachedWindow();
  // 1.5.32 item2: reveal the hidden-created detached window after first paint.
  useEffect(() => {
    if (!isDetachedWindow) return;
    const timer = window.setTimeout(() => {
      void invoke("reveal_detached_window").catch(() => undefined);
    }, 80);
    return () => window.clearTimeout(timer);
  }, [isDetachedWindow]);
  /** 启动目标只在首帧算一次。 */
  const startupTargetRef = useRef<StartupTarget | null>(readStartupTarget(readTabSettings()));
  /** 启动遮罩：仅首帧按设置决定，之后点一下揭开。 */
  const [masked, setMasked] = useState(() => readTabSettings().masked);
  /** 新页发来的导航意图（真正筛选在 LibraryView 里做）。 */
  const [navRequest, setNavRequest] = useState<(NavIntent & { token: number }) | null>(null);
  const hydratedRef = useRef(false);

  const activeTab = tabs.find((tab) => tab.id === activeId) ?? tabs[0];
  const libraryVisible = activeTab?.kind !== "browser" && activeTab?.kind !== "video";
  /** LibraryView 内部据此分发：browser 激活时它被隐藏，给个 home 占位即可。 */
  const reactKind = activeTab && activeTab.kind !== "browser" ? activeTab.kind : "home";
  const browserCount = tabs.filter((tab) => tab.kind === "browser").length;

  // 切标签后要通知阅读器重算「沉浸态是否还该藏标签条」。
  // 隐藏的 gallery 标签里 Reader 仍在挂载，它的可见性随 activeId 变化，
  // 而阅读器自己感知不到（visibility 变化不触发任何 effect）——2026-12-06
  // 管理员「返回主页黑屏 / 顶部标签条消失」就是这个顺序问题。
  useEffect(() => {
    window.dispatchEvent(new Event("huaxia:active-tab-change"));
  }, [activeId]);

  // 设置面板改完 → 壳重读（新开标签行为 / 启动页立即对后续生效）。
  useEffect(() => {
    const onSettings = () => setSettings(readTabSettings());
    window.addEventListener(TAB_SETTINGS_EVENT, onSettings);
    return () => window.removeEventListener(TAB_SETTINGS_EVENT, onSettings);
  }, []);

  // A7：独立窗「合并回主窗」→ 主窗读 token 还原标签（不跨窗拖拽的替代方案）。
  useEffect(() => {
    if (isDetachedWindow) return;
    let dead = false;
    let unlisten: (() => void) | null = null;
    void listen<string>("huaxia://reattach-tab", (event) => {
      const token = event.payload;
      try {
        const raw = window.localStorage.getItem(`${DETACH_KEY_PREFIX}${token}`);
        window.localStorage.removeItem(`${DETACH_KEY_PREFIX}${token}`);
        if (!raw) return;
        const tab = JSON.parse(raw) as Partial<WorkTab>;
        if (!tab.kind || !isTabKind(tab.kind)) return;
        if (tab.kind === "browser" && tab.url) {
          openUrlTab(tab.url);
        } else {
          openTab(tab.kind, tab.title, true, tab.archiveId);
        }
      } catch {
        // 合并失败就忽略，用户还能从新窗重新操作。
      }
    }).then((un) => {
      if (dead) un();
      else unlisten = un;
    });
    return () => {
      dead = true;
      if (unlisten) unlisten();
    };
    // openTab/openUrlTab 用 ref 里的 tabs/settings，这里只需订阅一次。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDetachedWindow]);

  // 标签集合落盘（跳过首帧，避免用默认主页覆盖「上次的标签」）。
  // A4：写完整快照；「退出时彻底关闭」开关打开时写空态；拆出的新窗不覆盖主窗快照。
  useEffect(() => {
    if (!hydratedRef.current) {
      hydratedRef.current = true;
      return;
    }
    if (isDetachedWindow) return; // 新窗标签独立，绝不写回共享的持久化快照。
    const clear = settings.clearTabsOnExit;
    savePersistedTabs({
      kinds: clear ? [] : tabs.map((tab) => tab.kind),
      active: clear ? "home" : activeId,
      groups,
      groupOf,
      tabs: clear
        ? []
        : tabs.map((tab) => ({
            id: tab.id,
            kind: tab.kind,
            title: tab.title,
            url: tab.url ?? null,
            archiveId: tab.archiveId,
          })),
    });
  }, [tabs, activeId, groups, groupOf, settings.clearTabsOnExit]);

  /** 统一开标签入口：单例已存在则召回；可多开的按「新开页行为」决定新建还是复用。 */
  const openTab = (
    kind: TabKind,
    title?: string,
    forceNew = false,
    archiveId?: number,
    openDetail = false,
  ) => {
    // gallery 标签永远新开：每本画集要独立 Reader 实例，不能被「复用」合并。
    const replaceable =
      kind !== "gallery" &&
      (SINGLETON.includes(kind) || (!forceNew && settings.newBehavior === "reuse"));
    if (!forceNew && replaceable) {
      const existing = tabs.find((tab) => tab.kind === kind);
      if (existing) {
        setActiveId(existing.id);
        return existing.id;
      }
    }
    const id = `${kind}-${Date.now().toString(36)}${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    const count = tabs.filter((tab) => tab.kind === kind).length;
    const name =
      title ?? (count > 0 ? `${TAB_TITLE[kind]} ${count + 1}` : TAB_TITLE[kind]);
    setTabs((prev) => [...prev, { id, kind, title: name, archiveId, openDetail }]);
    setActiveId(id);
    return id;
  };

  /** 点开画集：新开一个 gallery 标签，主页原样保留。 */
  const openGallery = (card: { id: number; title: string }) => {
    openTab("gallery", card.title || `画集 ${card.id}`, true, card.id);
  };

  /**
   * 1.4.20：双击合集开独立标签页（管理员点名「双击合集直接开新页，
   * 展示合集内画廊卡片封面，合集内拖拽改变画廊排序」）。
   *
   * 复用 gallery 标签的 archiveId 字段存合集 id，另用 kind="series" 区分。
   */
  const openSeriesTab = (series: { id: number; name: string }) => {
    openTab("series", series.name || `合集 ${series.id}`, true, series.id);
  };

  const addBrowserTab = () => {
    const id = `browser-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    // 「新标签打开」设为 Bing 就直接开 bing，否则开画匣新页（默认）。
    const bing = settings.newTabPage === "bing";
    const title = bing
      ? "bing.com"
      : browserCount === 0
        ? "新页"
        : `新页 ${browserCount + 1}`;
    setTabs((prev) => [
      ...prev,
      { id, kind: "browser", title, url: bing ? "https://www.bing.com/" : null },
    ]);
    setActiveId(id);
    return id;
  };

  /** 分组菜单：改名。 */
  const renameGroup = (id: string, title: string) => {
    const next = title.trim();
    if (!next) return;
    setGroups((prev) => prev.map((group) => (group.id === id ? { ...group, title: next } : group)));
  };

  /** 分组菜单：换色（色值一律取自 theme.ts 的色板）。 */
  const recolorGroup = (id: string, color: string) => {
    setGroups((prev) => prev.map((group) => (group.id === id ? { ...group, color } : group)));
  };

  /** 分组菜单：在组内新建一个网页标签，并把它归到该组。 */
  const addTabIntoGroup = (groupId: string) => {
    const newId = addBrowserTab();
    setGroupOf((prev) => ({ ...prev, [newId]: groupId }));
    setGroups((prev) =>
      prev.map((group) => (group.id === groupId ? { ...group, collapsed: false } : group)),
    );
  };

  /** 分组菜单：把组内标签全部移回默认分组（等价 Edge 的「取消组合」）。 */
  const ungroupAll = (groupId: string) => {
    const members = tabs.filter((tab) => groupIdOf(tab) === groupId);
    setGroupOf((prev) => {
      const next = { ...prev };
      for (const tab of members) {
        const fallback = defaultGroupOf(tab.kind);
        if (fallback === groupId) continue;
        next[tab.id] = fallback;
      }
      return next;
    });
  };

  /** 分组菜单：关闭组内全部标签（主页保留，它不可关）。 */
  const closeGroupTabs = (groupId: string) => {
    const members = tabs.filter((tab) => groupIdOf(tab) === groupId && tab.kind !== "home");
    for (const tab of members) closeTab(tab.id);
  };

  /** 详情页「源链接」等外部请求：直接开一个带地址的网页标签。 */
  const openUrlTab = (url: string) => {
    const id = `browser-${Date.now().toString(36)}${Math.random()
      .toString(36)
      .slice(2, 6)}`;
    setTabs((prev) => [
      ...prev,
      { id, kind: "browser", title: hostOf(url), url },
    ]);
    setActiveId(id);
  };

  // 引擎 Ctrl+T / 弹窗 about:blank → 外壳开自己的「新页」标签（不用 URL）。
  // ref 保新：事件监听只挂一次，别把首帧的 addBrowserTab 闭包冻在里面。
  const addBrowserTabRef = useRef(addBrowserTab);
  addBrowserTabRef.current = addBrowserTab;
  useEffect(() => {
    const handler = (event: Event) => {
      const url = (event as CustomEvent<string>).detail;
      if (url === "huaxia:newtab" || url === "about:blank") {
        addBrowserTabRef.current();
        return;
      }
      if (typeof url === "string" && /^https?:\/\//.test(url)) openUrlTab(url);
    };
    window.addEventListener("huaxia:open-url-tab", handler);
    return () => window.removeEventListener("huaxia:open-url-tab", handler);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 引擎 Ctrl+Tab → 循环切换工作台标签（内嵌引擎里只有一个内容标签，
  // 切内层看不到变化；外壳标签才是用户感知的「标签页」。1.1.100）。
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  useEffect(() => {
    let dead = false;
    let unlisten: (() => void) | null = null;
    void listen<number>("huaxia://cycle-tab", (event) => {
      const list = tabsRef.current;
      if (list.length < 2) return;
      const index = list.findIndex((tab) => tab.id === activeIdRef.current);
      if (index < 0) return;
      const step = event.payload > 0 ? 1 : -1;
      const next = list[(index + step + list.length) % list.length];
      if (next) setActiveId(next.id);
    }).then((un) => {
      if (dead) un();
      else unlisten = un;
    });
    return () => {
      dead = true;
      if (unlisten) unlisten();
    };
  }, []);

  /** 新页里输入网址 / 小房子回新页：url=null 时退回 React 新页。 */
  const setTabUrl = (id: string, url: string | null) => {
    setTabs((prev) =>
      prev.map((tab) =>
        tab.id === id
          ? { ...tab, url, title: url ? hostOf(url) : TAB_TITLE.browser }
          : tab,
      ),
    );
  };

  /** 新页点画匣入口：切回主页并投递筛选意图。 */
  const navigate = (intent: NavIntent) => {
    setNavRequest({ ...intent, token: Date.now() });
    openTab("home");
  };

  // M6②：引擎右键「在画匣搜索标签」→ 切回主页并落搜索词。
  // navigate 闭包随渲染变化，用 ref 保证监听里拿到的是最新版本。
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;

  /**
   * M6：引擎书签栏右键/文件夹点击 → 宿主 React 管理面板。
   *
   * 为什么不在引擎里弹：工具栏 webview 只有 38/66px 高，任何弹层都会被
   * 窗口边界裁掉（管理员 2026-11-29 反馈「右键菜单被网页内容遮挡完」）。
   * 原生子 webview 永远画在 React 之上，所以弹面板前必须先 d2EmbedShow(false)
   * 隐藏引擎，关闭时再恢复——和「切标签/模态让位」同一套机制。
   */
  const [bmManager, setBmManager] = useState<{ label: string; folderId: string | null } | null>(
    null,
  );
  useEffect(() => {
    let dead = false;
    let unlisten: (() => void) | null = null;
    void listen<{ label: string; folderId?: string }>("huaxia://bm-manage", (event) => {
      const payload = event.payload;
      if (!payload?.label) return;
      void api.d2EmbedShow({ label: payload.label, visible: false }).catch(() => {});
      setBmManager({ label: payload.label, folderId: payload.folderId || null });
    }).then((un) => {
      if (dead) un();
      else unlisten = un;
    });
    return () => {
      dead = true;
      if (unlisten) unlisten();
    };
  }, []);

  /** 1.3.1：bm-context 菜单开着时「管理收藏…」会接手隐藏中的引擎，防止双重恢复。 */
  const bmManagerRef = useRef<{ label: string; folderId: string | null } | null>(null);
  bmManagerRef.current = bmManager;
  const [bmPanelOpen, setBmPanelOpen] = useState(false);

  /* ---------- M2.1 / M2.2 / M2.5 / M2.3：标签与内容层的动效状态 ---------- */
  /** 新开的标签：挂 .is-new 播宽度展开，260ms 后摘掉。 */
  const [freshTabIds, setFreshTabIds] = useState<string[]>([]);
  const seenTabIdsRef = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (seenTabIdsRef.current === null) {
      // 首次挂载：已有的标签不算「新开」，否则一启动整排标签都在展开。
      seenTabIdsRef.current = new Set(tabs.map((tab) => tab.id));
      return;
    }
    const seen = seenTabIdsRef.current;
    const fresh: string[] = [];
    for (const tab of tabs) {
      if (!seen.has(tab.id)) {
        seen.add(tab.id);
        fresh.push(tab.id);
      }
    }
    if (fresh.length === 0) return;
    setFreshTabIds((prev) => [...prev, ...fresh]);
    const timer = window.setTimeout(
      () => setFreshTabIds((prev) => prev.filter((id) => !fresh.includes(id))),
      260,
    );
    return () => window.clearTimeout(timer);
  }, [tabs]);

  /** 正在关闭的标签：先塌缩 160ms，再真正从列表里移除。 */
  const [closingTabIds, setClosingTabIds] = useState<string[]>([]);
  /** 正在折叠的分组：成员先「缩进组头」120ms，再真正隐藏。 */
  const [collapsingGroupIds, setCollapsingGroupIds] = useState<string[]>([]);

  /** M2.3：标签切换方向（往右 is-forward / 往左 is-back），只做新内容进场。 */
  const prevActiveRef = useRef(activeId);
  const [paneDir, setPaneDir] = useState<"" | "is-forward" | "is-back">("");
  useEffect(() => {
    const prev = prevActiveRef.current;
    prevActiveRef.current = activeId;
    if (prev === activeId) return;
    const from = tabs.findIndex((tab) => tab.id === prev);
    const to = tabs.findIndex((tab) => tab.id === activeId);
    if (from < 0 || to < 0) return;
    setPaneDir(to > from ? "is-forward" : "is-back");
    const timer = window.setTimeout(() => setPaneDir(""), 220);
    return () => window.clearTimeout(timer);
  }, [activeId, tabs]);

  /** M2.10：拆窗时源标签先「抽走」（scale 0.92 + 变淡），空位再合拢。 */
  const [detachingTabIds, setDetachingTabIds] = useState<string[]>([]);
  /** M2.11：标签条滚到最右时去掉右缘渐隐。 */
  const tabsScrollRef = useRef<HTMLDivElement | null>(null);
  const [tabsAtEnd, setTabsAtEnd] = useState(false);
  useEffect(() => {
    const el = tabsScrollRef.current;
    if (!el) return;
    let timer = 0;
    const update = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        setTabsAtEnd(el.scrollLeft + el.clientWidth >= el.scrollWidth - 4);
      }, 100);
    };
    update();
    el.addEventListener("scroll", update, { passive: true });
    return () => {
      window.clearTimeout(timer);
      el.removeEventListener("scroll", update);
    };
  }, [tabs.length]);
  const [bmCtx, setBmCtx] = useState<BookmarkMenuCtx | null>(null);
  const [bmBarVisible, setBmBarVisible] = useState(false);
  /** 1.3.2：外壳页面空白区统一右键菜单。 */
  const [shellMenu, setShellMenu] = useState<{ x: number; y: number } | null>(null);
  const [overviewOpen, setOverviewOpen] = useState(false);
  useEffect(() => {
    const onShellContext = (event: Event) => {
      const detail = (event as CustomEvent<{ x: number; y: number }>).detail;
      if (!detail) return;
      setShellMenu({ x: detail.x, y: detail.y });
    };
    window.addEventListener("huaxia:shell-context", onShellContext);
    return () => window.removeEventListener("huaxia:shell-context", onShellContext);
  }, []);

  // 1.3.6 M7-B3：库概览点影匣收藏夹 → 开视频库并按它筛选（archiveId 借放收藏夹 id）。
  useEffect(() => {
    const onOpenVideoCollection = (event: Event) => {
      const collectionId = Number((event as CustomEvent<number>).detail);
      openTab("video", "视频库", true, collectionId > 0 ? collectionId : undefined);
    };
    window.addEventListener("huaxia:open-video-collection", onOpenVideoCollection);
    return () => window.removeEventListener("huaxia:open-video-collection", onOpenVideoCollection);
  }, [openTab]);

  // 1.3.3：标签/分组/外壳右键菜单打开时让引擎让位——原生子 webview 永远盖在
  // React 之上，不让位的话菜单下半截会被网页内容遮掉（管理员截图反馈）。
  // 复用 modalBus：BrowserHost 收到 open=true 就 d2EmbedShow(false)。
  useEffect(() => {
    if (!tabMenu && !groupMenu && !shellMenu) return;
    notifyModalOpen();
    return () => notifyModalClose();
  }, [tabMenu, groupMenu, shellMenu]);
  useEffect(() => {
    let dead = false;
    let unlisten: (() => void) | null = null;
    void listen<{
      label: string;
      kind: "bar" | "folder" | "item";
      id?: string;
      folderId?: string;
      x?: number;
      y?: number;
    }>("huaxia://bm-context", (event) => {
      const payload = event.payload;
      if (!payload?.label) return;
      // 只响应自己窗口持有的引擎（主窗 / 拆出的独立窗各归各位）。
      const rect = engineRects.get(payload.label);
      if (!rect) return;
      void api.d2EmbedShow({ label: payload.label, visible: false }).catch(() => {});
      void api.browserSettingsGet().then((settings) => {
        setBmBarVisible(settings.bookmarkBarAlways === true);
      }).catch(() => {});
      setBmCtx({
        kind: payload.kind,
        x: rect.left + (payload.x ?? 0),
        y: rect.top + (payload.y ?? 0),
        folderId: payload.folderId || null,
        itemId: payload.id || null,
        engineLabel: payload.label,
      });
    }).then((un) => {
      if (dead) un();
      else unlisten = un;
    });
    return () => {
      dead = true;
      if (unlisten) unlisten();
    };
  }, []);
  useEffect(() => {
    let dead = false;
    let unlisten: (() => void) | null = null;
    void listen<string>("huaxia://search-tag", (event) => {
      const text = String(event.payload || "").trim();
      if (!text) return;
      navigateRef.current({ kind: "search", text });
    }).then((un) => {
      if (dead) un();
      else unlisten = un;
    });
    return () => {
      dead = true;
      if (unlisten) unlisten();
    };
  }, []);

  /** 1.3.3：最近关闭的标签栈（Ctrl+Shift+T 恢复，Edge 语义）。 */
  const closedTabsRef = useRef<WorkTab[]>([]);
  /**
   * 关标签。
   *
   * `fallbackId` 是「关掉之后落到哪个标签」，默认落到最后一个。
   * 2026-12-06 之前这里在 `setTabs` 的 updater 里顺手 `setActiveId`，
   * 而侧键返回的调用方外层又写了一次 `setActiveId("home")` —— 两个更新抢先后，
   * 实测落点变成相邻的合集标签而不是主页（管理员说的「返回主页界面不对」）。
   * 现在只有一个落点，由调用方明确指定。
   */
  const closeTab = (id: string, fallbackId?: string) => {
    if (id === "home") return;
    const closed = tabs.find((tab) => tab.id === id);
    if (closed) {
      closedTabsRef.current = [closed, ...closedTabsRef.current].slice(0, 20);
    }
    const next = tabs.filter((tab) => tab.id !== id);
    const commit = () => {
      setTabs(next);
      if (activeId === id) {
        setActiveId(fallbackId ?? next[next.length - 1]?.id ?? "home");
      }
    };
    // M2.2：先塌缩 160ms，再真正移除（off 档直接移除）。
    if (motionIsOff()) {
      commit();
      return;
    }
    setClosingTabIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
    window.setTimeout(() => {
      setClosingTabIds((prev) => prev.filter((entry) => entry !== id));
      // M6.17：退出阅读时舞台缩回那张卡片（反向共享元素），网格从后退中回来。
      const stage = document.querySelector<HTMLElement>(".reader-stage");
      const cardImg =
        closed?.kind === "gallery" && typeof closed.archiveId === "number"
          ? document.querySelector<HTMLElement>(
              `[data-card-id="${closed.archiveId}"] .archive-cover img`,
            )
          : null;
      if (!stage || !cardImg) {
        commit();
        return;
      }
      const clear = () => {
        stage.style.viewTransitionName = "";
        cardImg.style.viewTransitionName = "";
      };
      void startViewTransition(() => {
        stage.style.viewTransitionName = "";
        cardImg.style.viewTransitionName = "hx-reader-stage";
        commit();
      }).then(clear, clear);
    }, 160);
  };

  const restoreClosedTab = () => {
    const tab = closedTabsRef.current.shift();
    if (!tab) return;
    if (tab.kind === "browser") {
      if (tab.url) openUrlTab(tab.url);
      else addBrowserTab();
      return;
    }
    openTab(tab.kind, tab.title, true, tab.archiveId);
  };

  /** 1.3.3：Edge 常用快捷键（按官方文档补齐）。只在 React 外壳生效；
   *  网页内容里的 Ctrl+Tab 等由引擎原生拦截器负责，不会双触发。 */
  const shortcutActionsRef = useRef({ tabs, activeId, openTab, openUrlTab, addBrowserTab, setActiveId, closeTab, restoreClosedTab });
  shortcutActionsRef.current = { tabs, activeId, openTab, openUrlTab, addBrowserTab, setActiveId, closeTab, restoreClosedTab };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const mod = event.ctrlKey || event.metaKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      const actions = shortcutActionsRef.current;
      const target = event.target as HTMLElement | null;
      const typing = target?.closest("input, textarea, select, [contenteditable='true']");

      // Ctrl+1~8 切到第 n 个标签，Ctrl+9 切到最后一个（Edge 规则）。
      if (/^[1-9]$/.test(event.key) && !event.shiftKey && !event.altKey) {
        if (typing) return;
        const index = event.key === "9" ? actions.tabs.length - 1 : Number(event.key) - 1;
        const tab = actions.tabs[index];
        if (tab) {
          event.preventDefault();
          actions.setActiveId(tab.id);
        }
        return;
      }
      // Ctrl+Shift+T 恢复最近关闭的标签。
      if (event.shiftKey && key === "t") {
        event.preventDefault();
        actions.restoreClosedTab();
        return;
      }
      // Ctrl+Shift+B 显示/隐藏收藏夹栏。
      if (event.shiftKey && key === "b") {
        event.preventDefault();
        void (async () => {
          const settings: Record<string, unknown> = await api
            .browserSettingsGet()
            .catch(() => ({} as Record<string, unknown>));
          await api.browserSettingsSet({
            bookmarkBarAlways: settings.bookmarkBarAlways !== true,
          }).catch(() => {});
        })();
        return;
      }
      // Ctrl+Shift+O 打开收藏管理（Edge 语义）。
      if (event.shiftKey && key === "o") {
        event.preventDefault();
        setBmPanelOpen(true);
        return;
      }
      // Ctrl+D 收藏当前网页。
      if (!event.shiftKey && key === "d") {
        const active = actions.tabs.find((tab) => tab.id === actions.activeId);
        if (active?.kind === "browser" && active.url) {
          event.preventDefault();
          void (async () => {
            const { addBookmarkTo, refreshEngineBookmarks } = await import("../bookmarks");
            await addBookmarkTo(active.url as string, active.title || "", null);
            await refreshEngineBookmarks();
          })();
        }
        return;
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  /** M5：某标签所属组 id（未显式指定或组已不存在则回退到 kind 默认分组）。 */
  const groupIdOf = (tab: WorkTab) => {
    const assigned = groupOf[tab.id] ?? defaultGroupOf(tab.kind);
    return groups.some((group) => group.id === assigned) ? assigned : defaultGroupOf(tab.kind);
  };

  /** 切换组的折叠态（组头点击）。 */
  const toggleGroup = (groupId: string) => {
    const commit = () =>
      setGroups((prev) =>
        prev.map((group) =>
          group.id === groupId ? { ...group, collapsed: !group.collapsed } : group,
        ),
      );
    const target = groups.find((group) => group.id === groupId);
    // M2.5：折叠时成员先「缩进组头」120ms 再隐藏。
    if (!target || target.collapsed || motionIsOff()) {
      commit();
      return;
    }
    setCollapsingGroupIds((prev) => (prev.includes(groupId) ? prev : [...prev, groupId]));
    window.setTimeout(() => {
      setCollapsingGroupIds((prev) => prev.filter((entry) => entry !== groupId));
      commit();
    }, 120);
  };

  /** 把标签移到目标标签所在位置；跨组时同时改归属（M5②）。 */
  const reorderTabs = (fromId: string, toId: string) => {
    if (fromId === toId) return;
    setTabs((prev) => {
      const from = prev.findIndex((tab) => tab.id === fromId);
      const to = prev.findIndex((tab) => tab.id === toId);
      if (from < 0 || to < 0 || from === to) return prev;
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
    // 跨组拖动：源标签跟随目标标签的组。
    setGroupOf((prev) => {
      const target = tabs.find((tab) => tab.id === toId);
      if (!target) return prev;
      const targetGroup = groupIdOf(target);
      if (groupIdOf(tabs.find((tab) => tab.id === fromId)!) === targetGroup) return prev;
      return { ...prev, [fromId]: targetGroup };
    });
  };

  /** M5③：把标签拆到独立窗口（后端命令见 lib.rs detach_tab）。 */
  const detachTab = (id: string, x: number, y: number) => {
    const tab = tabs.find((entry) => entry.id === id);
    if (!tab || tab.kind === "home") return;

    if (isDetachedWindow) {
      // 独立窗松手：悬在主窗上 → 合并；空白处 → 多标签才拆出新窗（单标签取消）。
      if (dragHoverMainRef.current) {
        mergeBackToMain();
        return;
      }
      if (tabs.length <= 1) {
        // 唯一的标签拆出去会让原窗空掉，语义混乱——按取消处理，标签回位。
        return;
      }
    }

    // A7/A8/A10：所有标签（含网页）统一走完整 App 窗。
    // 网页标签不再开独立浏览器引擎窗（那套 UI 与主窗不一致、双系统框、登录态割裂）；
    // 新窗里的 BrowserHost 会把引擎挂到自己身上（Rust 取发起调用的窗口），数据天然同源。
    const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    try {
      window.localStorage.setItem(
        `${DETACH_KEY_PREFIX}${token}`,
        JSON.stringify(tab),
      );
    } catch {
      return;
    }
    void (async () => {
      // 落点即窗口位置：把「窗口内的 CSS 坐标」换算成「屏幕逻辑坐标」。
      // outerPosition 是物理像素，要除以缩放比才是逻辑像素。
      let px: number | undefined;
      let py: number | undefined;
      if (Number.isFinite(x) && Number.isFinite(y) && (x > 0 || y > 0)) {
        try {
          const win = getCurrentWindow();
          const [outer, scale] = await Promise.all([
            win.outerPosition(),
            win.scaleFactor(),
          ]);
          px = outer.x / scale + x - 80;
          py = outer.y / scale + y - 24;
        } catch {
          // 拿不到窗口位置就走系统默认摆位
        }
      }
      void api.detachTab(token, px, py).then((opened) => {
        if (!opened) {
          window.localStorage.removeItem(`${DETACH_KEY_PREFIX}${token}`);
          return;
        }
        // Edge 语义：拖出＝把标签「搬」到新窗，原窗不再留一份。
        // 新窗已成功建出来才关，失败则原样保留（不让标签凭空消失）。// M2.10：先让源标签「抽走」，再移除，空位合拢而不是凭空消失。
        if (motionIsOff()) {
          closeTab(id);
          return;
        }
        setDetachingTabIds((prev) => (prev.includes(id) ? prev : [...prev, id]));
        window.setTimeout(() => {
          setDetachingTabIds((prev) => prev.filter((entry) => entry !== id));
          closeTab(id);
        }, 140);
      }).catch(() => {
        window.localStorage.removeItem(`${DETACH_KEY_PREFIX}${token}`);
      });
    })();
  };

  // 切到某个标签时，如果它正躺在折叠的组里，自动展开该组——
  // 否则「切过去了却看不见标签」（2026-11-28 反馈的「主页不存在」）会让人
  // 以为标签丢了。只在 **切换** 时展开：用户手动折叠当前组不该被立刻弹开。
  const lastRevealedRef = useRef("");
  useEffect(() => {
    if (lastRevealedRef.current === activeId) return;
    lastRevealedRef.current = activeId;
    const tab = tabs.find((entry) => entry.id === activeId);
    if (!tab) return;
    const groupId = groupIdOf(tab);
    setGroups((prev) => {
      const hit = prev.find((group) => group.id === groupId);
      if (!hit || !hit.collapsed) return prev;
      return prev.map((group) =>
        group.id === groupId ? { ...group, collapsed: false } : group,
      );
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  /** A7：把独立窗当前标签合并回主窗（token 经 localStorage 共享，主窗监听还原）。 */
  const mergeBackToMain = () => {
    if (!isDetachedWindow) return;
    const tab = activeTab;
    if (!tab) return;
    const token = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    try {
      window.localStorage.setItem(`${DETACH_KEY_PREFIX}${token}`, JSON.stringify(tab));
      void emitTo("main", "huaxia://reattach-tab", token).then(() => {
        void getCurrentWindow().close();
      }).catch(() => {
        window.localStorage.removeItem(`${DETACH_KEY_PREFIX}${token}`);
      });
    } catch {
      // localStorage 不可用时放弃合并，不打断使用。
    }
  };

  // 独立窗 Ctrl+Shift+M 合并回主窗。
  useEffect(() => {
    if (!isDetachedWindow) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.shiftKey && event.key.toLowerCase() === "m") {
        event.preventDefault();
        mergeBackToMain();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  /** 标签条拖拽：横向排序 + 跨组归属 + 拖出拆窗。 */
  const tabDrag = usePointerDrag({
    axis: "x",
    onDrop: reorderTabs,
    onDropOutside: detachTab,
    insideSelector: ".workspace-tabs",
    // 24px：出了标签栏再走一小段就算「拖出去」，不用拖到内容区深处
    // （2026-11-29 反馈「只能向下拖，不能全局选定落点」）。
    outsideMargin: 24,
  });

  /**
   * 拖拽影子：拖起来时浮出一个**原生小窗口**跟着鼠标走。
   *
   * 为什么不用 HTML：网页元素被 WebView2 窗口边界裁死，鼠标拖到窗口外影子就消失，
   * 而 Edge 的拖拽预览能跑到桌面任意位置。所以交给 Rust 建一个透明置顶小窗，
   * 这里只负责按鼠标位置驱动它（屏幕逻辑坐标 = 窗口位置/缩放 + 鼠标窗口内坐标）。
   *
   * 主窗和独立窗**都**建影子：
   * · 主窗：影子 = 新窗预览，松手在空白处即拆窗
   * · 独立窗：影子 = 「把标签拎起来」的预览，拖到主窗上松手即合并（drag_hover 命中），
   *   单标签拖到空白 = 取消回位（拆出唯一标签没有意义）
   */
  useEffect(() => {
    if (!tabDrag.dragId) return;
    if (ghostShownRef.current) return;
    const tab = tabs.find((entry) => entry.id === tabDrag.dragId);
    if (!tab) return;

    let disposed = false;
    void (async () => {
      try {
        const win = getCurrentWindow();
        const [outer, scale] = await Promise.all([win.outerPosition(), win.scaleFactor()]);
        if (disposed) return;
        ghostGeomRef.current = { ox: outer.x, oy: outer.y, scale };
        // 独立窗的影子是「合并预览」语义：单标签没有「再拆一窗」的意义
        const hint = isDetachedWindow
          ? tabs.length > 1
            ? "松手拆出新窗口 · 拖到画匣主窗可合并"
            : "拖到画匣主窗上松手即可合并"
          : "松手打开新窗口";
        await api.dragGhostShow(tab.title, hint);
        if (disposed) {
          void api.dragGhostHide().catch(() => {});
          return;
        }
        ghostShownRef.current = true;
      } catch {
        // 影子窗口起不来不影响拖拽本身，静默降级。
        ghostGeomRef.current = null;
      }
    })();

    return () => {
      disposed = true;
      ghostGeomRef.current = null;
    };
  }, [tabDrag.dragId, tabs, isDetachedWindow]);

  /**
   * 拖拽跟手 + 磁吸提示 + 影子驱动 + 主窗命中（主窗/独立窗都跑）。
   *
   * 所有高频视觉反馈**直接操作 DOM**（transform/classList），绝不 setState——
   * 每次指针移动都重渲染整条标签栏是拖拽卡顿的元凶（2026-11-29 实机反馈）。
   * 收尾时**无条件**调一次 hide——它是幂等的，能兜住 show/hide 的各种竞态残留。
   */
  useEffect(() => {
    if (!tabDrag.dragId) {
      dragHoverMainRef.current = false;
      canDetachRef.current = false;
      return;
    }
    // 缓存被拖标签元素：move 里只改 transform，零重渲染
    dragFollowElRef.current = document.querySelector<HTMLElement>(
      `[data-drag-id="${tabDrag.dragId}"]`,
    );
    let lastMove = 0;
    const onMove = (event: PointerEvent) => {
      // ① 跟手位移（纵向减幅，别跟着上下乱飘）
      const el = dragFollowElRef.current;
      const start = dragStartRef.current;
      if (el && start) {
        el.style.transform = `translate(${event.clientX - start.x}px, ${
          (event.clientY - start.y) * 0.25
        }px)`;
      }
      // ② 磁吸提示：指针在导航栏范围内 → 底边亮线
      const bar = document.querySelector(".workspace-tabs");
      const barRect = bar?.getBoundingClientRect();
      bar?.classList.toggle(
        "is-snap-active",
        !!barRect && event.clientY <= barRect.bottom + 10,
      );

      // ③ 影子跟随 + 主窗命中（30fps 节流：pointermove 高频，IPC 挪窗口会拖慢拖拽）
      const geom = ghostGeomRef.current;
      if (geom) {
        const now = performance.now();
        if (now - lastMove >= 33) {
          lastMove = now;
          // 影子位置 = 真实窗口将出现的位置（与 detachTab 的 -80/-24 完全一致）
          const screenX = geom.ox / geom.scale + event.clientX - 80;
          const screenY = geom.oy / geom.scale + event.clientY - 24;
          void api
            .dragHover(screenX, screenY)
            .then((onMain) => {
              dragHoverMainRef.current = onMain;
              // 合并预览条：只在独立窗拖拽、且悬在主窗上时亮
              document
                .getElementById("hx-merge-hint")
                ?.classList.toggle("is-visible", isDetachedWindow && onMain);
            })
            .catch(() => {});
        }
      }
    };
    const cleanupDom = () => {
      if (dragFollowElRef.current) {
        dragFollowElRef.current.style.transform = "";
        dragFollowElRef.current = null;
      }
      document.querySelector(".workspace-tabs")?.classList.remove("is-snap-active");
      document.getElementById("hx-merge-hint")?.classList.remove("is-visible");
    };
    window.addEventListener("pointermove", onMove, true);
    return () => {
      window.removeEventListener("pointermove", onMove, true);
      cleanupDom();
      dragHoverMainRef.current = false;
      canDetachRef.current = false;
      ghostShownRef.current = false;
      void api.dragGhostHide().catch(() => {});
    };
  }, [tabDrag.dragId, isDetachedWindow]);

  /** 面板里的「跳到该标签」走这里；home 关不掉，直接切过去。 */
  const activateTab = (kind: string) => {
    if (!isTabKind(kind)) return;
    openTab(kind);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100vh" }}>
      <div
        className="workspace-tabs"
        data-drop-action="newtab"
        data-drop-label="新标签打开"
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          padding: "4px 0 0 6px",
          background: "var(--bg-elev, #1c1c22)",
          borderBottom: "1px solid var(--border, #2c2c34)",
          flex: "0 0 auto",
          // Edge 式：标签区自己压缩/滚动，绝不把右侧控制三键挤出去。
          minWidth: 0,
          overflow: "hidden",
        }}
      >
        {/* 标签区：flex 平分剩余空间，min-width:0 允许压缩，超量时横向滚动 */}
        <div className={`tabs-scroll${tabsAtEnd ? " is-at-end" : ""}`} ref={tabsScrollRef}>
        {groups.flatMap((group) => {
          const members = tabs.filter((tab) => groupIdOf(tab) === group.id);
          if (members.length === 0) return [];
          const collapsed = group.collapsed;
          // Edge 式组记号：纯色圆角矩形，点一下循环折叠/展开，右键出分组菜单。
          const head = (
            <button
              key={`chip-${group.id}`}
              type="button"
              className={`tab-group-chip${collapsed ? " is-collapsed" : ""}`}
              data-group-id={group.id}
              style={{ background: group.color }}
              onClick={(event) => {
                event.stopPropagation();
                toggleGroup(group.id);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
                setGroupMenu({ id: group.id, x: event.clientX, y: event.clientY });
              }}
              title={`${group.title}（${members.length} 个标签）· 点击${collapsed ? "展开" : "折叠"} · 右键管理分组`}
            >
              {/* Edge 规则：展开时只留一条纯色窄块（省空间），折叠时才展开成带名字的宽块 */}
              {collapsed && (
                <>
                  <span className="tab-group-chip-label">{group.title}</span>
                  <span className="tab-group-chip-count">{members.length}</span>
                </>
              )}
            </button>
          );
          if (collapsed) return [head];
          return [
            head,
            ...members.map((tab) => {
              const active = tab.id === activeId;
              const dragging = tabDrag.dragId === tab.id;
              const dragOver = tabDrag.overId === tab.id && !dragging;
              return (
                <div
                  key={tab.id}
                  data-drag-id={tab.id}
                  onPointerDown={(event) => {
                    if (
                      isDetachedWindow &&
                      tabs.length === 1 &&
                      event.button === 0 &&
                      !(event.target as HTMLElement).closest("button")
                    ) {
                      // 单标签独立窗：拖标签 = 拖动整个窗口（抓标题栏的语义）——
                      // 唯一的标签没有排序/拆出的意义；合并走右键菜单 / Ctrl+Shift+M。
                      // 多于一个标签时走正常拖拽（排序 + 影子预览 + 拖到主窗合并）。
                      event.preventDefault();
                      void getCurrentWindow().startDragging();
                      return;
                    }
                    dragStartRef.current = { x: event.clientX, y: event.clientY };
                    tabDrag.begin(event, tab.id);
                  }}
                  onClick={() => {
                    if (tabDrag.shouldIgnoreClick()) return;
                    setActiveId(tab.id);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setTabMenu({ id: tab.id, x: event.clientX, y: event.clientY });
                  }}
                  className={`workspace-tab${active ? " is-active" : ""}${dragging ? " is-dragging" : ""}${dragOver ? " is-drag-over" : ""}${freshTabIds.includes(tab.id) ? " is-new" : ""}${closingTabIds.includes(tab.id) ? " is-closing" : ""}${collapsingGroupIds.includes(group.id) ? " is-group-leaving" : ""}${detachingTabIds.includes(tab.id) ? " is-detaching" : ""}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    padding: "5px 8px",
                    borderRadius: "7px 7px 0 0",
                    cursor: "pointer",
                    fontSize: 12.5,
                    whiteSpace: "nowrap",
                    // 拖拽跟手位移由 move effect 直接写 el.style.transform（零重渲染）
                    // Edge 标准：基准 240px。**必须用 width 而不是 flex-basis**——
                    // 浏览器算 flex 容器固有宽度时会忽略 flex-basis、按内容宽度算，
                    // 结果「新页」这种短标题的标签就只剩内容那么宽（2026-11-29 实测）。
                    // width 是确定值，参与固有宽度计算，240 才真正生效。
                    width: 240,
                    flex: "0 1 auto",
                    minWidth: 40,
                    overflow: "hidden",
                    background: active ? "var(--bg, #14141a)" : "rgba(255,255,255,0.035)",
                    color: active ? "var(--text, #e8e8ee)" : "var(--text-dim, #9a9aa4)",
                    // 组内标签头顶同一条组色横线，一眼看出属于哪一组。
                    borderTop: `2px solid ${group.color}`,
                  }}
                  title={tab.kind === "home" ? "库主目录（不可关闭）" : tab.title}
                >
                  <span style={{ flex: "0 0 auto", fontSize: 12 }}>{TAB_GLYPH[tab.kind]}</span>
                  <span
                    style={{
                      flex: "1 1 auto",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      textAlign: "left",
                      minWidth: 0,
                    }}
                  >
                    {tab.title}
                  </span>
                  {tab.kind !== "home" && (
                    <button
                      type="button"
                      className="tab-close"
                      onClick={(event) => {
                        event.stopPropagation();
                        closeTab(tab.id);
                      }}
                      title="关闭标签"
                    >
                      ✕
                    </button>
                  )}
                </div>
              );
            }),
          ];
        })}
        </div>
        <button
          type="button"
          onClick={addBrowserTab}
          className="new-tab-button"
          title="新建浏览器标签"
        >
          ＋
        </button>
        {/* 自定义窗条拖拽区 + 窗口控制（原生标题栏已永久去除） */}
        {/* 窗口拖拽区：给足 80px 基础宽度并允许增长，标签少时它就是右侧大片空白；
            标签多时压缩到 24px 保底。上一版写成 flex:0 1 40px，标签一少它就被
            挤成一条缝，用户点空白处拖不动窗口（2026-11-28 反馈）。 */}
        <div
          data-tauri-drag-region
          /* 1.5.19（主人 2026-12-07）：顶栏空白处双击要能最大化/还原，
             跟系统标题栏一致。原来只有 drag region，双击什么都不发生。 */
          onDoubleClick={(event) => {
            const target = event.target as HTMLElement;
            if (target.closest("button, input, select, textarea, a, [role='tab']")) return;
            event.preventDefault();
            void getCurrentWindow().toggleMaximize();
          }}
          style={{ flex: "1 1 80px", minWidth: 24, height: "100%", minHeight: 24, cursor: "default" }}
        />
        {/* 合并预览条：常驻 DOM，由 move effect 直接切 is-visible（零重渲染）。
            拖拽中指针悬到主窗上时亮起——「松手合并回主窗」 */}
        {isDetachedWindow && (
          <div className="merge-hint-bar" id="hx-merge-hint">
            松手合并回主窗
          </div>
        )}
        <div
          className="window-controls"
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {(
            [
              ["min", "最小化", () => void getCurrentWindow().minimize()],
              ["max", "最大化/还原", () => void getCurrentWindow().toggleMaximize()],
              ["close", "关闭", () => void getCurrentWindow().close()],
            ] as ["min" | "max" | "close", string, () => void][]
          ).map(([kind, tip, act]) => (
            <button
              key={kind}
              type="button"
              title={tip}
              onClick={act}
              className={`window-control is-${kind}`}
            >
              <WindowControlIcon kind={kind} />
            </button>
          ))}
        </div>
      </div>
      {shellMenu ? (
        <ContextMenu
          x={shellMenu.x}
          y={shellMenu.y}
          entries={[
            menuItem(
              "复制选中文字",
              () => {
                const text = window.getSelection()?.toString() ?? "";
                if (text) void navigator.clipboard?.writeText(text).catch(() => {});
              },
              { disabled: !(window.getSelection()?.toString() ?? "").trim() },
            ),
            SEP,
            menuItem("回到画匣新页", () => setActiveId("home")),
            menuItem("新建浏览器标签", () => openTab("browser")),
            menuItem("标签中心", () => openTab("tags")),
            menuItem("视频库（影匣同源）", () => openTab("video")),
            menuItem("链接下载", () => openTab("net")),
            SEP,
            menuItem("库概览（M7-B）", () => setOverviewOpen(true)),
            menuItem("刷新库列表", () => {
              window.dispatchEvent(new CustomEvent("huaxia:refresh-library"));
            }),
            menuItem("浏览器设置", () => openTab("settings")),
          ]}
          onClose={() => setShellMenu(null)}
        />
      ) : null}
      {overviewOpen ? <LibraryOverviewDialog onClose={() => setOverviewOpen(false)} /> : null}
      {bmPanelOpen ? (
        <BookmarkManager
          onOpen={(url) => openUrlTab(url)}
          onClose={() => setBmPanelOpen(false)}
        />
      ) : null}
      {bmCtx && (
        <BookmarkMenu
          ctx={bmCtx}
          barVisible={bmBarVisible}
          onOpenTab={openUrlTab}
          onManage={() => {
            if (bmCtx.engineLabel) {
              setBmManager({ label: bmCtx.engineLabel, folderId: bmCtx.folderId ?? "" });
            }
          }}
          onClose={() => {
            setBmCtx(null);
            // 「管理收藏…」接手隐藏中的引擎时不恢复（manager 关闭时统一恢复）。
            if (!bmManagerRef.current && bmCtx.engineLabel) {
              void api.d2EmbedShow({ label: bmCtx.engineLabel, visible: true }).catch(() => {});
            }
          }}
        />
      )}
      {bmManager && (
        <BookmarkManager
          focusFolderId={bmManager.folderId}
          onOpen={(url) => {
            // 引擎书签栏场景：当前活动标签就是浏览器标签，直接导航
            const active = tabs.find((tab) => tab.id === activeId);
            if (active?.kind === "browser") setTabUrl(active.id, url);
          }}
          onClose={() => {
            void api.d2EmbedShow({ label: bmManager.label, visible: true }).catch(() => {});
            setBmManager(null);
          }}
        />
      )}
      <div
        className={`hx-pane ${activeTab?.kind === "browser" ? "is-plain" : paneDir}`}
        style={{ position: "relative", flex: "1 1 auto", minHeight: 0, overflow: "hidden" }}
      >
        {/* 非浏览器标签共用一份 LibraryView：切标签只换 activeKind，状态不丢。 */}
        <div
          style={{
            position: "absolute",
            inset: 0,
            visibility: libraryVisible ? "visible" : "hidden",
            // 不可见时连渲染一起停掉：主页有大量卡片 + 封面 + 动效，只 visibility
            // hidden 时它仍在后台布局/绘制，切到「新页」会明显卡（管理员 2026-11-27）。
            contentVisibility: libraryVisible ? "visible" : "hidden",
          }}
        >
          <LibraryView
            library={library}
            onLibraryChanged={onLibraryChanged}
            onSwitchLibrary={onSwitchLibrary}
            onOpenTab={(kind, title) => openTab(kind as TabKind, title)}
            activeKind={reactKind}
            activeTabId={activeTab?.id ?? "home"}
            onActivateTab={activateTab}
            startupTarget={startupTargetRef.current}
            navRequest={navRequest}
            onNavHandled={() => setNavRequest(null)}
            onOpenGallery={openGallery}
            onOpenSeriesTab={openSeriesTab}
          />
        </div>
        {/* 浏览器标签：url 空 = React 新页；有 url = 原生子 webview。 */}
        {tabs
          .filter((tab) => tab.kind === "browser")
          .map((tab) => (
            <div
              key={tab.id}
              style={{
                position: "absolute",
                inset: 0,
                // 这一层里有原生子 webview 的占位矩形（靠真实布局量 rect），
                // 不能 content-visibility:hidden，否则切回来算不出尺寸。
                visibility: activeId === tab.id ? "visible" : "hidden",
              }}
            >
              {tab.url ? (
                <BrowserHost
                  url={tab.url}
                  visible={activeId === tab.id}
                  home={
                    settings.newTabPage === "bing"
                      ? "https://www.bing.com/"
                      : "huaxia:newtab"
                  }
                  onHome={() => setTabUrl(tab.id, null)}
                  onClosed={() => closeTab(tab.id)}
                />
              ) : (
                <NewTab
                  libraryName={library.libraryName ?? undefined}
                  onNavigate={navigate}
                  onOpenTab={(kind) => openTab(kind as TabKind)}
                  onBrowse={(url) => setTabUrl(tab.id, url)}
                  onOpenUrl={openUrlTab}
                />
              )}
            </div>
          ))}
        {/* 画廊标签：每本一个独立 Reader 实例，不共用主页的 readerCard。 */}
        {tabs
          .filter((tab) => tab.kind === "gallery")
          .map((tab) => (
            <div
              key={tab.id}
              style={{
                position: "absolute",
                inset: 0,
                visibility: activeId === tab.id ? "visible" : "hidden",
                contentVisibility: activeId === tab.id ? "visible" : "hidden",
              }}
            >
              <GalleryTab
                archiveId={tab.archiveId ?? 0}
                initialDetail={tab.openDetail === true}
                onClose={() => closeTab(tab.id)}
                onBack={() => {
                  const archiveId = tab.archiveId ?? 0;
                  // 落点明确指定为主页：以前先 closeTab（内部会切到相邻标签）
                  // 再 setActiveId("home")，两个更新抢先后实测停在合集标签上。
                  closeTab(tab.id, "home");
                  // 等主页可见后再弹详情，避免 LibraryView 还没切回来就丢事件。
                  window.setTimeout(() => {
                    window.dispatchEvent(
                      new CustomEvent("huaxia:open-detail", { detail: archiveId }),
                    );
                  }, 60);
                }}
              />
            </div>
          ))}
        {/* 1.4.20：合集标签页（封面墙 + 拖拽排序，双击合集卡打开）。 */}
        {tabs
          .filter((tab) => tab.kind === "series")
          .map((tab) => (
            <div
              key={tab.id}
              style={{
                position: "absolute",
                inset: 0,
                visibility: activeId === tab.id ? "visible" : "hidden",
                contentVisibility: activeId === tab.id ? "visible" : "hidden",
              }}
            >
              <SeriesTab
                seriesId={tab.archiveId ?? 0}
                onClose={() => {
                  closeTab(tab.id);
                  setActiveId("home");
                }}
                onReadArchive={(archiveId) => {
                  // 合集里点一话 = 开一个 gallery 标签读它（和主画廊一致）。
                  openTab("gallery", `画集 ${archiveId}`, true, archiveId, true);
                }}
                onNotify={(message, kind) => {
                  window.dispatchEvent(
                    new CustomEvent("huaxia:toast", { detail: { message, kind } }),
                  );
                }}
              />
            </div>
          ))}
        {/* 1.3.3：影匣视频库（同源只读，媒体文件不复制）。 */}
        {tabs
          .filter((tab) => tab.kind === "video")
          .map((tab) => (
            <div
              key={tab.id}
              style={{
                position: "absolute",
                inset: 0,
                visibility: activeId === tab.id ? "visible" : "hidden",
                contentVisibility: activeId === tab.id ? "visible" : "hidden",
              }}
            >
              <VideoLibraryView
                active={activeId === tab.id}
                initialCollection={tab.archiveId}
              />
            </div>
          ))}
      </div>
      {/* 标签右键菜单：切换分组 / 拆出窗口（M5）。 */}
      {tabMenu && (() => {
        const tab = tabs.find((entry) => entry.id === tabMenu.id);
        if (!tab) return null;
        const currentGroup = groupIdOf(tab);
        const itemStyle: React.CSSProperties = {
          display: "block", width: "100%", textAlign: "left", border: "none",
          background: "transparent", color: "inherit", cursor: "pointer",
          padding: "7px 10px", fontSize: 12.5,
        };
        return (
          <div className="tab-context-backdrop" onClick={() => setTabMenu(null)}>
            <div
              className="tab-context-menu"
              style={{
                position: "fixed",
                left: Math.min(tabMenu.x, window.innerWidth - 210),
                top: Math.min(tabMenu.y, window.innerHeight - 240),
                zIndex: 60,
                minWidth: 186,
                padding: 5,
                borderRadius: 10,
                border: "1px solid var(--border, #2c2c34)",
                background: "var(--bg-elev, #1c1c22)",
                boxShadow: "0 16px 40px -18px rgba(0,0,0,0.9)",
              }}
              onClick={(event) => event.stopPropagation()}
            >
              {/* 1.3.2：Edge 式标签操作（原来只有分组/拆窗，右键「没有指向」） */}
              {tab.kind !== "home" ? (
                <>
                  <button
                    type="button"
                    style={itemStyle}
                    onClick={() => {
                      closeTab(tab.id);
                      setTabMenu(null);
                    }}
                  >
                    关闭标签
                  </button>
                  <button
                    type="button"
                    style={itemStyle}
                    onClick={() => {
                      tabs.filter((entry) => entry.id !== tab.id && entry.id !== "home").forEach((entry) => closeTab(entry.id));
                      setActiveId(tab.id);
                      setTabMenu(null);
                    }}
                  >
                    关闭其他标签
                  </button>
                  <button
                    type="button"
                    style={itemStyle}
                    onClick={() => {
                      const index = tabs.findIndex((entry) => entry.id === tab.id);
                      tabs.slice(index + 1).filter((entry) => entry.id !== "home").forEach((entry) => closeTab(entry.id));
                      setTabMenu(null);
                    }}
                  >
                    关闭右侧标签
                  </button>
                </>
              ) : null}
              {tab.url ? (
                <button
                  type="button"
                  style={itemStyle}
                  onClick={() => {
                    void navigator.clipboard?.writeText(tab.url ?? "").catch(() => {});
                    setTabMenu(null);
                  }}
                >
                  复制标签页地址
                </button>
              ) : null}
              <div style={{ height: 1, background: "var(--border, #2c2c34)", margin: "5px 0" }} />
              <div style={{ padding: "4px 10px 6px", fontSize: 11, color: "var(--text-dim, #9a9aa4)" }}>
                移到分组
              </div>
              {groups.map((group) => (
                <button
                  key={group.id}
                  type="button"
                  style={{
                    ...itemStyle,
                    fontWeight: group.id === currentGroup ? 700 : 400,
                    color: group.id === currentGroup ? group.color : "inherit",
                  }}
                  onClick={() => {
                    setGroupOf((prev) => ({ ...prev, [tab.id]: group.id }));
                    setGroups((prev) => prev.map((g) => g.id === group.id ? { ...g, collapsed: false } : g));
                    setTabMenu(null);
                  }}
                >
                  <span style={{ display: "inline-block", width: 8, height: 8, borderRadius: "50%", background: group.color, marginRight: 8 }} />
                  {group.title}
                </button>
              ))}
              <div style={{ height: 1, background: "var(--border, #2c2c34)", margin: "5px 0" }} />
              <button
                type="button"
                style={itemStyle}
                onClick={() => {
                  const group = groups.find((g) => g.id === currentGroup);
                  if (group) toggleGroup(group.id);
                  setTabMenu(null);
                }}
              >
                折叠/展开当前组
              </button>
              {isDetachedWindow ? (
                <button
                  type="button"
                  style={itemStyle}
                  title="把这个标签送回主窗口（Ctrl+Shift+M）"
                  onClick={() => {
                    mergeBackToMain();
                    setTabMenu(null);
                  }}
                >
                  ⤓ 合并回主窗
                </button>
              ) : (
                tab.kind !== "home" && (
                  <button
                    type="button"
                    style={itemStyle}
                    title="把标签拖出标签栏也可以拆窗"
                    onClick={() => {
                      detachTab(tab.id, 0, -1);
                      setTabMenu(null);
                    }}
                  >
                    ⤢ 拆出为独立窗口
                  </button>
                )
              )}
            </div>
          </div>
        );
      })()}
      {/* 分组菜单（Edge 式）：改名 / 换色 / 组内新建 / 取消组合 / 关闭组 / 移出新窗 */}
      {groupMenu && (() => {
        const group = groups.find((entry) => entry.id === groupMenu.id);
        if (!group) return null;
        const members = tabs.filter((tab) => groupIdOf(tab) === group.id);
        const itemStyle: React.CSSProperties = {
          display: "flex", alignItems: "center", gap: 9, width: "100%",
          textAlign: "left", border: "none", background: "transparent",
          color: "inherit", cursor: "pointer", padding: "7px 10px", fontSize: 12.5,
          borderRadius: 6,
        };
        return (
          <div className="tab-context-backdrop" onClick={() => setGroupMenu(null)}>
            <div
              className="tab-context-menu group-menu"
              style={{
                position: "fixed",
                left: Math.min(groupMenu.x, window.innerWidth - 260),
                top: Math.min(groupMenu.y, window.innerHeight - 380),
                zIndex: 61,
                width: 244,
                padding: 8,
                borderRadius: 12,
                border: "1px solid var(--border, #2c2c34)",
                background: "var(--bg-elev, #1c1c22)",
                boxShadow: "0 18px 46px -18px rgba(0,0,0,0.92)",
              }}
              onClick={(event) => event.stopPropagation()}
            >
              <input
                className="group-name-input"
                defaultValue={group.title}
                autoFocus
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    renameGroup(group.id, event.currentTarget.value);
                    setGroupMenu(null);
                  }
                  if (event.key === "Escape") setGroupMenu(null);
                }}
                onBlur={(event) => renameGroup(group.id, event.target.value)}
              />
              <div className="group-color-row">
                {GROUP_PALETTE.map((color) => (
                  <button
                    key={color.id}
                    type="button"
                    className={`group-color-dot${color.value === group.color ? " is-current" : ""}`}
                    style={{ background: color.value }}
                    title={color.label}
                    onClick={() => recolorGroup(group.id, color.value)}
                  />
                ))}
              </div>
              <div className="menu-sep" />
              <button type="button" style={itemStyle} onClick={() => { addTabIntoGroup(group.id); setGroupMenu(null); }}>
                <span className="menu-glyph">＋</span>在组中新建标签页
              </button>
              <button type="button" style={itemStyle} onClick={() => { ungroupAll(group.id); setGroupMenu(null); }}>
                <span className="menu-glyph">⌷</span>取消组合
              </button>
              <button
                type="button"
                style={itemStyle}
                disabled={members.every((tab) => tab.kind === "home")}
                onClick={() => { closeGroupTabs(group.id); setGroupMenu(null); }}
              >
                <span className="menu-glyph">⊗</span>关闭分组标签页
              </button>
              <button
                type="button"
                style={itemStyle}
                disabled={!members.some((tab) => tab.kind !== "home")}
                onClick={() => {
                  const target = members.find((tab) => tab.kind !== "home");
                  if (target) detachTab(target.id, 0, -1);
                  setGroupMenu(null);
                }}
              >
                <span className="menu-glyph">▣</span>移动到新窗口
              </button>
              <div className="menu-sep" />
              <button type="button" style={itemStyle} onClick={() => { ungroupAll(group.id); setGroupMenu(null); }}>
                <span className="menu-glyph">🗑</span>移回默认分组
              </button>
            </div>
          </div>
        );
      })()}
      {/* 启动遮罩：盖住内容，点一下才显示（--masked 的本地雏形）。 */}
      {masked && (
        <div
          className="startup-mask"
          role="presentation"
          onClick={() => setMasked(false)}
          title="点击显示画匣"
        >
          <div className="startup-mask-card">
            <span className="startup-mask-dot" aria-hidden="true" />
            <strong>画匣已盖住</strong>
            <p>点击任意处继续</p>
          </div>
        </div>
      )}
    </div>
  );
}
