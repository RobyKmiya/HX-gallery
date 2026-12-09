import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "../api";
import {
  readImmersiveControls,
  readPassthrough,
  writeImmersiveControls,
  writePassthrough,
} from "./WindowControlsPassthrough";
import {
  CARD_WIDTH_DEFAULT,
  CARD_WIDTH_MAX,
  CARD_WIDTH_MIN,
  CARD_WIDTH_STEP,
  readCardSize,
  writeCardSize,
} from "../card-size";
import { notifyModalOpen, notifyModalClose } from "../modalBus";
import {
  TOOLBAR_ALPHA_DEFAULT,
  readToolbarAlpha,
  writeToolbarAlpha,
} from "../toolbar-alpha";
import { getMotionLevel, setMotionLevel, type MotionLevel } from "../motion";
import {
  readTabSettings,
  saveTabSettings,
  type TabSettings,
  type StartupMode,
  type StartupTargetKind,
} from "../tabSettings";
import type { Collection, LibraryState, ViewMode } from "../types";
import { formatBytes } from "../format";
import { WHEEL_THRESHOLD_MAX } from "../wheel-threshold";
import {
  DEFAULT_MUTE_BINDING,
  describeMuteBinding,
  readMuteBinding,
  writeMuteBinding,
} from "../global-mute";
import {
  DEFAULT_SHORTCUTS,
  SHORTCUT_LABELS,
  describeBinding,
  eventToBinding,
  loadShortcuts,
  saveShortcuts,
  type ShortcutAction,
} from "../shortcuts";
import {
  DEFAULT_GESTURES,
  GESTURE_LABELS,
  loadGestures,
  saveGestures,
  type GestureAction,
  type GestureSlot,
} from "../gestures";
import {
  AlertIcon,
  BookIcon,
  CloseIcon,
  FolderIcon,
  RefreshIcon,
  SearchIcon,
  TagIcon,
} from "./Icons";
import WallpaperLockSettings from "./WallpaperLockSettings";
import PersonalizeSettings from "./PersonalizeSettings";
import BrowserDataSettings from "./BrowserDataSettings";
import UserscriptSettings from "./UserscriptSettings";
import AdblockSettings from "./AdblockSettings";
import BrowserPrefsSettings from "./BrowserPrefsSettings";

type SettingsTab =
  | "general"
  | "reading"
  | "personalize"
  | "wallpaper"
  | "web"
  | "browser"
  | "userscript"
  | "adblock"
  | "keys"
  | "gestures"
  | "storage"
  | "backup"
  | "diag"
  | "guide"
  | "more";

interface LibraryOps {
  importing: boolean;
  scanning: boolean;
  onPickFiles: () => void;
  onPickFolder: () => void;
  onRunScan: () => void;
  onSwitchLibrary: () => void;
}

interface SettingsDialogProps {
  library: LibraryState;
  /** 库操作（导入/重扫/切换目录）：从侧栏迁移过来，侧栏只留浏览。 */
  libraryOps?: LibraryOps;
  /** 收藏夹列表：启动页「指定收藏」下拉用。 */
  collections?: Collection[];
  viewMode: ViewMode;
  onViewModeChange: (mode: ViewMode) => void;
  detailDock: "float" | "dock";
  onDetailDockChange: (dock: "float" | "dock") => void;
  onOpenTagCenter: () => void;
  onOpenD2: () => void;
  onOpenRelease: () => void;
  /** 嵌入标签：不画全屏遮罩、不显示自带关闭按钮。 */
  embedded?: boolean;
  /** 始终挂载的面板：非激活时不监听快捷键录制。 */
  active?: boolean;
  onClose: () => void;
}

/**
 * 1.4.19（管理员点名「设置项归类整理。大类单独起，小类分一起，
 * 添加设置搜索，可以搜到对应功能字」）：
 *
 * 以前 15 个页签平铺成一列，找东西全靠记位置。现在按大类分组：
 * 外观与布局 / 阅读与播放 / 匣浏览器 / 数据与运维 / 帮助。
 *
 * 每个页签带 keywords，设置搜索框按「标签 + 关键词」匹配，
 * 搜「镭射」「里程条」「壁纸」都能直接跳到对应页。
 */
interface SettingsTabMeta {
  key: SettingsTab;
  label: string;
  /** 搜索关键词（功能字，用户可能怎么叫它）。 */
  keywords: string[];
}

interface SettingsGroup {
  title: string;
  tabs: SettingsTabMeta[];
}

const SETTINGS_GROUPS: SettingsGroup[] = [
  {
    title: "外观与布局",
    tabs: [
      { key: "general", label: "通用", keywords: ["视图", "卡片大小", "每行", "浏览方式", "双击", "详情停靠", "窗口三键", "视频卡片", "主题色", "动效", "动画", "卡顿"] },
      { key: "personalize", label: "个性化", keywords: ["镭射", "反光", "holo", "特效", "心仪", "凝视", "动态卡片"] },
      { key: "wallpaper", label: "壁纸锁", keywords: ["壁纸", "锁屏", "密码", "启动锁"] },
    ],
  },
  {
    title: "阅读与播放",
    tabs: [
      { key: "reading", label: "阅读", keywords: ["阅读器", "双页", "沉浸", "工具栏", "里程条", "滚轮", "阈值", "播放", "排序", "幻灯", "档案", "预读"] },
      { key: "keys", label: "快捷键", keywords: ["按键", "改键", "热键", "快捷键"] },
      { key: "gestures", label: "鼠标手势", keywords: ["手势", "鼠标", "拖动"] },
    ],
  },
  {
    title: "匣浏览器",
    tabs: [
      { key: "web", label: "匣浏览器", keywords: ["浏览器", "网页", "标签", "主页", "新页"] },
      { key: "browser", label: "浏览器数据", keywords: ["历史", "书签", "账号", "密码", "登录态", "cookie"] },
      { key: "userscript", label: "用户脚本", keywords: ["油猴", "脚本", "userscript", "画匣盾"] },
      { key: "adblock", label: "广告拦截", keywords: ["广告", "拦截", "屏蔽", "元素"] },
    ],
  },
  {
    title: "数据与运维",
    tabs: [
      { key: "storage", label: "存储", keywords: ["库", "目录", "路径", "缓存", "空间"] },
      { key: "backup", label: "备份迁移", keywords: ["备份", "恢复", "迁移", "导出", "导入"] },
      { key: "diag", label: "诊断", keywords: ["日志", "自检", "诊断包", "app.log", "崩溃", "性能"] },
    ],
  },
  {
    title: "帮助",
    tabs: [
      { key: "guide", label: "新手教程", keywords: ["教程", "帮助", "说明", "怎么用"] },
      { key: "more", label: "更多入口", keywords: ["发版", "更新", "关于", "版本"] },
    ],
  },
];

/** 扁平化（兼容旧代码里按 key 找 label 的地方）。 */
export const TABS: SettingsTabMeta[] = SETTINGS_GROUPS.flatMap(
  (group) => group.tabs,
);

/** 阅读器/全局键位表（只读展示；改键位等有真实需求再做）。 */
/** 结构键：与布局/播放语义绑定，不参与自定义。 */
const FIXED_KEYS: { keys: string; action: string }[] = [
  { keys: "空格", action: "下一页 / 播放中暂停（按状态自动切换）" },
  { keys: "Ctrl+1~9 · Ctrl+0", action: "幻灯播放每 N 秒一页 / 关闭幻灯" },
  // 老板键两项已进上面的自定义表（11-24：管理员要求能改绑定）。
  { keys: "[ · ]", action: "上一本 / 下一本画集" },
  { keys: "Esc", action: "关菜单 / 退出阅读" },
  { keys: "右键", action: "阅读器菜单" },
];

/**
 * 统一设置对话框：通用 / 快捷键 / 存储 / 更多入口。
 * 标签中心、网页抓取、更新本来就是独立面板，这里只做入口不搬功能。
 */
