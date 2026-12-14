/**
 * 1.4.6：画廊卡片拖拽。
 *
 * 管理员要求的是一个**大类**，后续还会扩展，所以这里把「拖到哪 = 做什么」
 * 做成一张可扩展的落点表，加一种落点只要往 DROP_ZONES 里加一条。
 *
 * 当前支持：
 * - 拖入导航条收藏夹 → 归类到该收藏夹
 * - 拖入合集 → 进合集并排到末尾
 * - 拖入回收站 → 移入回收站
 * - 拖到顶部标签条 → 新标签打开
 * - 拖到另一张卡片上 → 预览创建新合集
 * - 拖到标签中心 → 打开 tag 分析
 * - 拖出窗口 → 开新窗口阅读
 *
 * 性能纪律（管理员点名「注意帧率和性能优化，不要白屏卡死」）：
 * - 拖动中**不 setState**，直接改 DOM transform（60fps 不重渲染）。
 * - 落点判定用 `elementFromPoint` + `data-drop-*` 属性，不遍历 DOM。
 * - 原地留虚线框，虚线顺时针流动用 CSS animation，不占 JS。
 */

export type DropAction =
  | "collection"
  | "series"
  | "trash"
  | "newtab"
  | "newseries"
  | "taganalyze"
  | "detach";

export interface DropTarget {
  action: DropAction;
  /** 目标 id（收藏夹 id / 合集 id / 卡片 id）。 */
  id: number | null;
  /** 给用户看的落点名字。 */
  label: string;
}

/**
 * 从指针位置解析落点。
 *
 * 用 `data-drop-action` / `data-drop-id` / `data-drop-label` 三个属性，
 * 任何元素都能成为落点——加新落点不用改这个函数。
 *
 * 1.4.11：卡片本身不再声明 `data-drop-action`（以前它带 newseries，
 * 把收藏夹/合集/回收站这些真落点全盖住了，拖哪都是建合集）。
 * 现在显式落点优先；没命中显式落点时，才看指针底下是不是另一张卡片，
 * 是的话给出「拖到卡片上」的预览落点。
 */
export function resolveDropTarget(
  x: number,
  y: number,
  /** 正在拖的卡片 id：拖到自己身上不算落点。 */
  draggingCardId?: number | null,
): DropTarget | null {
  const element = document.elementFromPoint(x, y) as HTMLElement | null;
  if (!element) return null;

  // ① 显式落点优先（收藏夹 / 合集 / 回收站 / 标签条 / 标签中心）。
  const host = element.closest<HTMLElement>("[data-drop-action]");
  if (host) {
    const action = host.dataset.dropAction as DropAction | undefined;
    if (action) {
      const rawId = host.dataset.dropId;
      const id = rawId ? Number(rawId) : null;
      return {
        action,
        id: Number.isFinite(id) ? id : null,
        label: host.dataset.dropLabel ?? "",
      };
    }
  }

  // ② 没命中显式落点：看是不是落在另一张卡片上（建新合集的预览落点）。
  const card = element.closest<HTMLElement>("[data-card-id]");
  if (card) {
    const rawId = card.dataset.cardId;
    const id = rawId ? Number(rawId) : null;
    if (!Number.isFinite(id) || id === null) return null;
    if (draggingCardId != null && id === draggingCardId) return null;
    const title = card.querySelector("h3")?.textContent?.trim() ?? "";
    return {
      action: "newseries",
      id,
      label: title ? `与「${title}」建新合集` : "与这张卡建新合集",
    };
  }

  return null;
}

/** 指针是否已经拖出窗口（用于「拖出开新窗」）。 */
export function isOutsideWindow(x: number, y: number): boolean {
  return x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight;
}

/**
 * 拖动跟随：直接改元素 transform，不经过 React。
 *
 * 返回一个清理函数，松手时调用。
 */
