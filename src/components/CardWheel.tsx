import { useState, type PointerEvent as ReactPointer } from "react";
import { createRoot } from "react-dom/client";
import { BookIcon, FolderIcon, HeartIcon, PlusIcon, TrashIcon, GridIcon } from "./Icons";
import { api } from "../api";
import "../design/card-wheel.css";

const choices = {
  heart: ["心仪", HeartIcon], collect: ["收藏到…", FolderIcon], open: ["打开", BookIcon],
  extra: ["待看 / 评分 / 详情", PlusIcon], trash: ["回收站", TrashIcon], cover: ["合集封面", GridIcon],
} as const;
type Action = keyof typeof choices;
type Actions = Partial<Record<Action, () => unknown>>;
type Notice = (message: string, kind?: "success" | "info" | "error") => void;
const all = Object.keys(choices) as Action[];
const key = "huaxia.cardWheel.v1";
function readPrefs() {
  try {
    const raw = JSON.parse(localStorage.getItem(key) || "null");
    if (Array.isArray(raw?.order)) return { enabled: raw.enabled !== false, order: [...new Set<Action>(raw.order.filter((a: Action) => all.includes(a)))] };
  } catch { /* 使用默认轮盘 */ }
  return { enabled: true, order: all };
}
export function WheelSettings() {
  const [prefs, set] = useState(readPrefs);
  function save(order: Action[], enabled = prefs.enabled) {
    localStorage.setItem(key, JSON.stringify({ enabled, order }));
    set({ enabled, order });
  }
  return <section className="hx-wheel-settings">
    <label><input type="checkbox" checked={prefs.enabled} onChange={e => save(prefs.order, e.target.checked)} /> 右键轮盘</label>
    <p className="settings-hint">长按右键 350 毫秒，拖向功能后松开。回到圆心或按 Esc 取消。按选择顺序从上方顺时针排列，自动隐藏不适用的操作。</p>
    <div>{all.map(a => {
      const i = prefs.order.indexOf(a);
      return <button key={a} aria-pressed={i >= 0} onClick={() => save(i < 0 ? [...prefs.order, a] : prefs.order.filter(x => x !== a))}>
        {i >= 0 ? `${i + 1} · ` : "+ "}{choices[a][0]}</button>;
    })}<button onClick={() => save(all, true)}>恢复默认</button></div>
  </section>;
}

export function chooseFolder(folders: {id: number; name: string}[], add: (id: number) => unknown, notify?: Notice) {
  if (!folders.length) return notify?.("没有可用的目标，请先新建收藏夹", "info");
  const dialog = document.createElement("dialog");
  dialog.className = "hx-folder-picker";
  document.body.append(dialog);
  const root = createRoot(dialog);
  dialog.onclose = () => { root.unmount(); dialog.remove(); };
  dialog.onclick = e => { if (e.target === dialog) dialog.close(); };
  root.render(<div><strong>收藏到…</strong>{folders.map(f => <button key={f.id} onClick={() => {
    dialog.close();
    void Promise.resolve().then(() => add(f.id)).catch(e => notify?.(String(e), "error"));
  }}><FolderIcon />{f.name}</button>)}<button onClick={() => dialog.close()}>取消</button></div>);
  dialog.showModal();
}

