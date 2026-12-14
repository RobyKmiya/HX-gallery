import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { api } from "../api";
import type { LooseImage } from "../types";
import { ChevronLeftIcon, ChevronRightIcon, CloseIcon, HeartIcon, PauseIcon, PlayIcon, StarIcon } from "./Icons";
import ContextMenu, { SEP } from "./ContextMenu";

export function imageName(image: LooseImage) {
  return image.kind === "archive_page"
    ? `${image.archiveTitle || "画集"} · P${(image.pageIndex ?? 0) + 1}`
    : image.path?.split(/[\\/]/).pop() || `散图 ${image.id}`;
}

interface Props {
  images: LooseImage[];
  index: number;
  onGo: (id: number) => void;
  onClose: () => void;
  onFavorite: (image: LooseImage) => void;
  onRating: (image: LooseImage, rating: number) => void;
}

export default function LooseViewer({ images, index, onGo, onClose, onFavorite, onRating }: Props) {
  const current = images[index];
  const root = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);
  const [chrome, setChrome] = useState(true);
  const [playing, setPlaying] = useState(false);
  const [delay, setDelay] = useState(4);
  const [zoom, setZoom] = useState(1);
  const [actual, setActual] = useState(false);
  const [rotation, setRotation] = useState(0);
  const [loaded, setLoaded] = useState<number | null>(null);
  const [failed, setFailed] = useState<number | null>(null);
  const [retry, setRetry] = useState(0);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [notice, setNotice] = useState("");
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const pan = useRef<{ x: number; y: number; id: number } | null>(null);
  const hideTimer = useRef(0);
  const nativeOwned = useRef(false);
  const desired = useRef(false);
  const serial = useRef(Promise.resolve());
  // 全屏请求按顺序完成，关闭时只还原本查看器主动切换过的窗口。
  const changeFull = useCallback((next: boolean) => {
    desired.current = next;
    setFull(next);
    setChrome(true);
    setNotice("");
    serial.current = serial.current.then(async () => {
      const win = getCurrentWindow();
      if (next) {
        if (desired.current && !(await win.isFullscreen())) {
          await win.setFullscreen(true);
          nativeOwned.current = true;
        }
      } else if (nativeOwned.current) {
        await win.setFullscreen(false);
        nativeOwned.current = false;
      }
    }).catch(() => setNotice(next ? "系统全屏不可用，已铺满窗口" : "窗口未能退出全屏，请重试"));
  }, []);
  useEffect(() => {
    const closeOnSwitch = () => { if (document.querySelector(".loose-page")?.checkVisibility({ visibilityProperty: true }) === false) onClose(); };
    window.addEventListener("huaxia:active-tab-change", closeOnSwitch);
    const previous = document.activeElement as HTMLElement | null;
    root.current?.focus({ preventScroll: true });
    document.body.classList.add("hx-loose-open");
    return () => {
      window.removeEventListener("huaxia:active-tab-change", closeOnSwitch);
      document.body.classList.remove("hx-loose-open");
      window.clearTimeout(hideTimer.current);
      changeFull(false);
      previous?.focus({ preventScroll: true });
    };
  }, [changeFull]);
  const wake = useCallback(() => {
    setChrome(true);
    window.clearTimeout(hideTimer.current);
    if (full && !menu) hideTimer.current = window.setTimeout(() => setChrome(false), 2100);
  }, [full, menu]);
  useEffect(() => { wake(); return () => window.clearTimeout(hideTimer.current); }, [wake]);
  const reset = useCallback(() => {
    setZoom(1); setRotation(0); setActual(false); setOffset({ x: 0, y: 0 }); pan.current = null;
  }, []);
  useEffect(() => { reset(); setMenu(null); setFailed(null); }, [current.id, reset]);
  const zoomBy = (amount: number) => setZoom(z => Math.min(8, Math.max(.1, Math.round((z + amount) * 100) / 100)));
  const go = useCallback((position: number) => {
    if (images[position]) onGo(images[position].id);
  }, [images, onGo]);
  useEffect(() => {
    const step = (e: Event) => go(index + (e as CustomEvent<number>).detail);
    window.addEventListener("huaxia:loose-step", step);
    return () => window.removeEventListener("huaxia:loose-step", step);
  }, [go, index]);
  useEffect(() => {
    if (!playing || menu || (loaded !== current.id && failed !== current.id && !current.missing)) return;
    const timer = window.setTimeout(() => {
      if (index + 1 < images.length) go(index + 1);
      else setPlaying(false);
    }, delay * 1000);
    return () => window.clearTimeout(timer);
  }, [playing, menu, loaded, failed, current.id, current.missing, index, images.length, delay, go]);
  useEffect(() => {
    const stop = () => { if (document.hidden) setPlaying(false); };
    document.addEventListener("visibilitychange", stop);
    return () => document.removeEventListener("visibilitychange", stop);
  }, []);
  const togglePlay = () => {
    if (!playing && index === images.length - 1) go(0);
    setPlaying(v => !v);
  };
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (menu || event.isComposing || event.altKey || event.ctrlKey || event.metaKey) return;
      const target = event.target as HTMLElement;
      if (target.closest("select,input") && event.key !== "Escape") return;
      if (event.key === " " && target.closest("button")) return;
      switch (event.key.toLowerCase()) {
        case "escape": if (full) changeFull(false); else onClose(); break;
        case "f": case "f11": if (!event.repeat) changeFull(!full); break;
        case "arrowleft": go(index - 1); break;
        case "arrowright": go(index + 1); break;
        case "home": go(0); break;
        case "end": go(images.length - 1); break;
        case "+": case "=": zoomBy(.25); break;
        case "-": zoomBy(-.25); break;
        case "0": reset(); break;
        case "r": setRotation(v => (v + 90) % 360); break;
        case "b": if (!event.repeat) onFavorite(current); break;
        case " ": if (!event.repeat) togglePlay(); break;
        case "tab": {
          const focusable = Array.from(root.current!.querySelectorAll<HTMLElement>("button:enabled,select:enabled"));
          const at = focusable.indexOf(target);
          focusable[(at + (event.shiftKey ? -1 : 1) + focusable.length) % focusable.length]?.focus();
          break;
        }
        default: return;
      }
      event.preventDefault(); event.stopImmediatePropagation(); wake();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  });
  const name = imageName(current);
  return createPortal(
    <div ref={root} tabIndex={-1} role="dialog" aria-modal="true" aria-label={`散图查看器 ${name}`}
      className={`loose-viewer hx-view${full ? " is-full" : ""}${full && !chrome ? " is-quiet" : ""}`}
      onPointerMove={wake} onClick={e => e.stopPropagation()} onContextMenu={e => {
        e.preventDefault(); e.stopPropagation(); setMenu({ x: e.clientX, y: e.clientY });
      }}>
      <div className="hx-canvas" onDoubleClick={() => changeFull(!full)}
        onWheel={e => { if (e.deltaY) zoomBy(e.deltaY > 0 ? -.15 : .15); }}
        onPointerDown={e => {
          if (e.button !== 0 || (e.target as Element).closest("button")) return;
          root.current?.focus({ preventScroll: true });
          e.currentTarget.setPointerCapture(e.pointerId);
          pan.current = { id: e.pointerId, x: e.clientX - offset.x, y: e.clientY - offset.y };
        }}
        onPointerMove={e => {
          const start = pan.current;
          if (start?.id === e.pointerId) setOffset({ x: e.clientX - start.x, y: e.clientY - start.y });
        }} onLostPointerCapture={() => { pan.current = null; }}>
        {failed === current.id || current.missing ? <div className="hx-image-error">{current.missing ? "文件缺失，请重新扫描" : "图片暂时无法加载"}
          {!current.missing && <button onClick={() => { setFailed(null); setRetry(v => v + 1); }}>重试</button>}</div> :
          <img key={`${current.id}-${retry}`} alt={name} draggable={false} decoding="async"
            className={actual ? "is-actual" : ""} src={api.looseImageUrl("img", current.id)}
            style={{ transform: `translate3d(${offset.x}px,${offset.y}px,0) rotate(${rotation}deg) scale(${zoom})`,
              ...(!actual && rotation % 180 ? { width: "100dvh", height: "100vw" } : {}) }}
            onLoad={() => setLoaded(current.id)} onError={() => setFailed(current.id)} />}
      </div>
      <header className="hx-view-top"><strong title={name}>{name}</strong><span>{index + 1} / {images.length}</span>
        {notice && <span role="status">{notice}</span>}
        <button className={current.favorite ? "chosen" : ""} aria-pressed={current.favorite} title="切换收藏 (B)" onClick={() => onFavorite(current)}><HeartIcon />{current.favorite ? "已收藏" : "收藏"}</button>
        <button aria-label={full ? "退出全屏" : "全屏"} title="全屏 (F)" onClick={() => changeFull(!full)}>{full ? "退出全屏" : "全屏"}</button>
        <button aria-label="关闭看图器" onClick={onClose}><CloseIcon /></button>
      </header>
      <button className="hx-edge prev" aria-label="上一张" disabled={index === 0} onClick={() => go(index - 1)}><ChevronLeftIcon /></button>
      <button className="hx-edge next" aria-label="下一张" disabled={index === images.length - 1} onClick={() => go(index + 1)}><ChevronRightIcon /></button>
      <div className="hx-view-bar">
        <button title="幻灯播放 (空格)" disabled={images.length < 2} onClick={togglePlay}>{playing ? <PauseIcon /> : <PlayIcon />}{playing ? "暂停" : "幻灯"}</button>
        <select aria-label="幻灯间隔" value={delay} onChange={e => setDelay(+e.target.value)}>{[2,4,6,10].map(t => <option key={t} value={t}>{t} 秒</option>)}</select>
        <i/><button title="缩小 (-)" onClick={() => zoomBy(-.25)}>−</button>
        <button title="适应窗口 (0)" onClick={reset}>{Math.round(zoom * 100)}%</button>
        <button title="放大 (+)" onClick={() => zoomBy(.25)}>＋</button>
        <button onClick={() => { reset(); setActual(!actual); }}>{actual ? "适应" : "原图"}</button>
        <button title="旋转 (R)" onClick={() => setRotation(r => (r + 90) % 360)}>↻</button><i/>
        <button title="评分 −10" onClick={() => onRating(current, current.rating - 10)}>−</button><span><StarIcon width={14} />{current.rating}</span>
        <button title="评分 +10" onClick={() => onRating(current, current.rating + 10)}>＋</button>
      </div>
      {menu && <ContextMenu {...menu} zIndex={22010} onClose={() => setMenu(null)} entries={[
        { label: full ? "退出全屏" : "全屏看图", hint: "F", onClick: () => changeFull(!full) },
        { label: current.favorite ? "取消收藏" : "收藏这张", hint: "B", onClick: () => onFavorite(current) },
        { label: playing ? "暂停幻灯" : "播放幻灯", disabled: images.length < 2, onClick: togglePlay }, SEP,
        { label: "适应窗口", hint: "0", onClick: reset }, { label: "向右旋转", hint: "R", onClick: () => setRotation(r => (r + 90) % 360) },
        { label: "关闭看图器", hint: "Esc", onClick: onClose },
      ]}/>}
    </div>, document.body);
}