export function attachDragFollow(
  ghost: HTMLElement,
  startX: number,
  startY: number,
): { move: (x: number, y: number) => void; cleanup: () => void } {
  // M9.3：阻尼跟随 —— pointermove 只写目标坐标，rAF 里 current += (target-current)*0.35。
  let targetX = 0;
  let targetY = 0;
  let currentX = 0;
  let currentY = 0;
  let raf = 0;
  const apply = () => {
    currentX += (targetX - currentX) * 0.35;
    currentY += (targetY - currentY) * 0.35;
    ghost.style.transform = `translate3d(${currentX}px, ${currentY}px, 0) rotate(2deg)`;
    if (Math.abs(targetX - currentX) + Math.abs(targetY - currentY) > 0.4) {
      raf = window.requestAnimationFrame(apply);
    } else {
      raf = 0;
    }
  };
  const move = (x: number, y: number) => {
    targetX = x - startX;
    targetY = y - startY;
    if (!raf) raf = window.requestAnimationFrame(apply);
  };
  const cleanup = () => {
    if (raf) window.cancelAnimationFrame(raf);
    raf = 0;
    ghost.style.transform = "";
  };
  return { move, cleanup };
}

/**
 * 1.5.26（主人 2026-12-08 第四轮反馈）：
 * 「卡片拖拽不实时，我要的是卡片封面直接跟着鼠标走，原地空着留虚线框」。
 *
 * 以前拖起来只有一个写着标题的小标签，封面不跟着走，手感像「拖了个名字」。
 * 现在直接把卡片**克隆一份**当幽灵：封面、标题、角标全在，跟指针 1:1 跟随
 * （不做阻尼插值 —— 那半拍延迟就是「不实时」的来源）。
 *
 * 三个纪律：
 * - 克隆体 `pointer-events: none`，并且把 `data-drop-*` 属性全部抹掉，
 *   免得它自己变成落点、或者挡住 `elementsFromPoint` 的判定；
 * - 尺寸锁死在原卡片的 getBoundingClientRect，缩放用 transform，
 *   不触发重排；
 * - 原地原卡片只留虚线框（CSS `.is-drag-origin`），内容隐藏。
 */
export function createCardGhost(
  source: HTMLElement,
  label?: string,
): { el: HTMLElement; badge: HTMLSpanElement | null } {
  const rect = source.getBoundingClientRect();
  const clone = source.cloneNode(true) as HTMLElement;
  clone.removeAttribute("id");
  clone.querySelectorAll("[data-drop-action], [data-drop-id], [data-drop-label]").forEach((node) => {
    const element = node as HTMLElement;
    element.removeAttribute("data-drop-action");
    element.removeAttribute("data-drop-id");
    element.removeAttribute("data-drop-label");
  });
  clone.querySelectorAll("[id]").forEach((node) => node.removeAttribute("id"));
  clone.classList.add("card-drag-ghost", "is-card");
  clone.classList.remove("is-drag-origin", "is-selected");
  clone.style.position = "fixed";
  clone.style.left = `${rect.left}px`;
  clone.style.top = `${rect.top}px`;
  clone.style.width = `${rect.width}px`;
  clone.style.height = `${rect.height}px`;
  clone.style.margin = "0";
  clone.style.zIndex = "9999";
  clone.style.pointerEvents = "none";
  clone.setAttribute("aria-hidden", "true");

  let badge: HTMLSpanElement | null = null;
  if (label) {
    badge = document.createElement("span");
    badge.className = "card-drag-badge";
    badge.textContent = label;
    clone.appendChild(badge);
  }
  document.body.appendChild(clone);
  return { el: clone, badge };
}