let stop: (() => void) | undefined;
export function cardWheel(e: ReactPointer, actions: Actions, labels: Partial<Record<Action, string>>, notify?: Notice) {
  if (e.button !== 2 || e.pointerType === "touch") return;
  stop?.();
  const prefs = readPrefs();
  const slots = prefs.order.filter(a => actions[a]);
  if (!prefs.enabled || !slots.length) return;
  const { currentTarget: host, pointerId, clientX, clientY } = e;
  const x = Math.max(131, Math.min(innerWidth - 131, clientX));
  const y = Math.max(131, Math.min(innerHeight - 131, clientY));
  const controller = new AbortController();
  const opts = { capture: true, signal: controller.signal };
  let panel: HTMLDivElement | undefined;
  let root: ReturnType<typeof createRoot> | undefined;
  let active = -1;
  let moved = false;
  let deferredMenu = false;
  function draw() {
    root?.render(<><strong>{active < 0 ? "松开取消" : "松开确认"}</strong>{slots.map((a, i) => {
      const angle = 2 * Math.PI * i / slots.length;
      const Icon = choices[a][1];
      return <span key={a} data-action={a} className={i === active ? "chosen" : ""}
        style={{ left: 126 + 86 * Math.sin(angle), top: 126 - 86 * Math.cos(angle) }}>
        <Icon />{labels[a] ?? choices[a][0]}</span>;
    })}</>);
  }
  const timer = window.setTimeout(() => {
    if (!host.isConnected) return cancel();
    panel = document.createElement("div");
    panel.className = "hx-wheel";
    panel.style.left = `${x}px`;
    panel.style.top = `${y}px`;
    document.body.append(panel);
    root = createRoot(panel);
    draw();
  }, 350);
  function cancel() {
    clearTimeout(timer);
    controller.abort();
    root?.unmount();
    panel?.remove();
    stop = undefined;
    if (panel) {
      // Windows 在释放后才发 contextmenu，下一次真正按下时立刻恢复短按菜单。
      const guard = new AbortController();
      const options = { capture: true, signal: guard.signal };
      window.addEventListener("contextmenu", ev => { ev.preventDefault(); ev.stopImmediatePropagation(); guard.abort(); }, options);
      window.addEventListener("pointerdown", () => guard.abort(), options);
      window.setTimeout(() => guard.abort(), 600);
    }
  }
  stop = cancel;
  function hit(ev: PointerEvent) {
    const dx = ev.clientX - x, dy = ev.clientY - y;
    const r = Math.hypot(dx, dy);
    if (!moved || r < 38 || r > 128) return -1;
    return (Math.round(Math.atan2(dx, -dy) * slots.length / (2 * Math.PI)) + slots.length) % slots.length;
  }
  window.addEventListener("pointermove", ev => {
    if (!panel || ev.pointerId !== pointerId) return;
    moved ||= Math.hypot(ev.clientX - clientX, ev.clientY - clientY) > 8;
    const next = hit(ev);
    if (next !== active) { active = next; draw(); }
  }, opts);
  window.addEventListener("contextmenu", ev => {
    ev.preventDefault();
    ev.stopImmediatePropagation();
    deferredMenu = true;
  }, opts);
  window.addEventListener("pointerup", ev => {
    if (ev.pointerId !== pointerId || ev.button !== 2) return;
    const action = panel && host.isConnected && hit(ev) === active ? slots[active] : undefined;
    cancel();
    if (!panel && deferredMenu && host.isConnected) {
      host.dispatchEvent(new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true, clientX, clientY }));
    }
    if (action) void Promise.resolve().then(actions[action]).catch(err => notify?.(String(err), "error"));
  }, opts);
  window.addEventListener("keydown", ev => {
    if (ev.key === "Escape") { ev.preventDefault(); ev.stopImmediatePropagation(); cancel(); }
  }, opts);
  window.addEventListener("pointercancel", cancel, opts);
  window.addEventListener("blur", cancel, { signal: controller.signal });
}

export function seriesWheel(e: ReactPointer, id: number, open: () => void, cover: () => unknown, notify: Notice, refresh: () => void) {
  cardWheel(e, {
    open, cover,
    heart: async () => { await api.setFavorite(id, true); refresh(); notify("已设为心仪", "success"); },
    collect: async () => chooseFolder(await api.listCollections(), async folder => {
      await api.addArchivesToCollection(folder, [id]); refresh(); notify("已加入收藏夹", "success");
    }, notify),
    trash: async () => { await api.deleteArchive(id); refresh(); notify("已移入回收站", "success"); },
  }, { open: "阅读", cover: "设封面" }, notify);
}