export default function SettingsDialog({
  library,
  libraryOps,
  collections = [],
  viewMode,
  onViewModeChange,
  detailDock,
  onDetailDockChange,
  onOpenTagCenter,
  onOpenD2,
  onOpenRelease,
  embedded = false,
  active = true,
  onClose,
}: SettingsDialogProps) {
  const [tab, setTab] = useState<SettingsTab>("general");
  /**
   * 1.5.19：阅读翻页方式三档（直接 / 滑动 / 翻书）。
   *
   * 「直接」曾经并不是零动画：每张图挂载后都要跑 hx-img-sharpen
   * （blur(8px) + opacity .4 → 清晰，200ms）再叠 60ms 位移，而 img 以页号做 key，
   * 翻一页就重建一次 —— 于是每次翻页都重播一遍模糊淡入，观感就是「花屏 + 闪」。
   */
  const [readerPageMode, setReaderPageMode] = useState<"none" | "slide" | "book">(() => {
    try {
      const raw = window.localStorage.getItem("huaxia.reader.pageMode");
      if (raw === "none" || raw === "slide" || raw === "book") return raw;
    } catch {
      // 读不到就是默认「直接」
    }
    return "none";
  });
  /** 1.4.19：设置搜索关键词。 */
  const [settingsQuery, setSettingsQuery] = useState("");
  /**
   * 1.4.19：按关键词过滤分组。
   *
   * 匹配「标签 + keywords」，大小写不敏感。空查询返回全部分组。
   */
  /** 当前页签所属的大类（左侧只列大类，页内再分段切换）。 */
  /** M7.8：切分类时内容按方向侧滑（12px）+ 淡入；滚动位置分别记忆。 */
  const groupIndexRef = useRef(0);
  const [contentDir, setContentDir] = useState<"" | "is-forward" | "is-back">("");
  const scrollMemoryRef = useRef<Map<string, number>>(new Map());
  const contentRef = useRef<HTMLDivElement | null>(null);

  const activeGroup = useMemo(
    () =>
      SETTINGS_GROUPS.find((group) =>
        group.tabs.some((entry) => entry.key === tab),
      ) ?? SETTINGS_GROUPS[0],
    [tab],
  );

  const filteredGroups = useMemo(() => {
    const keyword = settingsQuery.trim().toLowerCase();
    if (!keyword) return SETTINGS_GROUPS;
    return SETTINGS_GROUPS.map((group) => ({
      ...group,
      tabs: group.tabs.filter(
        (entry) =>
          entry.label.toLowerCase().includes(keyword) ||
          entry.keywords.some((word) => word.toLowerCase().includes(keyword)),
      ),
    })).filter((group) => group.tabs.length > 0);
  }, [settingsQuery]);

  /** M7.8：分类切换 → 方向 + 滚动位置记忆。 */
  useEffect(() => {
    const index = SETTINGS_GROUPS.findIndex((group) => group.title === activeGroup.title);
    const prev = groupIndexRef.current;
    groupIndexRef.current = index;
    const scroller = contentRef.current;
    if (scroller) scrollMemoryRef.current.set(SETTINGS_GROUPS[prev]?.title ?? "", scroller.scrollTop);
    if (index === prev) return;
    setContentDir(index > prev ? "is-forward" : "is-back");
    const timer = window.setTimeout(() => setContentDir(""), 220);
    // 切回时恢复该分类的滚动位置（instant，不做动画）。
    requestAnimationFrame(() => {
      const next = contentRef.current;
      if (next) next.scrollTop = scrollMemoryRef.current.get(activeGroup.title) ?? 0;
    });
    return () => window.clearTimeout(timer);
  }, [activeGroup.title]);
  const [bindings, setBindings] = useState(() => loadShortcuts());
  // 模态让位（P1 工作台）：原生子 webview 盖不住 React 模态，
  // 打开/关闭时广播，让内建浏览器 host 整体隐藏/恢复。
  useEffect(() => {
    if (embedded) return;
    notifyModalOpen();
    return () => notifyModalClose();
  }, [embedded]);
  // 呼回键的真值在 Rust（注册过的才算数）：打开面板时以 Rust 为准校正一遍，
  // 避免另一处改过之后 localStorage 与实际注册的键不一致。
  useEffect(() => {
    void api
      .getBossRecall()
      .then((binding) => {
        if (!binding) return;
        setBindings((prev) =>
          prev.bossRecall === binding ? prev : { ...prev, bossRecall: binding },
        );
        saveShortcuts({ ...loadShortcuts(), bossRecall: binding });
      })
      .catch(() => {});
  }, []);
  const [gestures, setGestures] = useState(() => loadGestures());
  /** 双击画集卡片的行为：immersive / normal / off（11-23 需求）。 */
  const [cardDoubleOpen, setCardDoubleOpen] = useState(() => {
    try {
      return window.localStorage.getItem("huaxia.ui.cardDoubleOpen") ?? "immersive";
    } catch {
      return "immersive";
    }
  });
  /** 标签范式三项设置（新开行为 / 启动页 / 启动遮罩），与标签壳共用一份。 */
  const [tabSettings, setTabSettings] = useState<TabSettings>(() => readTabSettings());
  const updateTabSettings = (patch: Partial<TabSettings>) => {
    const next = { ...tabSettings, ...patch };
    setTabSettings(next);
    saveTabSettings(next);
  };
  /** 正在录制的动作；null = 不在录制。 */
  const [recording, setRecording] = useState<ShortcutAction | null>(null);
  const [keyHint, setKeyHint] = useState("");

  // 诊断面板（1.2.4 提案 #1）：一键自检 + 诊断包导出。
  const [healthItems, setHealthItems] = useState<
    { key: string; ok: boolean; detail: string }[] | null
  >(null);
  const [healthBusy, setHealthBusy] = useState(false);
  const [diagBundlePath, setDiagBundlePath] = useState<string | null>(null);
  const [diagBusy, setDiagBusy] = useState(false);
  // M0.4：动效三档（完整 / 简化 / 关闭），落 localStorage["huaxia.motion"] 与 <html data-motion>。
  const [motionLevel, setMotionLevelState] = useState<MotionLevel>(() => getMotionLevel());
  // M1.7 / M1.8：启动时间线与上次卡死现场。
  const [startupBusy, setStartupBusy] = useState(false);
  const [startupInfo, setStartupInfo] = useState<{
    phases: { name: string; at: number }[];
    prevStuck: { phase: string; ageMs: number; at: number } | null;
  } | null>(null);
  const loadStartup = async () => {
    setStartupBusy(true);
    try {
      const raw = await api.startupTimeline();
      setStartupInfo(JSON.parse(raw) as typeof startupInfo);
    } catch {
      setStartupInfo(null);
    } finally {
      setStartupBusy(false);
    }
  };
  const [diagError, setDiagError] = useState<string | null>(null);
  /** 1.4.12：应用日志查看（卡顿/白屏排查用）。 */
  const [logText, setLogText] = useState<string | null>(null);
  const [logPath, setLogPath] = useState<string>("");
  const [logDropped, setLogDropped] = useState(0);
  const [logBusy, setLogBusy] = useState(false);
  /** 1.4.23：日志搜索关键词与级别过滤。 */
  const [logQuery, setLogQuery] = useState("");
  const [logLevel, setLogLevel] = useState("");
  /** 1.4.19：窗口三键穿透开关。 */
  const [passthrough, setPassthrough] = useState(readPassthrough);
  const [immersiveControls, setImmersiveControls] = useState(readImmersiveControls);
  /** 1.4.21 / 1.5.29：画匣与影匣各存一份卡片宽度（px），互不影响。 */
  const [galleryCardWidth, setGalleryCardWidth] = useState(() =>
    readCardSize("gallery"),
  );
  const [videoCardWidth, setVideoCardWidth] = useState(() => readCardSize("video"));
  const [seriesCardWidth, setSeriesCardWidth] = useState(() =>
    readCardSize("series"),
  );
  /** 1.4.19：沉浸模式工具栏（always 常显 / auto 自动折叠）。 */
  /** 1.5.27：工具栏透明度（0~90%，默认 20%，灰色打底）。 */
  const [toolbarAlpha, setToolbarAlpha] = useState(() => readToolbarAlpha());
  /** 1.4.19：视频卡片是否显示详情（默认关）。 */
  const [videoCardInfo, setVideoCardInfo] = useState(() => {
    try {
      return window.localStorage.getItem("huaxia.video.cardInfo") === "1";
    } catch {
      return false;
    }
  });
  const [immersiveBar, setImmersiveBar] = useState(() => {
    try {
      // 1.4.22：默认改回 auto（沉浸只要画面），与 Reader 的读法保持一致。
      return window.localStorage.getItem("huaxia.reader.immersiveBar") === "always"
        ? "always"
        : "auto";
    } catch {
      return "auto";
    }
  });

  const loadAppLog = async () => {
    setLogBusy(true);
    try {
      const [text, path, dropped] = await Promise.all([
        api.readAppLog(300),
        api.appLogPath(),
        api.appLogDropped(),
      ]);
      setLogText(text || "（日志还是空的）");
      setLogPath(path);
      setLogDropped(dropped);
    } catch (error) {
      setLogText(`读取日志失败：${String(error)}`);
    } finally {
      setLogBusy(false);
    }
  };

  /** 1.4.23：按关键词搜日志（含轮转文件），结果替换下面的日志视图。 */
  const searchAppLog = async () => {
    const query = logQuery.trim();
    if (!query) return;
    setLogBusy(true);
    try {
      const text = await api.searchAppLog(query, logLevel || undefined, 300);
      setLogText(
        text
          ? text
          : `（没有匹配「${query}」的日志${
              logLevel ? `（级别 ${logLevel}）` : ""
            }）`,
      );
    } catch (error) {
      setLogText(`搜索日志失败：${String(error)}`);
    } finally {
      setLogBusy(false);
    }
  };

  const openLogFolder = async () => {
    try {
      const path = await api.appLogPath();
      if (path) await api.revealInExplorer(path);
    } catch {
      // 打不开就算了，路径已经显示在界面上
    }
  };

  const runHealthCheck = async () => {
    setHealthBusy(true);
    setDiagError(null);
    try {
      setHealthItems(await api.healthCheck());
    } catch (error) {
      setDiagError(`自检失败：${String(error)}`);
    } finally {
      setHealthBusy(false);
    }
  };

  const exportDiag = async () => {
    setDiagBusy(true);
    setDiagError(null);
    try {
      setDiagBundlePath(await api.exportDiagBundle());
    } catch (error) {
      setDiagError(`导出失败：${String(error)}`);
    } finally {
      setDiagBusy(false);
    }
  };

  // ── 备份与迁移（1.2.5 提案 M2）──
  interface BackupEntry {
    name: string;
    path: string;
    size: number;
    kind: string;
    created_ms: number;
  }
  interface RestoreReport {
    restored_db: boolean;
    restored_settings: boolean;
    archive_count: number;
    warnings: string[];
  }
  const [backupList, setBackupList] = useState<BackupEntry[] | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupReport, setBackupReport] = useState<string | null>(null);
  const [restoreConfirm, setRestoreConfirm] = useState<string | null>(null);
  const [restoreReport, setRestoreReport] = useState<RestoreReport | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [backupError, setBackupError] = useState<string | null>(null);

  const KIND_LABEL: Record<string, string> = {
    export: "手动导出",
    "daily-db": "每日库快照",
    "daily-settings": "每日设置快照",
  };

  const refreshBackups = async () => {
    try {
      setBackupList(await api.listBackups());
    } catch (error) {
      setBackupError(`读取备份列表失败：${String(error)}`);
    }
  };

  useEffect(() => {
    if (tab === "backup") void refreshBackups();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab]);

  const runBackupExport = async () => {
    setBackupBusy(true);
    setBackupError(null);
    setBackupReport(null);
    try {
      const report = await api.exportBackup();
      setBackupReport(
        `备份完成：${report.path}（${report.archive_count} 本画集的库快照 + 全部设置）`,
      );
      await refreshBackups();
    } catch (error) {
      setBackupError(`备份失败：${String(error)}`);
    } finally {
      setBackupBusy(false);
    }
  };

  const runRestore = async (path: string) => {
    setRestoreBusy(true);
    setBackupError(null);
    setRestoreConfirm(null);
    try {
      const report = await api.restoreBackup(path);
      setRestoreReport(report);
      await refreshBackups();
    } catch (error) {
      setBackupError(`恢复失败：${String(error)}`);
    } finally {
      setRestoreBusy(false);
    }
  };

  // 录制：按下的第一枚非修饰键直接作为绑定；Esc 取消。
  useEffect(() => {
    if (!active || !recording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setRecording(null);
        setKeyHint("");
        return;
      }
      const binding = eventToBinding(event);
      if (!binding) return;
      const conflict = (
        Object.keys(bindings) as ShortcutAction[]
      ).find((action) => action !== recording && bindings[action] === binding);
      if (conflict) {
        setKeyHint(`「${binding}」已绑定给「${SHORTCUT_LABELS[conflict]}」，换一个`);
        return;
      }
      const next = { ...bindings, [recording]: binding };
      setBindings(next);
      saveShortcuts(next);
      setRecording(null);
      setKeyHint("");
      // 呼回键是系统级热键，要推给 Rust 注册；注册失败就回滚并提示。
      if (recording === "bossRecall") {
        void api.setBossRecall(binding).catch((error) => {
          setKeyHint(`呼回键「${binding}」注册失败：${String(error)}`);
          setBindings((prev) => ({ ...prev, [recording]: bindings[recording] }));
          saveShortcuts({ ...next, [recording]: bindings[recording] });
        });
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [active, recording, bindings]);

  /**
   * 1.4.21：全局静音绑定录制（管理员点名第 5 项）。
   *
   * 和阅读器快捷键分开录：静音键允许是鼠标中键，键盘录制器收不到。
   * 录制期间捕获 mousedown，中键直接落成 "Mouse1"。
   */
  const [muteRecording, setMuteRecording] = useState(false);
  const [muteBinding, setMuteBindingState] = useState(readMuteBinding);

  useEffect(() => {
    if (!active || !muteRecording) return;
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") {
        setMuteRecording(false);
        return;
      }
      const binding = eventToBinding(event);
      if (!binding) return;
      writeMuteBinding(binding);
      setMuteBindingState(binding);
      setMuteRecording(false);
    };
    const onMouseDown = (event: MouseEvent) => {
      if (event.button !== 1) return;
      event.preventDefault();
      event.stopPropagation();
      writeMuteBinding("Mouse1");
      setMuteBindingState("Mouse1");
      setMuteRecording(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("mousedown", onMouseDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("mousedown", onMouseDown, true);
    };
  }, [active, muteRecording]);

  return (
    <div
      className={embedded ? "panel-embedded" : "modal-backdrop"}
      onClick={embedded ? undefined : onClose}
    >
      <section
        className={`modal settings-dialog${embedded ? " is-embedded" : ""}`}
        role={embedded ? "region" : "dialog"}
        aria-modal={embedded ? undefined : true}
        aria-label="画匣设置"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="modal-title-row">
          <div>
            <p className="eyebrow">SETTINGS</p>
            <h2>画匣设置</h2>
          </div>
          {!embedded && (
            <button
              type="button"
              className="icon-button"
              onClick={onClose}
              aria-label="关闭设置"
            >
              <CloseIcon />
            </button>
          )}
        </div>

        <div className="settings-body">
          <nav className="settings-nav" aria-label="设置分组">
            {/*
              1.4.19：设置搜索。按「标签 + 关键词」匹配，搜「镭射」「里程条」
              「壁纸」都能直接跳到对应页；搜不到时给一句提示，不留空白。
            */}
            <div className="settings-search">
              <SearchIcon width={13} height={13} />
              <input
                value={settingsQuery}
                onChange={(event) => setSettingsQuery(event.target.value)}
                placeholder="搜索设置…"
                aria-label="搜索设置"
                spellCheck={false}
              />
              {settingsQuery ? (
                <button
                  type="button"
                  className="settings-search-clear"
                  onClick={() => setSettingsQuery("")}
                  aria-label="清空搜索"
                >
                  <CloseIcon width={11} height={11} />
                </button>
              ) : null}
            </div>
            {filteredGroups.length === 0 ? (
              <p className="settings-nav-empty">没有匹配的设置项</p>
            ) : (
              filteredGroups.map((group) => {
                const isOpen =
                  settingsQuery.length > 0 || group.title === activeGroup.title;
                return (
                  <div className="settings-nav-group" key={group.title}>
                    <button
                      type="button"
                      className={`settings-nav-group-title is-button${
                        group.title === activeGroup.title ? " is-active" : ""
                      }`}
                      onClick={() => setTab(group.tabs[0].key)}
                      title={`进入「${group.title}」`}
                    >
                      {group.title}
                      <span className="settings-nav-group-count">
                        {group.tabs.length}
                      </span>
                    </button>
                    {isOpen &&
                      group.tabs.map((entry) => (
                        <button
                          key={entry.key}
                          type="button"
                          className={`settings-nav-item${tab === entry.key ? " is-active" : ""}`}
                          onClick={() => setTab(entry.key)}
                        >
                          {entry.label}
                        </button>
                      ))}
                  </div>
                );
              })
            )}
          </nav>

          <div className={`settings-content ${contentDir}`} ref={contentRef}>
            {/* 大类内分段：同一类的几页并排一行，避免左侧列表过长 */}
            {activeGroup.tabs.length > 1 && settingsQuery.length === 0 && (
              <div className="settings-segments" role="tablist">
                <span className="settings-segments-title">{activeGroup.title}</span>
                {activeGroup.tabs.map((entry) => (
                  <button
                    key={entry.key}
                    type="button"
                    role="tab"
                    aria-selected={tab === entry.key}
                    className={`settings-segment${tab === entry.key ? " is-active" : ""}`}
                    onClick={() => setTab(entry.key)}
                  >
                    {entry.label}
                  </button>
                ))}
              </div>
            )}
            {tab === "general" && (
              <>
                <h3>视图</h3>
                {/*
                  1.4.19：窗口三键穿透（管理员点名第 12、13 项）。
                  详情页会盖住右上角的最小化/最大化/关闭，这里给两个开关：
                  平时穿透、沉浸模式穿透（沉浸时默认完全透明，鼠标靠近才显形）。
                */}
                <label className="settings-row">
                  <span>详情页时窗口三键可点</span>
                  <input
                    type="checkbox"
                    checked={passthrough}
                    onChange={(event) => {
                      setPassthrough(event.target.checked);
                      writePassthrough(event.target.checked);
                    }}
                  />
                </label>
                <label className="settings-row">
                  <span>沉浸模式显示窗口三键</span>
                  <input
                    type="checkbox"
                    checked={immersiveControls}
                    onChange={(event) => {
                      setImmersiveControls(event.target.checked);
                      writeImmersiveControls(event.target.checked);
                    }}
                  />
                </label>
                <p className="settings-hint">
                  沉浸模式下三键完全透明，鼠标移到右上角就能点——盲选到位置直接触发。
                  关掉这一项，沉浸时就不显示三键。
                </p>
                {/*
                  1.4.14 → 1.5.29（管理员 2026-12-09 点名「画廊和影匣的卡面大小都是
                  相对窗口的，我不要，我要绝对大小，且两个大小独立，有记忆」）：

                  存的不再是「一行几个」，而是**卡片宽度（px）**。网格用
                  `repeat(auto-fill, Npx)`，窗口变宽只会多排几列，卡片本身的宽度不动。
                  画匣 / 影匣 / 合集各一份 key，调一边不影响另外两边。
                */}
                <label className="settings-row">
                  <span>画匣卡片宽度（Ctrl+滚轮也能调）</span>
                  <span className="settings-inline">
                    <input
                      type="range"
                      min={CARD_WIDTH_MIN.gallery}
                      max={CARD_WIDTH_MAX.gallery}
                      step={CARD_WIDTH_STEP}
                      value={galleryCardWidth}
                      onChange={(event) => {
                        const next = writeCardSize(
                          Number(event.target.value),
                          "gallery",
                        );
                        setGalleryCardWidth(next);
                      }}
                    />
                    <strong>{galleryCardWidth}px</strong>
                  </span>
                </label>
                <p className="settings-hint">
                  {CARD_WIDTH_MIN.gallery}~{CARD_WIDTH_MAX.gallery} 像素，默认{" "}
                  {CARD_WIDTH_DEFAULT.gallery}px。窗口拉宽只会多排几列，卡片大小不变。
                </p>
                <label className="settings-row">
                  <span>影匣卡片宽度（Ctrl+滚轮也能调）</span>
                  <span className="settings-inline">
                    <input
                      type="range"
                      min={CARD_WIDTH_MIN.video}
                      max={CARD_WIDTH_MAX.video}
                      step={CARD_WIDTH_STEP}
                      value={videoCardWidth}
                      onChange={(event) => {
                        const next = writeCardSize(
                          Number(event.target.value),
                          "video",
                        );
                        setVideoCardWidth(next);
                      }}
                    />
                    <strong>{videoCardWidth}px</strong>
                  </span>
                </label>
                <p className="settings-hint">
                  影匣视频网格单独一份（默认 {CARD_WIDTH_DEFAULT.video}px），和画匣互不影响。
                </p>
                <label className="settings-row">
                  <span>合集封面墙卡片宽度</span>
                  <span className="settings-inline">
                    <input
                      type="range"
                      min={CARD_WIDTH_MIN.series}
                      max={CARD_WIDTH_MAX.series}
                      step={CARD_WIDTH_STEP}
                      value={seriesCardWidth}
                      onChange={(event) => {
                        const next = writeCardSize(
                          Number(event.target.value),
                          "series",
                        );
                        setSeriesCardWidth(next);
                      }}
                    />
                    <strong>{seriesCardWidth}px</strong>
                  </span>
                </label>
                <p className="settings-hint">
                  主页合集条与合集标签页里的封面墙共用这一份（默认{" "}
                  {CARD_WIDTH_DEFAULT.series}px）。
                </p>
                {/* 1.5.27（主人）：工具栏半透明，默认 20%，灰色打底。 */}
                <label className="settings-row">
                  <span>工具栏透明度</span>
                  <span className="settings-inline">
                    <input
                      type="range"
                      min={0}
                      max={90}
                      step={5}
                      value={toolbarAlpha}
                      onChange={(event) => {
                        const next = Number(event.target.value);
                        setToolbarAlpha(next);
                        writeToolbarAlpha(next);
                      }}
                    />
                    <strong>{toolbarAlpha}%</strong>
                  </span>
                </label>
                <p className="settings-hint">
                  画匣 / 影匣顶栏、阅读器工具栏、视频详情头共用这一档；灰色打底 + 背景虚化，
                  默认 {TOOLBAR_ALPHA_DEFAULT}% 既能看清按钮又不挡封面。0% = 完全透明（只留虚化）。
                </p>
                {/*
                  1.4.19（管理员点名「影匣主界面每个视频卡片都展现了详情信息。
                  默认关掉，设置里给接口，可以自行开启」）。
                */}
                <label className="settings-row">
                  <span>视频卡片显示详情</span>
                  <input
                    type="checkbox"
                    checked={videoCardInfo}
                    onChange={(event) => {
                      const next = event.target.checked;
                      setVideoCardInfo(next);
                      try {
                        window.localStorage.setItem("huaxia.video.cardInfo", next ? "1" : "0");
                      } catch {
                        // 存不了就只在本次生效
                      }
                      window.dispatchEvent(new CustomEvent("huaxia:video-card-info"));
                    }}
                  />
                </label>
                <p className="settings-hint">
                  打开后影匣卡片会显示分辨率、体积、评分、tag 与备注；默认关闭，
                  只留文件名，封面更大更好认。
                </p>
                <label className="settings-row">
                  <span>默认浏览方式</span>
                  <select
                    value={viewMode}
                    onChange={(event) =>
                      onViewModeChange(event.target.value === "pages" ? "pages" : "scroll")
                    }
                  >
                    <option value="scroll">网格滚动（一次看全部）</option>
                    <option value="pages">分页浏览（翻页看）</option>
                  </select>
                </label>
                <label className="settings-row">
                  <span>双击画集卡片</span>
                  <select
                    value={cardDoubleOpen}
                    onChange={(event) => {
                      const next = event.target.value;
                      setCardDoubleOpen(next);
                      try {
                        window.localStorage.setItem("huaxia.ui.cardDoubleOpen", next);
                      } catch {
                        // 存不了就只在本次生效
                      }
                    }}
                  >
                    <option value="immersive">直接阅读（沉浸）</option>
                    <option value="normal">直接阅读（普通）</option>
                    <option value="off">不处理（只弹详情）</option>
                  </select>
                </label>
                <label className="settings-row">
                  <span>详情浮层停靠</span>
                  <select
                    value={detailDock}
                    onChange={(event) =>
                      onDetailDockChange(event.target.value === "dock" ? "dock" : "float")
                    }
                  >
                    <option value="float">浮动（盖在画廊上）</option>
                    <option value="dock">停靠（挤开画廊）</option>
                  </select>
                </label>

                <h3>标签</h3>
                <label className="settings-row">
                  <span>打开新页面时</span>
                  <select
                    value={tabSettings.newBehavior}
                    onChange={(event) =>
                      updateTabSettings({
                        newBehavior: event.target.value === "reuse" ? "reuse" : "new",
                      })
                    }
                  >
                    <option value="new">新建标签</option>
                    <option value="reuse">复用已有标签</option>
                  </select>
                </label>
                <label className="settings-row">
                  <span>新标签打开</span>
                  <select
                    value={tabSettings.newTabPage}
                    onChange={(event) =>
                      updateTabSettings({
                        newTabPage: event.target.value === "bing" ? "bing" : "huaxia",
                      })
                    }
                  >
                    <option value="huaxia">画匣新页（默认）</option>
                    <option value="bing">Bing</option>
                  </select>
                </label>
                <label className="settings-row">
                  <span>启动时打开</span>
                  <select
                    value={tabSettings.startupMode}
                    onChange={(event) => {
                      const value = event.target.value;
                      updateTabSettings({
                        startupMode: (value === "last" || value === "specific"
                          ? value
                          : "home") as StartupMode,
                      });
                    }}
                  >
                    <option value="home">主页</option>
                    <option value="last">上次的标签</option>
                    <option value="specific">指定收藏</option>
                  </select>
                </label>
                {tabSettings.startupMode === "specific" && (
                  <>
                    <label className="settings-row">
                      <span>指定类型</span>
                      <select
                        value={tabSettings.startupKind}
                        onChange={(event) =>
                          updateTabSettings({
                            startupKind: (event.target.value === "loose"
                              ? "loose"
                              : "collection") as StartupTargetKind,
                            startupId: null,
                          })
                        }
                      >
                        <option value="collection">收藏夹</option>
                        <option value="loose">散图收藏夹</option>
                      </select>
                    </label>
                    {tabSettings.startupKind !== "loose" && (
                      <label className="settings-row">
                        <span>指定收藏夹</span>
                        <select
                          value={tabSettings.startupId ?? ""}
                          onChange={(event) =>
                            updateTabSettings({
                              startupId: event.target.value
                                ? Number(event.target.value)
                                : null,
                            })
                          }
                        >
                          <option value="">未选择（回主页）</option>
                          {collections.map((collection) => (
                            <option key={collection.id} value={collection.id}>
                              {collection.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                  </>
                )}
                <label className="settings-row">
                  <span>启动时盖住内容</span>
                  <select
                    value={tabSettings.masked ? "1" : "0"}
                    onChange={(event) =>
                      updateTabSettings({ masked: event.target.value === "1" })
                    }
                  >
                    <option value="0">不盖，直接显示</option>
                    <option value="1">先盖住，点一下才显示</option>
                  </select>
                </label>
                <label className="settings-row">
                  <span>退出时彻底关闭所有标签</span>
                  <input
                    type="checkbox"
                    checked={tabSettings.clearTabsOnExit === true}
                    onChange={(event) =>
                      updateTabSettings({ clearTabsOnExit: event.target.checked })
                    }
                  />
                </label>
                <p className="settings-hint">
                  默认关闭：下次启动会原样恢复本次打开的标签（含网页和画集）。
                  勾选后，退出时清空全部标签，下次只显示主页。启动模式与指定收藏在下次启动时生效。
                </p>

                {/*
                  M9.11 动效「总开关」的可发现性：原来只在「数据与运维」里，
                  想关动效的人得先猜到去那一页。搬到「外观与布局 → 通用」，
                  并按任务书补一句「卡顿时可关」。
                */}
                <h3 style={{ marginTop: 18 }}>动效</h3>
                <p className="settings-hint">
                  完整：位移、缩放、编排全开；简化：只保留透明度变化，去掉位移与缩放；关闭：所有状态变化瞬时完成。
                  卡顿时可关。系统开启「减少动态效果」时自动按简化档处理。
                </p>
                <div className="diag-actions">
                  {(["full", "reduced", "off"] as const).map((lv) => (
                    <button
                      key={lv}
                      type="button"
                      className={`btn btn-compact${motionLevel === lv ? "" : " btn-quiet"}`}
                      onClick={() => {
                        setMotionLevel(lv);
                        setMotionLevelState(lv);
                      }}
                    >
                      {lv === "full" ? "完整" : lv === "reduced" ? "简化" : "关闭"}
                    </button>
                  ))}
                </div>
              </>
            )}

            {tab === "reading" && (
              <>
                <h3>阅读偏好</h3>
                {/*
                  1.4.19（管理员点名「顶部应始终有此功能，且自动呼出工具栏关掉，
                  设置里留接口即可」）：留接口。
                  1.4.22（管理员点名「沉浸模式我要只有画面」）：默认改回自动折叠。
                */}
                <label className="settings-row">
                  <span>沉浸模式工具栏</span>
                  <select
                    value={immersiveBar}
                    onChange={(event) => {
                      const next = event.target.value;
                      setImmersiveBar(next);
                      try {
                        window.localStorage.setItem("huaxia.reader.immersiveBar", next);
                      } catch {
                        // 存不了就只在本次生效
                      }
                    }}
                  >
                    <option value="auto">自动折叠（默认，沉浸只有画面）</option>
                    <option value="always">常显（可拖动 / 双击全屏）</option>
                  </select>
                </label>
                <p className="settings-hint">
                  自动折叠时沉浸态只有画面，鼠标移到上/下边缘才浮出工具栏，移开 1.2 秒收回。
                  常显时顶栏一直在，按住空白处可拖动窗口、双击可切换全屏。
                </p>
                <PrefToggle
                  flagKey="huaxia.reader.autoProfile"
                  label="按画集类别自动套用阅读档案"
                  hint="漫画双页沉浸、写真单页撑宽、动图自动播放。只在打开画集时套一次默认值，手动改过就以手动为准；关掉则完全按记忆走。"
                />
                <PrefToggle
                  flagKey="huaxia.reader.showPageHud"
                  label="沉浸模式显示页码与进度线"
                  hint="关掉后沉浸阅读只剩画面本身，更彻底的沉浸（下次打开阅读生效）。"
                />
                {/* 1.5.19：翻页方式三档。默认「直接」= 换页即换图的硬切。 */}
                <label className="settings-row">
                  <span>翻页方式</span>
                  <select
                    value={readerPageMode}
                    onChange={(event) => {
                      const next = event.target.value as "none" | "slide" | "book";
                      setReaderPageMode(next);
                      try {
                        window.localStorage.setItem("huaxia.reader.pageMode", next);
                        // 旧的布尔开关（A16）一并归零，免得它把「直接」又改回滑动。
                        window.localStorage.setItem("huaxia.reader.pageTransition", "0");
                      } catch {
                        // 存不了就只在本次生效
                      }
                      window.dispatchEvent(
                        new CustomEvent("huaxia:reader-page-mode", { detail: next }),
                      );
                    }}
                  >
                    <option value="none">直接（零动画，翻到哪张就是哪张）</option>
                    <option value="slide">滑动（新页从侧面滑入 160ms）</option>
                    <option value="book">翻书（沿书脊翻转 240ms）</option>
                  </select>
                </label>
                <p className="settings-hint">
                  阅读时动效让位给图像：选「直接」不做任何淡入、模糊、位移，换页就是换图，
                  不会有一帧花屏；想看过渡感再选滑动或翻书。改完立即对当前阅读生效。
                </p>

                {/* 1.4.1：滚轮里程条。拖到哪就是哪，不写死数字。 */}
                <h3>滚轮翻页里程</h3>
                <p className="settings-hint">
                  滚轮不再一滚就翻——先攒行程，攒够里程才翻一次，防误触。
                  里程条只给视频用：影匣沉浸播放时滚轮攒够里程翻到队列里的下一个。
                  图片页没有里程条，滚一下就翻页。
                </p>
                <WheelThresholdSlider
                  storageKey="huaxia.reader.wheelVideo"
                  label="影像翻页里程（默认 3 下滚轮）"
                  fallback={300}
                />
                <WheelHintSettings />
                <WheelActionPicker />
                <PlayOrderPicker />

                <p className="settings-hint">
                  图片管理在阅读器工具栏（图片角标按钮）和详情页都有：可增删 zip/cbz
                  的单页，删除先进回收站。
                </p>
              </>
            )}

            {tab === "personalize" && <PersonalizeSettings />}
            {tab === "wallpaper" && <WallpaperLockSettings />}
            {tab === "web" && <BrowserPrefsSettings />}

            {tab === "browser" && <BrowserDataSettings />}

            {tab === "userscript" && <UserscriptSettings />}

            {tab === "adblock" && <AdblockSettings />}

            {tab === "keys" && (
              <>
                <h3>阅读器快捷键（点击右侧按钮后按新键）</h3>
                <div className="keys-editor">
                  {(Object.keys(SHORTCUT_LABELS) as ShortcutAction[]).map(
                    (action) => (
                      <div className="keys-row" key={action}>
                        <span className="keys-row-label">
                          {SHORTCUT_LABELS[action]}
                        </span>
                        <button
                          type="button"
                          className={`keys-binding${
                            recording === action ? " is-recording" : ""
                          }`}
                          onClick={() =>
                            setRecording(recording === action ? null : action)
                          }
                          title="点击后按新的按键组合（Esc 取消）"
                        >
                          {recording === action
                            ? "按新键…"
                            : describeBinding(bindings[action])}
                        </button>
                        <button
                          type="button"
                          className="nav-mini"
                          title="清除绑定"
                          onClick={() => {
                            const next = { ...bindings, [action]: "" };
                            setBindings(next);
                            saveShortcuts(next);
                          }}
                        >
                          ×
                        </button>
                      </div>
                    ),
                  )}
                </div>
                {keyHint && <p className="keys-hint">{keyHint}</p>}
                <button
                  type="button"
                  className="btn btn-quiet btn-compact"
                  onClick={() => {
                    const next = { ...DEFAULT_SHORTCUTS };
                    setBindings(next);
                    saveShortcuts(next);
                    setKeyHint("已恢复默认键位");
                  }}
                >
                  恢复默认
                </button>

                <h3>结构键（固定）</h3>
                <table className="settings-keys">
                  <tbody>
                    {FIXED_KEYS.map((row) => (
                      <tr key={row.keys}>
                        <td className="settings-keys-action">{row.action}</td>
                        <td className="settings-keys-keys">{row.keys}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>

                {/*
                  1.4.21（管理员点名「配置一键全局静音快捷键绑定接口，
                  默认鼠标滚轮按一下」）：
                  全局静音 = 所有播放器一起静音，默认按下鼠标中键（滚轮按一下）。
                  这里可以改成任意键或组合键。
                */}
                <h3>全局静音</h3>
                <div className="keys-editor">
                  <div className="keys-row">
                    <span className="keys-row-label">一键静音（所有播放器）</span>
                    <button
                      type="button"
                      className={`keys-binding${
                        muteRecording ? " is-recording" : ""
                      }`}
                      onClick={() => setMuteRecording(!muteRecording)}
                      title="点击后按新键，或按下鼠标中键（Esc 取消）"
                    >
                      {muteRecording
                        ? "按新键…"
                        : describeMuteBinding(muteBinding)}
                    </button>
                    <button
                      type="button"
                      className="nav-mini"
                      title="恢复默认（鼠标中键）"
                      onClick={() => {
                        writeMuteBinding(DEFAULT_MUTE_BINDING);
                        setMuteBindingState(DEFAULT_MUTE_BINDING);
                      }}
                    >
                      ↺
                    </button>
                  </div>
                </div>
                <p className="settings-hint">
                  默认按下鼠标中键（滚轮按一下）切换静音，所有播放器一起生效。
                  输入框里按中键仍是粘贴，不会被抢。
                </p>
              </>
            )}

            {tab === "gestures" && (
              <>
                <h3>鼠标手势（阅读器内生效）</h3>
                <div className="keys-editor">
                  {(Object.keys(GESTURE_LABELS) as GestureSlot[]).map((slot) => (
                    <div className="keys-row" key={slot}>
                      <span className="keys-row-label">{GESTURE_LABELS[slot]}</span>
                      <select
                        className="keys-select"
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
                    </div>
                  ))}
                </div>
                <button
                  type="button"
                  className="btn btn-quiet btn-compact"
                  onClick={() => {
                    const next = { ...DEFAULT_GESTURES };
                    setGestures(next);
                    saveGestures(next);
                  }}
                >
                  恢复默认手势
                </button>
                <p className="settings-hint">
                  点击分区（左/中/右）在阅读器里直接拖动两条竖线调整宽度；缩放只走
                  Ctrl+滚轮，普通滚轮不再改缩放。
                </p>
              </>
            )}

            {tab === "storage" && (
              <>
                <h3>当前库</h3>
                <p className="settings-kv">
                  <span>库名</span>
                  <strong>{library.libraryName ?? "未命名库"}</strong>
                </p>
                <p className="settings-kv">
                  <span>路径</span>
                  <strong title={library.libraryPath ?? ""}>{library.libraryPath}</strong>
                </p>
                <p className="settings-kv">
                  <span>画集</span>
                  <strong>{library.archiveCount} 个 · {formatBytes(library.totalSize)}</strong>
                </p>
                {library.missingCount > 0 && (
                  <p className="settings-kv is-warn">
                    <AlertIcon width={12} height={12} />
                    <span>{library.missingCount} 个文件缺失</span>
                  </p>
                )}
                <button
                  type="button"
                  className="btn btn-quiet btn-compact"
                  disabled={!library.libraryPath}
                  onClick={() => {
                    if (library.libraryPath) {
                      void api.revealInExplorer(library.libraryPath);
                    }
                  }}
                >
                  <FolderIcon width={13} height={13} />
                  在资源管理器中显示
                </button>
                <p className="settings-hint">
                  更换库目录请用左上角的库选择器；封面缓存与备份都在库目录的 .gallery 下。
                </p>
                {libraryOps && (
                  <div className="settings-library-ops">
                    <button
                      type="button"
                      className="btn btn-primary btn-compact"
                      disabled={libraryOps.importing}
                      onClick={libraryOps.onPickFiles}
                    >
                      导入压缩包
                    </button>
                    <button
                      type="button"
                      className="btn btn-compact"
                      disabled={libraryOps.importing}
                      onClick={libraryOps.onPickFolder}
                    >
                      导入文件夹
                    </button>
                    <button
                      type="button"
                      className="btn btn-compact"
                      disabled={libraryOps.scanning || libraryOps.importing}
                      onClick={libraryOps.onRunScan}
                    >
                      {libraryOps.scanning ? "正在同步…" : "重新扫描"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-quiet btn-compact"
                      disabled={libraryOps.importing}
                      onClick={libraryOps.onSwitchLibrary}
                    >
                      切换库目录
                    </button>
                    <p className="settings-hint">导入与扫描从侧栏迁到这里，侧栏只留浏览。</p>
                  </div>
                )}
              </>
            )}

            {tab === "backup" && (
              <>
                <h3>备份与迁移</h3>
                <p className="settings-hint">
                  备份 = 库快照（VACUUM INTO 一致性副本）+ 全部设置（含壁纸锁），
                  <b>不含媒体文件本体</b>。每日自动快照：库 + 设置各保留最近 7 份。
                  恢复前会自动再做一次安全快照，怎么折腾都有后路。
                </p>
                <div className="diag-actions">
                  <button
                    type="button"
                    className="btn btn-compact"
                    disabled={backupBusy}
                    onClick={() => void runBackupExport()}
                  >
                    {backupBusy ? "备份中…" : "立即备份"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet btn-compact"
                    onClick={() => void refreshBackups()}
                  >
                    刷新列表
                  </button>
                </div>
                {backupError && (
                  <p className="settings-hint" style={{ color: "var(--danger)" }}>
                    {backupError}
                  </p>
                )}
                {backupReport && (
                  <p className="settings-hint" style={{ color: "var(--ok, #7fc46f)" }}>
                    {backupReport}
                  </p>
                )}
                {restoreReport && (
                  <div className="diag-item diag-ok" style={{ borderRadius: 10 }}>
                    <span className="diag-mark">✓</span>
                    <span className="diag-detail">
                      恢复完成：库{restoreReport.restored_db ? "已替换" : "未动"}（
                      {restoreReport.archive_count} 本画集）· 设置
                      {restoreReport.restored_settings ? "已替换" : "未动"}
                      {restoreReport.warnings.length > 0
                        ? ` · ${restoreReport.warnings.join("；")}`
                        : ""}
                    </span>
                  </div>
                )}
                <ul className="diag-list">
                  {(backupList ?? []).map((entry) => (
                    <li key={entry.path} className="diag-item diag-ok">
                      <span className="diag-key">
                        {KIND_LABEL[entry.kind] ?? entry.kind}
                      </span>
                      <span className="diag-detail">
                        {entry.name} · {formatBytes(entry.size)} ·{" "}
                        {new Date(entry.created_ms).toLocaleString()}
                      </span>
                      <button
                        type="button"
                        className="btn btn-quiet btn-compact"
                        disabled={restoreBusy}
                        style={{ marginLeft: "auto" }}
                        onClick={() =>
                          setRestoreConfirm(
                            restoreConfirm === entry.path ? null : entry.path,
                          )
                        }
                      >
                        {restoreConfirm === entry.path ? "收起" : "恢复"}
                      </button>
                    </li>
                  ))}
                  {backupList && backupList.length === 0 && (
                    <li className="diag-item diag-ok">
                      <span className="diag-detail">还没有备份——点「立即备份」或等每日自动快照。</span>
                    </li>
                  )}
                </ul>
                {restoreConfirm && (
                  <div className="diag-item diag-bad" style={{ borderRadius: 10, marginTop: 12 }}>
                    <span className="diag-mark">⚠</span>
                    <span className="diag-detail">
                      即将用这份备份<b>覆盖当前库与设置</b>（恢复前会自动做安全快照）。
                      确认继续吗？
                    </span>
                    <button
                      type="button"
                      className="btn btn-compact"
                      disabled={restoreBusy}
                      style={{ marginLeft: "auto" }}
                      onClick={() => void runRestore(restoreConfirm)}
                    >
                      {restoreBusy ? "恢复中…" : "确认恢复"}
                    </button>
                  </div>
                )}
              </>
            )}

            {tab === "diag" && (
              <>
                <h3>动效档位</h3>
                <p className="settings-hint">
                  完整：位移、缩放、编排全开；简化：只保留透明度变化，去掉位移与缩放；关闭：所有状态变化瞬时完成。
                  系统开启「减少动态效果」时自动按简化档处理。
                </p>
                <div className="diag-actions">
                  {(["full", "reduced", "off"] as const).map((lv) => (
                    <button
                      key={lv}
                      type="button"
                      className={`btn btn-compact${motionLevel === lv ? "" : " btn-quiet"}`}
                      onClick={() => {
                        setMotionLevel(lv);
                        setMotionLevelState(lv);
                      }}
                    >
                      {lv === "full" ? "完整" : lv === "reduced" ? "简化" : "关闭"}
                    </button>
                  ))}
                </div>

                <h3 style={{ marginTop: 18 }}>启动时间线</h3>
                <p className="settings-hint">
                  本次启动各阶段（begin / mutex / building / setup / ready）耗时，
                  以及上一次是否卡死过、卡在哪一阶段。不用再翻 app.log。
                </p>
                <div className="diag-actions">
                  <button
                    type="button"
                    className="btn btn-compact"
                    disabled={startupBusy}
                    onClick={() => void loadStartup()}
                  >
                    {startupBusy ? "读取中…" : "查看启动时间线"}
                  </button>
                </div>
                {startupInfo && startupInfo.prevStuck && (
                  <div className="diag-item diag-bad" style={{ borderRadius: 10, marginTop: 8 }}>
                    <span className="diag-mark">⚠</span>
                    <span className="diag-detail">
                      上一次启动在 <b>{startupInfo.prevStuck.phase}</b> 阶段卡了{" "}
                      <b>{Math.round(startupInfo.prevStuck.ageMs / 1000)}</b> 秒，已自动清理并接管。
                    </span>
                  </div>
                )}
                {startupInfo && startupInfo.phases.length > 0 && (
                  <div style={{ marginTop: 10 }}>
                    {(() => {
                      const first = startupInfo.phases[0].at;
                      const last = startupInfo.phases[startupInfo.phases.length - 1].at;
                      const span = Math.max(1, last - first);
                      return startupInfo.phases.map((ph, i) => {
                        const next = startupInfo.phases[i + 1]?.at ?? ph.at;
                        const left = ((ph.at - first) / span) * 100;
                        const width = Math.max(1.5, ((next - ph.at) / span) * 100);
                        return (
                          <div key={`${ph.name}-${ph.at}`} style={{ marginBottom: 6 }}>
                            <div style={{ fontSize: 12, opacity: 0.8 }}>
                              {ph.name} · +{ph.at - first}ms
                            </div>
                            <div
                              style={{
                                position: "relative",
                                height: 8,
                                borderRadius: 4,
                                background: "rgba(255,255,255,0.08)",
                              }}
                            >
                              <span
                                style={{
                                  position: "absolute",
                                  top: 0,
                                  bottom: 0,
                                  left: `${left}%`,
                                  width: `${width}%`,
                                  borderRadius: 4,
                                  background: "var(--accent, #e8a35c)",
                                }}
                              />
                            </div>
                          </div>
                        );
                      });
                    })()}
                    <p className="settings-hint">
                      总计 {startupInfo.phases[startupInfo.phases.length - 1].at - startupInfo.phases[0].at} ms
                    </p>
                  </div>
                )}
                {startupInfo && startupInfo.phases.length === 0 && (
                  <p className="settings-hint">这次运行没有留下阶段记录（可能是旧版本启动的）。</p>
                )}

                <h3>健康自检</h3>
                <p className="settings-hint">
                  一键检查：库连接 / 完整性 / 库盘可写 / 引擎加速键挂载 / 广告拦截 /
                  用户脚本 / 壁纸锁 / 日志体积。出问题时先跑这里，再导出诊断包。
                </p>
                <div className="diag-actions">
                  <button
                    type="button"
                    className="btn btn-compact"
                    disabled={healthBusy}
                    onClick={() => void runHealthCheck()}
                  >
                    {healthBusy ? "自检中…" : "跑自检"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet btn-compact"
                    disabled={diagBusy}
                    onClick={() => void exportDiag()}
                  >
                    {diagBusy ? "打包中…" : "导出诊断包"}
                  </button>
                </div>
                {diagError && (
                  <p className="settings-hint" style={{ color: "var(--danger)" }}>
                    {diagError}
                  </p>
                )}
                {diagBundlePath && (
                  <p className="settings-hint">诊断包已生成：{diagBundlePath}</p>
                )}
                {healthItems && (
                  <ul className="diag-list">
                    {healthItems.map((item) => (
                      <li
                        key={item.key}
                        className={`diag-item${item.ok ? " diag-ok" : " diag-bad"}`}
                      >
                        <span className="diag-mark">{item.ok ? "✓" : "✗"}</span>
                        <span className="diag-key">{item.key}</span>
                        <span className="diag-detail">{item.detail}</span>
                      </li>
                    ))}
                  </ul>
                )}

                {/*
                  1.4.12（管理员点名「没有日志补充日志方便调试修改」）：
                  以前出问题只能让人去 %APPDATA% 翻文件。现在这里直接看
                  应用日志尾部——卡顿、白屏、IPC 失败、前端异常都在同一条
                  时间线上，不用再猜。
                */}
                <h3 style={{ marginTop: 18 }}>应用日志</h3>
                <p className="settings-hint">
                  慢命令（超过 200ms）、前端异常、白屏探针、panic 都记在同一个文件里。
                  卡顿或闪退后先看这里，再导出诊断包。
                </p>
                <div className="diag-actions">
                  <button
                    type="button"
                    className="btn btn-compact"
                    disabled={logBusy}
                    onClick={() => void loadAppLog()}
                  >
                    {logBusy ? "读取中…" : "查看最近日志"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet btn-compact"
                    onClick={() => void openLogFolder()}
                  >
                    打开日志目录
                  </button>
                </div>
                {/*
                  1.4.23（管理员点名「需要比较全面的日志方便你以后搜索资料和修理」）：
                  日志文件会轮转，事故往往跨过轮转边界，所以搜索同时覆盖
                  app.log 与 app.log.1。多个词用空格分隔，全部命中才算。
                */}
                <div className="log-search-row">
                  <input
                    type="search"
                    className="log-search-input"
                    value={logQuery}
                    placeholder="搜索日志：如 netdl 页数 / WARN / 卡顿"
                    onChange={(event) => setLogQuery(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") void searchAppLog();
                    }}
                  />
                  <select
                    className="log-search-level"
                    value={logLevel}
                    onChange={(event) => setLogLevel(event.target.value)}
                    aria-label="日志级别"
                  >
                    <option value="">全部级别</option>
                    <option value="WARN">只看 WARN</option>
                    <option value="ERROR">只看 ERROR</option>
                    <option value="INFO">只看 INFO</option>
                  </select>
                  <button
                    type="button"
                    className="btn btn-compact"
                    disabled={logBusy || !logQuery.trim()}
                    onClick={() => void searchAppLog()}
                  >
                    搜索
                  </button>
                </div>
                {logPath && (
                  <p className="settings-hint" style={{ wordBreak: "break-all" }}>
                    日志文件：{logPath}
                    {logDropped > 0 ? `（队列满丢弃 ${logDropped} 条）` : ""}
                  </p>
                )}
                {logText && (
                  <pre className="app-log-view">{logText}</pre>
                )}
              </>
            )}

            {tab === "guide" && (
              <>
                <h3>三步上手</h3>
                <ol className="guide-steps">
                  <li>
                    <strong>选一个库目录</strong>——建议放在容量够的盘，比如{" "}
                    <code>D://画匣库</code>。画集压缩包会<strong>复制</strong>进这里（原文件不动），
                    索引、封面、标签都存在库里的 <code>.gallery</code>。
                  </li>
                  <li>
                    <strong>导入</strong>——点「导入压缩包」选 ZIP/CBZ/7Z/RAR，
                    或直接把文件拖进窗口；一个压缩包 = 一个画集，同包多图 = 多页。
                  </li>
                  <li>
                    <strong>双击开始看</strong>——阅读里 <code>←</code>/<code>→</code>{" "}
                    翻页，<code>F</code> 沉浸，<code>右键</code> 出菜单（缩放/播放/复制/壁纸）。
                  </li>
                </ol>

                <h3>阅读器速查</h3>
                <ul className="guide-list">
                  <li>翻页：方向键 / 空格 / PgUp、PgDn；首末页 Home、End</li>
                  <li>缩放：<code>+</code> <code>-</code> <code>0</code>，鼠标侧只认 <code>Ctrl+滚轮</code></li>
                  <li><code>D</code> 双页 ｜ <code>F</code> 沉浸（双击画面也行）｜ <code>T</code> 缩略图栏</li>
                  <li><code>Shift+P</code> GIF 播放（动图播完再翻页）｜ <code>Ctrl+1~9</code> 幻灯每 N 秒一页</li>
                  <li><code>B</code> 书签 ｜ <code>L</code> 书签列表 ｜ <code>Alt+←/→</code> 上下本</li>
                  <li><strong>收藏页</strong>：<code>P</code> 单页收藏；双页时 <code>[</code> 收藏左页、<code>]</code> 收藏右页</li>
                  <li>点击画面：左区上一页、中区开目录、右区下一页（边界可拖动，见「鼠标手势」）</li>
                  <li><code>Ctrl+C</code> 复制当前页 ｜ <code>Ctrl+Enter</code> 资源管理器定位</li>
                  <li><code>Ctrl+H</code> 老板键藏窗 ｜ <code>Ctrl+Shift+H</code> 呼回</li>
                  <li>鼠标后退侧键：沉浸态先退沉浸，再按退出阅读</li>
                </ul>

                <h3>从 exhentai 复制标签</h3>
                <ul className="guide-list">
                  <li>最省事：在作品页把标签区整块复制，直接粘进导入面板——画匣会自动从文本里抠出所有 tag 链接并还原成「大类 + 名字」。</li>
                  <li>
                    想要干净的纯文本：在该页面按 <code>F12</code> 打开控制台，粘贴这行回车
                    （<code>copy()</code> 是控制台专属，会把结果放进剪贴板）：
                    <code>copy([...document.querySelectorAll('a[href*="/tag/"]')].map(a =&gt; decodeURIComponent(a.href.split('/tag/')[1]).replace(/\+/g,' ')).join('\n'))</code>
                  </li>
                  <li>之后粘贴进画匣即是「female: kissing」这样的行，大类自动归位，不用一个个对照打。</li>
                </ul>

                <h3>一键抓取整部（支持 5 站）</h3>
                <ul className="guide-list">
                  <li>
                    <strong>能抓的站点</strong>：exhentai / e-hentai、nhentai.net、18comic（禁漫）、
                    wnacg（绅士漫画）。在 D2 面板「作品页网址」粘贴详情页地址 → 「开始抓取并入库」，
                    画匣会把整部图片逐张下载、打包成 CBZ 并自动入库打上「D2下载」来源标签。
                  </li>
                  <li>
                    <strong>exhentai / e-hentai</strong>：地址含 <code>/g/数字/</code>。白屏=未登录或无 exh 权限，
                    先点「登录 e-hentai」在主站登录再开 exhentai；系统代理 <code>127.0.0.1:65532</code> 要开着。
                  </li>
                  <li>
                    <strong>nhentai</strong>：地址含 <code>/g/数字/</code>，通过站内 API 取页表与标签，无需登录；
                    返回的是图片直链，逐张下载不走网页中转。
                  </li>
                  <li>
                    <strong>18comic（禁漫）</strong>：作品页地址含 <code>/album/数字/</code>。多章节作品会按章节逐页抓全；
                    部分新作品有图片混淆，若解析不出可改用 Cookie 登录后重试。
                  </li>
                  <li>
                    <strong>wnacg（绅士漫画）</strong>：作品页地址含 <code>aid-数字</code>（<code>photos-index-aid-…</code> 等）；
                    从图库页一次取全图片列表，支持 <code>wn01.cc</code> 这类数字镜像域名。
                  </li>
                  <li>
                    <strong>登录不上 / 抓取失败</strong>：D2 面板「Cookie 登录」可按站点域名粘贴浏览器 cookie
                    （exhentai / 18comic / wnacg / nhentai 四个预设）。抓取前先在浏览窗口打开作品页确认能看图，
                    再点「抓取当前页」最省事。其余站点仍可正常浏览，只是暂无解析器。
                  </li>
                  <li>
                    <strong>出口</strong>：完成后卡片可「打开库目录」；原文链接、首张图片、张数与失败数都在结果卡里。
                  </li>
                </ul>

                <h3>几个常用开关</h3>
                <ul className="guide-list">
                  <li>双击画集卡片直接开看（沉浸/普通可选）：设置 → 双击画集卡片</li>
                  <li>网页抓取登录失败：D2 面板里用「Cookie 登录」粘贴浏览器 cookie</li>
                  <li>内嵌浏览器广告拦截：D2 面板「浏览器设置」开关（改后需重开浏览窗口生效）</li>
                </ul>

                <h3>鼠标右键</h3>
                <ul className="guide-list">
                  <li>阅读器里右键：翻页 / 缩放 / 播放 / 复制页 / 设为壁纸</li>
                  <li>画集卡片右键：加入待看目录 / 移入回收站 / 打开所在位置</li>
                  <li>画廊空白处右键：导入 / 刷新 / 切视图 / 打开各面板 / 设置</li>
                </ul>

                <h3>常见问题</h3>
                <ul className="guide-list">
                  <li><strong>会不会上传我的图？</strong> 完全离线，不联网，不上传任何文件。</li>
                  <li><strong>库里存的是什么？</strong> 原始压缩包 + <code>.gallery</code>{" "}
                    里的索引与封面缓存；删库目录 = 全没了，挪目录请整目录搬。</li>
                  <li><strong>快捷键能改吗？</strong> 能，「快捷键」页点键位后按新组合即可。</li>
                  <li><strong>合集怎么建？</strong> 选中几个画集 → 右键「加入合集」/ 新建合集，
                    详情里能调整集数顺序、改每话名字、设封面。</li>
                  <li><strong>标签太多怎么办？</strong> 标签中心可批量选中合并、一键保存全部修改。</li>
                </ul>
              </>
            )}

            {tab === "more" && (
              <>
                <h3>更多面板</h3>
                <button type="button" className="btn btn-quiet" onClick={onOpenTagCenter}>
                  <TagIcon width={13} height={13} />
                  标签中心（分类 / 翻译 / 标签导图）
                </button>
                <button type="button" className="btn btn-quiet" onClick={onOpenD2}>
                  <BookIcon width={13} height={13} />
                  整本抓取（旧版·按章节合并）
                </button>
                <button type="button" className="btn btn-quiet" onClick={onOpenRelease}>
                  <RefreshIcon width={13} height={13} />
                  检查更新（更新画匣）
                </button>
                <p className="settings-hint">
                  散图收藏夹、待看目录、回收站都在左侧导航栏。
                </p>
              </>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}


/** 阅读偏好开关：直接读写 localStorage（Reader 用 usePersistentFlag 读同一键）。 */
function PrefToggle({
  flagKey,
  label,
  hint,
}: {
  flagKey: string;
  label: string;
  hint: string;
}) {
  const [on, setOn] = useState(() => {
    try {
      return window.localStorage.getItem(flagKey) !== "0";
    } catch {
      return true;
    }
  });
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, margin: "8px 0" }}>
      <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
        <input
          type="checkbox"
          checked={on}
          onChange={(event) => {
            const next = event.target.checked;
            setOn(next);
            try {
              window.localStorage.setItem(flagKey, next ? "1" : "0");
            } catch {
              // 无痕模式等存不了就算了
            }
          }}
        />
        <span>{label}</span>
      </label>
      <p className="settings-hint">{hint}</p>
    </div>
  );
}

/**
 * 1.4.1：滚轮里程条。
 *
 * 管理员要「图像化配置，自行拖拽里程条」——所以不用数字输入框，
 * 直接给一条可拖的 range，右边实时显示当前值。
 * 拖到哪就是哪，Reader 那边读同一个 localStorage 键。
 */
function WheelThresholdSlider({
  storageKey,
  label,
  fallback,
}: {
  storageKey: string;
  label: string;
  fallback: number;
}) {
  const [value, setValue] = useState(() => {
    try {
      const raw = window.localStorage.getItem(storageKey);
      const parsed = raw === null ? Number.NaN : Number(raw);
      return Number.isFinite(parsed) ? parsed : fallback;
    } catch {
      return fallback;
    }
  });
  return (
    <div className="wheel-slider-row">
      <div className="wheel-slider-head">
        <span>{label}</span>
        <strong>{value === 0 ? "关闭（滚一下就翻）" : value}</strong>
      </div>
      {/*
        1.4.16（管理员点名「里程条设置为 0 值模式，效果要和没启用过里程条一样」）：
        滑条最小值从 40 改成 0——拖到最左就是「关闭」，完全不攒行程、
        不显示里程条、滚一下就翻页，和 1.4.1 之前的行为一模一样。
      */}
      <input
        type="range"
        min={0}
        max={WHEEL_THRESHOLD_MAX}
        step={10}
        value={value}
        onChange={(event) => {
          const next = Number(event.target.value);
          setValue(next);
          try {
            window.localStorage.setItem(storageKey, String(next));
          } catch {
            // 存不了就只在本次生效
          }
        }}
      />
      <div className="wheel-slider-scale">
        <span>轻（易翻）</span>
        <span>重（防误触）</span>
      </div>
    </div>
  );
}

/**
 * 1.4.3：里程条显示开关 + 透明度。
 *
 * 管理员要求：显示与否可配；不启用时默认「翻一页视频换一个」（即不显示提示，
 * 但阈值仍然生效）；透明度 0~100% 可调。
 */
function WheelHintSettings() {
  const [enabled, setEnabled] = useState(() => {
    try {
      return window.localStorage.getItem("huaxia.reader.wheelHint") !== "0";
    } catch {
      return true;
    }
  });
  const [opacity, setOpacity] = useState(() => {
    try {
      const raw = window.localStorage.getItem("huaxia.reader.wheelOpacity");
      const parsed = raw === null ? Number.NaN : Number(raw);
      return Number.isFinite(parsed) ? parsed : 70;
    } catch {
      return 70;
    }
  });
  return (
    <div className="wheel-slider-row">
      <div className="wheel-slider-head">
        <span>里程条显示</span>
      </div>
      <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => {
            const next = event.target.checked;
            setEnabled(next);
            try {
              window.localStorage.setItem("huaxia.reader.wheelHint", next ? "1" : "0");
            } catch {
              // 同上
            }
          }}
        />
        <span>在视频页显示里程条</span>
      </label>
      <div className="wheel-slider-head" style={{ marginTop: 8 }}>
        <span>里程条透明度</span>
        <strong>{opacity}%</strong>
      </div>
      <input
        type="range"
        min={0}
        max={100}
        step={5}
        value={opacity}
        disabled={!enabled}
        onChange={(event) => {
          const next = Number(event.target.value);
          setOpacity(next);
          try {
            window.localStorage.setItem("huaxia.reader.wheelOpacity", String(next));
          } catch {
            // 同上
          }
        }}
      />
      <p className="settings-hint">
        图片页没有里程条，滚一下就翻页。关掉后视频页也不显示，
        但阈值仍然生效——滚够里程照样翻到队列里的下一个。
      </p>
    </div>
  );
}

/** 1.4.1：滚轮动作绑定。默认翻页；想分离控制可改音量。 */
function WheelActionPicker() {
  const [action, setAction] = useState<"flip" | "volume">(() => {
    try {
      return window.localStorage.getItem("huaxia.reader.wheelAction") === "volume"
        ? "volume"
        : "flip";
    } catch {
      return "flip";
    }
  });
  return (
    <div className="wheel-slider-row">
      <div className="wheel-slider-head">
        <span>滚轮动作</span>
      </div>
      <select
        value={action}
        onChange={(event) => {
          const next = event.target.value === "volume" ? "volume" : "flip";
          setAction(next);
          try {
            window.localStorage.setItem("huaxia.reader.wheelAction", next);
          } catch {
            // 同上
          }
        }}
      >
        <option value="flip">翻页（默认，图影统一）</option>
        <option value="volume">音量（分离控制）</option>
      </select>
      <p className="settings-hint">
        画廊里图和影混在一起，默认让滚轮统一管翻页最省心；
        想分离控制时再改成音量。
      </p>
    </div>
  );
}

/**
 * 1.4.1：播放排序。
 *
 * 队列循环 / 单个 / 随机循环。图和影杂糅的包也走同一套——
 * 播完一张图或一段视频，按这个规则决定下一个是谁。
 */
function PlayOrderPicker() {
  const [order, setOrder] = useState<"loop" | "single" | "shuffle">(() => {
    try {
      const raw = window.localStorage.getItem("huaxia.reader.playOrder");
      if (raw === "single" || raw === "shuffle") return raw;
      return "loop";
    } catch {
      return "loop";
    }
  });
  return (
    <div className="wheel-slider-row">
      <div className="wheel-slider-head">
        <span>播放排序</span>
      </div>
      <select
        value={order}
        onChange={(event) => {
          const next =
            event.target.value === "single"
              ? "single"
              : event.target.value === "shuffle"
                ? "shuffle"
                : "loop";
          setOrder(next);
          try {
            window.localStorage.setItem("huaxia.reader.playOrder", next);
          } catch {
            // 同上
          }
        }}
      >
        <option value="loop">队列循环（播完接下一个，到头回绕）</option>
        <option value="single">单个（播完就停）</option>
        <option value="shuffle">随机循环（不重复刚看过的）</option>
      </select>
      <p className="settings-hint">
        手动翻页永远按顺序走，不受随机影响——明确要「下一个」时不该被随机跳走。
      </p>
    </div>
  );
}