/** 幽灵跟手：直接写 transform，1:1 跟随，不插值。 */
export function followCardGhost(el: HTMLElement, dx: number, dy: number, tilted = true): void {
  el.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(1.04)${
    tilted ? " rotate(1.2deg)" : ""
  }`;
}

/**
 * 落点查找（1.5.26）。
 *
 * 以前只用 `elementFromPoint` 取最上面那一层 —— 幽灵卡片、拖拽插入线、
 * 或者任何一次「刚好浮在上面的图层」都会把真正的落点挡掉，表现就是
 * 「拖到回收站/收藏夹上松手，什么也没发生」。
 *
 * 现在用 `elementsFromPoint` 把整摞元素都取出来，从下往上找第一个带
 * `data-drop-action` 的；幽灵自身（pointer-events:none）天然不在栈里，
 * 但再多滤一遍更保险。
 */
export function findDropHostAt(
  x: number,
  y: number,
  ghost?: HTMLElement | null,
): HTMLElement | null {
  const stack = document.elementsFromPoint(x, y);
  for (const node of stack) {
    const element = node as HTMLElement;
    if (ghost && (element === ghost || ghost.contains(element))) continue;
    if (element.closest?.(".card-drag-ghost")) continue;
    const host = element.closest<HTMLElement>("[data-drop-action]");
    if (host) return host;
  }
  return null;
}

/** 指针底下是不是另一张卡片（卡间排序用），同样跳过幽灵自己。 */
export function findCardAt(
  x: number,
  y: number,
  ghost?: HTMLElement | null,
): HTMLElement | null {
  const stack = document.elementsFromPoint(x, y);
  for (const node of stack) {
    const element = node as HTMLElement;
    if (ghost && (element === ghost || ghost.contains(element))) continue;
    if (element.closest?.(".card-drag-ghost")) continue;
    const card = element.closest<HTMLElement>("[data-card-id]");
    if (card) return card;
  }
  return null;
}

/** 独立于卡片克隆绘制。即使卡片被裁切，落点说明也始终在视口内。 */
export function showDropHint(x: number, y: number, text: string, danger = false) {
  let el = document.querySelector<HTMLElement>(".hx-drop-tip");
  if (!el) {
    el = document.createElement("div");
    el.className = "hx-drop-tip";
    el.setAttribute("role", "status");
    document.body.append(el);
  }
  if (el.textContent !== text) el.textContent = text;
  el.classList.toggle("danger", danger);
  const right = x > window.innerWidth / 2;
  const above = y > window.innerHeight / 2;
  el.style.transform = `translate3d(${x + (right ? -16 : 16)}px,${y + (above ? -18 : 18)}px,0) translate(${right ? "-100%" : "0"},${above ? "-100%" : "0"})`;
}
export function hideDropHint() { document.querySelector(".hx-drop-tip")?.remove(); }

export function dragLooseCard(
  event: React.PointerEvent<HTMLElement>, sourceId: number,
  onDrop: (kind: string, id: number, after: boolean) => void,
  suppressClick: () => void,
) {
  if (event.button !== 0 || !event.isPrimary || event.pointerType === "touch") return;
  const source = event.currentTarget;
  const { clientX: x, clientY: y, pointerId } = event;
  let ghost: HTMLElement | null = null;
  let target: HTMLElement | null = null;
  let after = false;
  const clearTarget = () => target?.classList.remove("is-drop-hover", "insert-left", "insert-right");
  const move = (e: PointerEvent) => {
    if (e.pointerId !== pointerId) return;
    const dx = e.clientX - x, dy = e.clientY - y;
    if (!ghost) {
      if (Math.hypot(dx, dy) < 8) return;
      ghost = createCardGhost(source).el;
      source.classList.add("is-drag-origin");
      document.body.classList.add("is-card-dragging");
    }
    followCardGhost(ghost, dx, dy);
    const host = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-loose-drop]") ?? null;
    const next = host?.dataset.looseDrop === "order" && Number(host.dataset.id) === sourceId ? null : host;
    if (target !== next) { clearTarget(); target = next; }
    let hint = "拖到卡片之间排序，或拖到收藏和分区";
    if (target) {
      target.classList.add("is-drop-hover");
      if (target.dataset.looseDrop === "order") {
        const r = target.getBoundingClientRect();
        after = e.clientX > r.left + r.width / 2;
        target.classList.toggle("insert-left", !after);
        target.classList.toggle("insert-right", after);
        hint = `松开排在「${target.dataset.name}」${after ? "之后" : "之前"}`;
      } else hint = target.dataset.hint || hint;
    }
    showDropHint(e.clientX, e.clientY, hint, target?.dataset.looseDrop === "trash");
  };
  let stopped = false;
  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    if (ghost) { suppressClick(); ghost.remove(); hideDropHint(); }
    clearTarget(); source.classList.remove("is-drag-origin");
    document.body.classList.remove("is-card-dragging");
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", finish, true);
    window.removeEventListener("pointercancel", cleanup, true);
    window.removeEventListener("blur", cleanup);
    window.removeEventListener("keydown", key, true);
  };
  const finish = (e: PointerEvent) => {
    if (e.pointerId !== pointerId) return;
    if (ghost) move(e);
    cleanup();
    if (ghost && source.isConnected && target?.isConnected) onDrop(target.dataset.looseDrop!, Number(target.dataset.id), after);
  };
  const key = (e: KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopImmediatePropagation(); cleanup(); }
  };
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", finish, true);
  window.addEventListener("pointercancel", cleanup, true);
  window.addEventListener("blur", cleanup);
  window.addEventListener("keydown", key, true);
  return cleanup;
}
