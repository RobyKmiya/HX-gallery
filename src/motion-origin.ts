/**
 * Motion 2.0 · 浮层原点（M7.1 / M7.2 / M7.4）
 *
 * 浮层的原则：从触发它的地方出现。做法是记住最近一次指针位置，
 * 浮层挂载时把「相对浮层自身的原点」写成 CSS 变量，交给 motion.css 里的
 * 关键帧去用 transform-origin / clip-path。
 */
let lastX = typeof window !== "undefined" ? window.innerWidth / 2 : 0;
let lastY = typeof window !== "undefined" ? window.innerHeight / 2 : 0;
let installed = false;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export function installMotionOrigin(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener(
    "pointerdown",
    (event) => {
      lastX = event.clientX;
      lastY = event.clientY;
    },
    true,
  );
  // 浮层是条件渲染的：节点插入时补一次原点。
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of Array.from(record.addedNodes)) {
        if (!(node instanceof HTMLElement)) continue;
        applyMotionOrigin(node);
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
}

export function applyMotionOrigin(scope: HTMLElement): void {
  const targets: HTMLElement[] = [];
  if (scope.matches(".modal-backdrop, .modal, .hx-ctx-menu, .drawer-backdrop")) {
    targets.push(scope);
  }
  for (const el of Array.from(
    scope.querySelectorAll<HTMLElement>(".modal-backdrop, .modal, .hx-ctx-menu, .drawer-backdrop"),
  )) {
    targets.push(el);
  }
  for (const el of targets) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) continue;
    if (el.classList.contains("modal-backdrop") || el.classList.contains("drawer-backdrop")) {
      // 遮罩是 fixed inset:0，坐标直接用视口像素。
      el.style.setProperty("--hx-ox", `${lastX}px`);
      el.style.setProperty("--hx-oy", `${lastY}px`);
      continue;
    }
    // 面板：原点跟着触发点走，但夹在 20%~80%，避免从边角「歪着长」。
    const ox = clamp(lastX - rect.left, rect.width * 0.2, rect.width * 0.8);
    const oy = clamp(lastY - rect.top, rect.height * 0.2, rect.height * 0.8);
    el.style.setProperty("--hx-origin-x", `${ox}px`);
    el.style.setProperty("--hx-origin-y", `${oy}px`);
  }
}