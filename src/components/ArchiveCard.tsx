import {
  memo,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { assetUrl } from "../api";
import { holoActiveFor, readHoloStrength } from "./PersonalizeSettings";
import { formatBytes, formatDate, formatDateTime } from "../format";
import type { ArchiveCardData } from "../types";
import {
  AlertIcon,
  BookIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  HeartIcon,
  LogoIcon,
  StarIcon,
} from "./Icons";

interface ArchiveCardProps {
  card: ArchiveCardData;
  onOpen: (card: ArchiveCardData) => void;
  selectionMode?: boolean;
  selected?: boolean;
  /** 透传原始鼠标事件：修饰键策略由宿主统一处理（M4）。 */
  onToggleSelect?: (id: number, event?: ReactMouseEvent) => void;
  onQuickEdit?: (card: ArchiveCardData) => void;
  onRead?: (card: ArchiveCardData) => void;
  eager?: boolean;
  /** 队列视图：把这本在待看队列里往前/往后挪一格（不传＝不显示按钮）。 */
  onQueueMove?: (direction: -1 | 1) => void;
  /** 右键菜单：传了才启用（宿主负责定位与菜单内容）。 */
  onContextMenu?: (card: ArchiveCardData, x: number, y: number) => void;
  /** 队列两端禁用对应方向的按钮。 */
  queueEdges?: { upDisabled: boolean; downDisabled: boolean };
  /** 双击卡片：直接进阅读（模式由设置决定）。 */
  onOpenReader?: (card: ArchiveCardData, asQueue?: boolean) => void;
  /** 1.4.6：开始拖拽（宿主负责落点判定与动作）。 */
  onDragStart?: (card: ArchiveCardData, event: ReactPointerEvent) => void;
}

/**
 * 单张画集卡片。
 *
 * 用 `memo` 包住：滚动模式一次能挂上千张卡，而父组件的状态（搜索框输入、
 * 选中集合、Toast、浮层开关…）每次变化都会重渲染整棵树。这里的 props 全是
 * 稳定引用（卡片对象来自同一份 `items`，回调是 `useState` 的 setter 或
 * `useCallback`），所以浅比较几乎总能短路，只重渲染真正变化的那几张。
 */
function ArchiveCard({
  card,
  onOpen,
  onOpenReader,
  selectionMode = false,
  selected = false,
  onToggleSelect,
  onQuickEdit,
  onRead,
  eager = false,
  onQueueMove,
  queueEdges,
  onContextMenu,
  onDragStart,
}: ArchiveCardProps) {
  const [imageFailed, setImageFailed] = useState(false);
  /**
   * 1.4.6：镭射反光是否启用。
   * 只在挂载时读一次——设置页改了要重开画廊才生效，避免每张卡片都监听
   * localStorage（几百张卡就是几百次同步读，会拖慢滚动）。
   */
  const [holoOn] = useState(() => holoActiveFor("archive"));
  const [holoStrength] = useState(readHoloStrength);

  useEffect(() => {
    setImageFailed(false);
  }, [card.coverPath]);

  const cover =
    card.coverPath && !imageFailed ? assetUrl(card.coverPath) : null;

  const hasProgress = card.lastPage > 0 && card.pageCount > 0;
  const finished = hasProgress && card.lastPage >= card.pageCount;
  const progressPercent = hasProgress
    ? Math.min(100, Math.round((card.lastPage / card.pageCount) * 100))
    : 0;
  const readLabel = finished
    ? "重新阅读"
    : hasProgress
      ? "继续阅读"
      : "开始阅读";

  // 单击延迟 240ms 再开详情：详情抽屉一弹出来网格就重排，双击的第二下
  // 会落在别的卡片上（「双击点歪」，辅屏上必现）。延迟期间来了第二下就
  // 取消详情、直接开看。
  //
  // 1.4.12：这个延迟同时承担「等拖拽判定」的职责——拖拽阈值是 12px/120ms，
  // 240ms 足够覆盖，所以按住拖动时单击定时器会先被 pointerup 清掉，
  // 不会出现「拖完还弹了个详情」。
  const clickTimerRef = useRef<number | null>(null);
  const clearClickTimer = () => {
    if (clickTimerRef.current !== null) {
      window.clearTimeout(clickTimerRef.current);
      clickTimerRef.current = null;
    }
  };
  useEffect(() => clearClickTimer, []);

  /**
   * 1.4.12：宿主判定「真进拖拽态」时广播这个事件，卡片把待落地的单击取消。
   *
   * 以前拖完松手还会弹详情——因为 pointerdown 时挂的 240ms 定时器没人清。
   * 现在拖拽一开始就清掉，单击/双击/拖拽三条路彻底分开。
   */
  useEffect(() => {
    const cancel = () => clearClickTimer();
    window.addEventListener("huaxia:cancel-card-click", cancel);
    return () => window.removeEventListener("huaxia:cancel-card-click", cancel);
  }, []);

  const activate = (event?: ReactMouseEvent) => {
    // M4：Ctrl/Cmd/Shift 点选一律走宿主的选择状态机，不开详情。
    const wantsSelection =
      !!event && (event.ctrlKey || event.metaKey || event.shiftKey);
    if ((selectionMode || wantsSelection) && onToggleSelect) {
      onToggleSelect(card.id, event);
      return;
    }
    if (!onOpenReader) {
      onOpen(card);
      return;
    }
    clearClickTimer();
    clickTimerRef.current = window.setTimeout(() => {
      clickTimerRef.current = null;
      onOpen(card);
    }, 240);
  };

  return (
    <article
      data-card-id={card.id}
      /*
        1.4.11（管理员点名「拖到对应位置不能实现功能分离，拖放之后默认都是
        创建合集」）：以前卡片自己就带 `data-drop-action="newseries"`，
        于是拖到任何一张卡片上都被判成「建新合集」——收藏夹、合集、回收站
        这些真正的落点全被卡片盖住，功能分不开。
        现在卡片**不再是落点**，只保留 data-card-id 供「拖到卡片上」的
        预览逻辑自己判断（见 LibraryView 的 resolveDropTarget 调用处）。
      */
      className={`archive-card${card.missing ? " is-missing" : ""}${
        selectionMode ? " is-selecting" : ""
      }${selected ? " is-selected" : ""}${holoOn ? " holo-host" : ""}`}
      style={
        holoOn
          ? ({ ["--holo-strength" as string]: holoStrength / 100 } as React.CSSProperties)
          : undefined
      }
      onPointerMove={
        holoOn
          ? (event) => {
              // 1.4.6：镭射反光跟随指针。直接写 CSS 变量，不 setState——
              // 每帧重渲染整张卡片会掉帧（拖拽卡顿的教训）。
              const rect = event.currentTarget.getBoundingClientRect();
              const x = ((event.clientX - rect.left) / rect.width) * 100;
              const y = ((event.clientY - rect.top) / rect.height) * 100;
              event.currentTarget.style.setProperty("--holo-x", `${x}%`);
              event.currentTarget.style.setProperty("--holo-y", `${y}%`);
            }
          : undefined
      }
      onPointerDown={
        onDragStart ? (event) => onDragStart(card, event) : undefined
      }
      role="button"
      tabIndex={0}
      aria-label={
        selectionMode
          ? `${selected ? "取消选择" : "选择"} ${card.title}`
          : `打开 ${card.title}`
      }
      aria-pressed={selectionMode ? selected : undefined}
      onClick={(event) => activate(event)}
      onDoubleClick={(event) => {
        if (!onOpenReader) return;
        // 双击是「直接开看」：把还没落地的单击详情取消掉。
        clearClickTimer();
        event.preventDefault();
        event.stopPropagation();
        /*
          1.4.21（管理员点名「框选文件双击框选组直接播放框选队列」）：
          多选状态下双击任意一张 = 把整个选区按顺序当队列播。
          宿主通过 onOpenReader 的第二个参数拿到「队列」意图。
        */
        onOpenReader(card, selectionMode && selected);
      }}
      onContextMenu={
        onContextMenu
          ? (event) => {
              event.preventDefault();
              onContextMenu(card, event.clientX, event.clientY);
            }
          : undefined
      }
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          activate();
        }
      }}
    >
      {/* 1.4.6：镭射反光层。纯 CSS 变量驱动，不参与 React 重渲染。 */}
      {holoOn && <span className="holo-layer" aria-hidden="true" />}
      <div className="archive-cover">
        {cover ? (
          <img
            src={cover}
            alt=""
            loading={eager ? "eager" : "lazy"}
            decoding={eager ? "sync" : "async"}
            draggable={false}
            onError={() => setImageFailed(true)}
          />
        ) : (
          <div className="cover-placeholder">
            <LogoIcon width={28} height={28} />
            <span>{card.title.slice(0, 1).toUpperCase()}</span>
          </div>
        )}

        {/*
          1.5.0：角标从「四角各堆一堆」重排为「每角一个」。
          左上格式、右上评分、左下页数、右下进度 —— 之前左上堆了格式 + 进度两行，
          封面四角全占满、没有一处是干净的。现在信息量不变，但每角只有一个东西。
          材质（底/边/模糊/圆角/字号）已全部统一到 --scrim-*，语义只靠文字色区分。
        */}
        <span className="format-badge">{card.ext.toUpperCase()}</span>

        <span className="rating-badge" title={`评分 ${card.rating}`}>
          <StarIcon width={10} height={10} />
          {card.rating}
        </span>

        {/*
          1.4.23（管理员点名「画廊补充展示每个画廊有的面（页）数」）：
          页数一直显示在封面上，不用点进详情才知道这本有多少页。
          pageCount 为 0 表示还没扫过（或扫描失败），这时不显示，避免误导。
        */}
        {card.pageCount > 0 && (
          <span
            className="page-count-badge"
            title={`共 ${card.pageCount} 页`}
          >
            {card.pageCount} 页
          </span>
        )}

        {hasProgress && (
          <span
            className={`progress-badge${finished ? " is-finished" : ""}`}
            title={`上次读到第 ${card.lastPage} 页${
              card.lastReadAt ? ` · ${formatDateTime(card.lastReadAt)}` : ""
            }`}
          >
            <BookIcon width={10} height={10} />
            {finished ? "已读完" : `${card.lastPage} / ${card.pageCount}`}
          </span>
        )}

        {hasProgress && (
          <span className="cover-progress-track" aria-hidden="true">
            <span style={{ width: `${progressPercent}%` }} />
          </span>
        )}

        {selectionMode && (
          <span className={`select-check${selected ? " is-on" : ""}`}>
            {selected && <CheckIcon width={12} height={12} />}
          </span>
        )}

        {card.missing && (
          <div className="missing-overlay">
            <AlertIcon width={20} height={20} />
            文件缺失
          </div>
        )}

        {!selectionMode && onQueueMove && (
          <span className="archive-queue-controls">
            <button
              type="button"
              className="archive-quick is-queue"
              title="在队列里前移一格"
              aria-label={`把 ${card.title} 在队列里前移`}
              disabled={queueEdges?.upDisabled}
              onClick={(event) => {
                event.stopPropagation();
                onQueueMove(-1);
              }}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <ChevronUpIcon width={13} height={13} />
            </button>
            <button
              type="button"
              className="archive-quick is-queue"
              title="在队列里后移一格"
              aria-label={`把 ${card.title} 在队列里后移`}
              disabled={queueEdges?.downDisabled}
              onClick={(event) => {
                event.stopPropagation();
                onQueueMove(1);
              }}
              onKeyDown={(event) => event.stopPropagation()}
            >
              <ChevronDownIcon width={13} height={13} />
            </button>
          </span>
        )}

        {!selectionMode && <div className="archive-hover-hint">查看详情</div>}

        {!selectionMode && onRead && (
          <button
            type="button"
            className="archive-quick is-read"
            title={readLabel}
            aria-label={`${readLabel} ${card.title}`}
            onClick={(event) => {
              event.stopPropagation();
              onRead(card);
            }}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <BookIcon width={14} height={14} />
          </button>
        )}

        {!selectionMode && onQuickEdit && (
          <button
            type="button"
            className="archive-quick"
            title="收藏到…"
            aria-label={`把 ${card.title} 收藏到收藏夹`}
            onClick={(event) => {
              event.stopPropagation();
              onQuickEdit(card);
            }}
            onKeyDown={(event) => event.stopPropagation()}
          >
            <HeartIcon width={14} height={14} />
          </button>
        )}
      </div>

      <div className="archive-body">
        {/*
          1.5.0：标题从单行截断改成两行（CSS -webkit-line-clamp: 2）。
          单行在 200px 宽的卡上只能显示约 22 个字符，「[aruma] Ukaiyate
          Hosokute_Ch…」这种截断等于没给信息，用户必须点进详情才看到全名。
          两行能显示约 44 个字符，绝大多数标题能读完。
        */}
        <h3 title={card.fileName}>{card.title}</h3>
        {/*
          页数已经从封面角标拿掉了 —— 元信息行只留「体积 · 入库日期」，
          避免同一个数字在同一个卡片上出现两次。
        */}
        <div className="archive-meta">
          <span>{formatBytes(card.fileSize)}</span>
          <span className="meta-dot" />
          <span>{formatDate(card.addedAt)}</span>
        </div>
        {card.note && <p className="archive-note">{card.note}</p>}
        {card.error && (
          <div className="archive-warning" title={card.error}>
            <AlertIcon width={12} height={12} />
            索引异常
          </div>
        )}
      </div>
    </article>
  );
}

ArchiveCard.displayName = "ArchiveCard";

export default memo(ArchiveCard);
