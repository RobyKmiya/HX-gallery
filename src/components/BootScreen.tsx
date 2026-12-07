import { useEffect, useRef, useState } from "react";
import type { WallpaperSource } from "../types";
import { wallpaperDisplayUrls } from "../wallpapers";

const STAGES = [
  "正在打开画匣…",
  "正在连接画廊库（外接硬盘若在休眠会多等几秒）…",
  "正在读取画集索引…",
  "马上就好…",
];

/**
 * 启动加载屏（管理员 2026-11-27：桌面快捷方式进来要做厚实一点、
 * 富有动效的高质量加载条；壁纸锁的壁纸也塞进来，做好加载过渡）。
 *
 * - 背景：复用壁纸锁的壁纸（没配壁纸就用纯色渐变），慢速 Ken Burns + 多张
 *   交叉淡化，和锁屏无缝衔接——解锁后看到的还是同一张壁纸，只是压上了加载条；
 * - 加载条：粗体三段式（底轨 / 呼吸段 / 扫光），外接硬盘慢加载时有持续反馈；
 * - 文案：分阶段提示，特别说明「外接硬盘休眠中」的等待是正常的。
 */
/**
 * M1.2：进度条从「按真实进度跳变」改成临界阻尼跟随。
 * - 传了 progress（0..1，真实进度）就追真实进度；没传就按已等待时间走一条渐近线，
 *   永远追不上但越来越近（外接硬盘唤醒慢时不会像卡死）。
 * - 真实进度到 100% 时允许 220ms 内冲到位，不会「卡在 99%」。
 * - 用 rAF 直接写 transform: scaleX，**不**用 CSS transition 跟 JS 数值（会双重缓动、抖）。
 */
export default function BootScreen({
  walls,
  progress,
}: {
  walls: WallpaperSource[];
  progress?: number;
}) {
  const fillRef = useRef<HTMLSpanElement | null>(null);
  const targetRef = useRef(0);
  const currentRef = useRef(0);
  const startRef2 = useRef(performance.now());

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dt = Math.min(64, now - last);
      last = now;
      const elapsedSec = (now - startRef2.current) / 1000;
      const real = typeof progress === "number" ? Math.min(1, Math.max(0, progress)) : null;
      // 没真实进度时：渐近线，最多到 0.92，等真实进度来接管。
      const fallback = Math.min(0.92, 1 - Math.exp(-elapsedSec / 6));
      const target = real ?? fallback;
      targetRef.current = target;
      // 临界阻尼：越接近目标越慢；快到 100% 时提高增益，220ms 内冲到位。
      const gain = target >= 0.999 ? 0.35 : 0.12;
      const k = 1 - Math.pow(1 - gain, dt / 16.6);
      currentRef.current += (target - currentRef.current) * k;
      const v = Math.min(1, Math.max(0, currentRef.current));
      if (fillRef.current) {
        fillRef.current.style.transform = `scaleX(${v.toFixed(4)})`;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [progress]);
  const [urls, setUrls] = useState<string[]>([]);
  useEffect(() => {
    let alive = true;
    const load = () =>
      wallpaperDisplayUrls(walls).then((list) => {
        if (!alive) return;
        setUrls(list.filter((url): url is string => Boolean(url)));
      });
    void load();
    // 首次启动时本地缓存是后端在后台复制的（外接硬盘上的原图动不动十几兆），
    // 一次没取到会退回原地址——硬盘睡着时就是一屏纯色。1.6 秒后再要一次，
    // 缓存刚生成好就能在同一屏里贴上来（管理员 2026-11-27 反馈）。
    const retry = window.setTimeout(() => void load(), 1600);
    return () => {
      alive = false;
      window.clearTimeout(retry);
    };
  }, [walls]);
  const [index, setIndex] = useState(0);
  const [stage, setStage] = useState(0);
  const startRef = useRef(Date.now());
  const [, forceTick] = useState(0);

  // 多张壁纸轮换（8 秒一张），交叉淡化交给 CSS。
  useEffect(() => {
    if (urls.length <= 1) return;
    const timer = window.setInterval(
      () => setIndex((current) => (current + 1) % urls.length),
      8000,
    );
    return () => window.clearInterval(timer);
  }, [urls.length]);

  // 阶段文案 + 秒表：每秒推进一次。
  useEffect(() => {
    const timer = window.setInterval(() => {
      const elapsed = (Date.now() - startRef.current) / 1000;
      setStage(elapsed < 2.5 ? 0 : elapsed < 6 ? 1 : elapsed < 12 ? 2 : 3);
      forceTick((n) => n + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, []);

  const elapsed = Math.floor((Date.now() - startRef.current) / 1000);
  const current = urls.length > 0 ? urls[index % urls.length] : null;
  const under = urls.length > 1 ? urls[(index - 1 + urls.length) % urls.length] : null;

  return (
    <div className="boot-screen boot-screen-rich">
      {under && under !== current && (
        <div className="boot-wall is-under" key={`under-${under}`}>
          <img src={under} alt="" draggable={false} aria-hidden="true" />
        </div>
      )}
      {current && (
        <div className="boot-wall" key={current}>
          <img src={current} alt="" draggable={false} aria-hidden="true" />
        </div>
      )}
      <div className="boot-shade" aria-hidden="true" />
      <div className="boot-core">
        <span className="boot-mark" aria-hidden="true" />
        <p className="boot-brand">影画匣</p>
        <div className="boot-bar" role="progressbar" aria-label="启动进度">
          <span className="boot-bar-fill" ref={fillRef} aria-hidden="true" />
          <span className="boot-bar-breath" />
          <span className="boot-bar-sweep" />
          <span className="boot-bar-gloss" />
        </div>
        <p className="boot-stage">{STAGES[stage]}</p>
        {stage >= 1 && (
          <p className="boot-elapsed">已等待 {elapsed} 秒 · 硬盘唤醒中不影响使用</p>
        )}
      </div>
    </div>
  );
}
