import { WheelSettings } from "./CardWheel";
/**
 * 1.4.6：个性化设置页。
 *
 * 管理员要求：「与系统功能无关的设计 diy 都归类到设置的个性化大类里，简洁面板」。
 * 加一种效果只要往这边加一条，UI 自动出现。
 *
 * 1.6.0 新增「凝视」：心仪专属的 3D 卡面。
 *
 * 以前设计过「法向量跟随鼠标旋转卡面」，但一直没落地——因为当时没有
 * 「哪些卡该有特效」这个条件，全开会让整页卡片一起晃。现在心仪（favorite）
 * 就是那个条件：只有被设为心仪的卡面才吃这套倾斜，普通卡面保持静止。
 *
 * 全部存本机 localStorage，不写库。
 */
import { useEffect, useState } from "react";

/** 镭射作用的目标。 */
export type HoloTarget = "archive" | "series" | "video";

export const HOLO_ENABLED_KEY = "huaxia.holo.enabled";
export const HOLO_TARGETS_KEY = "huaxia.holo.targets";
export const HOLO_STRENGTH_KEY = "huaxia.holo.strength";

/** 凝视（心仪专属 3D 卡面）设置项。 */
export const GAZE_ENABLED_KEY = "huaxia.gaze.enabled";
export const GAZE_STRENGTH_KEY = "huaxia.gaze.strength";

/** 默认三种目标全开。 */
const DEFAULT_TARGETS: Record<HoloTarget, boolean> = {
  archive: true,
  series: true,
  video: true,
};

export function readHoloEnabled(): boolean {
  try {
    return window.localStorage.getItem(HOLO_ENABLED_KEY) === "1";
  } catch {
    return false;
  }
}

export function readHoloTargets(): Record<HoloTarget, boolean> {
  try {
    const raw = window.localStorage.getItem(HOLO_TARGETS_KEY);
    if (!raw) return { ...DEFAULT_TARGETS };
    const parsed = JSON.parse(raw) as Partial<Record<HoloTarget, boolean>>;
    return {
      archive: parsed.archive ?? DEFAULT_TARGETS.archive,
      series: parsed.series ?? DEFAULT_TARGETS.series,
      video: parsed.video ?? DEFAULT_TARGETS.video,
    };
  } catch {
    return { ...DEFAULT_TARGETS };
  }
}

/** 强度 0~100，默认 55。 */
export function readHoloStrength(): number {
  try {
    const raw = window.localStorage.getItem(HOLO_STRENGTH_KEY);
    if (raw === null) return 55;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 55;
    return Math.min(100, Math.max(0, Math.round(parsed)));
  } catch {
    return 55;
  }
}

/** 某个目标是否该显示镭射（总开关 + 该目标开关都开）。 */
export function holoActiveFor(target: HoloTarget): boolean {
  if (!readHoloEnabled()) return false;
  return readHoloTargets()[target];
}

/**
 * 凝视是否启用。默认开——「设为心仪」之后应该马上能看到效果，
 * 而不是还要再去设置页点一次开。
 */
export function readGazeEnabled(): boolean {
  try {
    return window.localStorage.getItem(GAZE_ENABLED_KEY) !== "0";
  } catch {
    return false;
  }
}

/** 最大倾斜角度（度），默认 10；范围 2~20。 */
export function readGazeStrength(): number {
  try {
    const raw = window.localStorage.getItem(GAZE_STRENGTH_KEY);
    if (raw === null) return 10;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return 10;
    return Math.min(20, Math.max(2, Math.round(parsed)));
  } catch {
    return 10;
  }
}

/** 系统是否要求减少动效（用户级无障碍设置）。 */
export function prefersReducedMotion(): boolean {
  try {
    return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  } catch {
    return false;
  }
}

/**
 * 卡面是否该吃凝视特效：总开关开 + 系统没有要求减少动效。
 * 卡本身的「心仪」条件由调用方叠加（card.favorite）。
 */
export function gazeActive(): boolean {
  return readGazeEnabled() && !prefersReducedMotion();
}

export default function PersonalizeSettings() {
  const [enabled, setEnabled] = useState(readHoloEnabled);
  const [targets, setTargets] = useState(readHoloTargets);
  const [strength, setStrength] = useState(readHoloStrength);
  const [gazeEnabled, setGazeEnabled] = useState(readGazeEnabled);
  const [gazeStrength, setGazeStrength] = useState(readGazeStrength);

  useEffect(() => {
    try {
      window.localStorage.setItem(HOLO_ENABLED_KEY, enabled ? "1" : "0");
    } catch {
      // 存不了就只在本次生效
    }
  }, [enabled]);

  useEffect(() => {
    try {
      window.localStorage.setItem(HOLO_TARGETS_KEY, JSON.stringify(targets));
    } catch {
      // 同上
    }
  }, [targets]);

  useEffect(() => {
    try {
      window.localStorage.setItem(HOLO_STRENGTH_KEY, String(strength));
    } catch {
      // 同上
    }
  }, [strength]);

  useEffect(() => {
    try {
      window.localStorage.setItem(GAZE_ENABLED_KEY, gazeEnabled ? "1" : "0");
    } catch {
      // 同上
    }
  }, [gazeEnabled]);

  useEffect(() => {
    try {
      window.localStorage.setItem(GAZE_STRENGTH_KEY, String(gazeStrength));
    } catch {
      // 同上
    }
  }, [gazeStrength]);

  return (
    <>
      <h3>个性化</h3>
      <WheelSettings />
      <p className="settings-hint">
        与系统功能无关的外观 DIY 都在这里。卡面特效只作用于被设为「心仪」的卡。
      </p>

      <div className="wheel-slider-row">
        <div className="wheel-slider-head">
          <span>镭射反光</span>
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
          />
          <span>鼠标悬停卡片时显示随指针移动的彩虹反光</span>
        </label>

        <div className="holo-targets">
          {(
            [
              ["archive", "画廊卡片"],
              ["series", "合集卡片"],
              ["video", "视频卡片"],
            ] as [HoloTarget, string][]
          ).map(([key, label]) => (
            <label key={key} className="holo-target-item">
              <input
                type="checkbox"
                checked={targets[key]}
                disabled={!enabled}
                onChange={(event) =>
                  setTargets((prev) => ({ ...prev, [key]: event.target.checked }))
                }
              />
              <span>{label}</span>
            </label>
          ))}
        </div>

        <div className="wheel-slider-head" style={{ marginTop: 8 }}>
          <span>反光强度</span>
          <strong>{strength}%</strong>
        </div>
        <input
          type="range"
          min={0}
          max={100}
          step={5}
          value={strength}
          disabled={!enabled}
          onChange={(event) => setStrength(Number(event.target.value))}
        />
        <p className="settings-hint">
          强度越高反光越明显；0% 等于关掉但保留开关状态。
        </p>
      </div>

      <div className="wheel-slider-row">
        <div className="wheel-slider-head">
          <span>凝视 · 心仪卡面 3D</span>
        </div>
        <label style={{ display: "flex", alignItems: "center", gap: 10, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={gazeEnabled}
            onChange={(event) => setGazeEnabled(event.target.checked)}
          />
          <span>心仪卡面按法向量跟随鼠标做 3D 倾斜，移开平滑回位</span>
        </label>
        <div className="wheel-slider-head" style={{ marginTop: 8 }}>
          <span>倾斜幅度</span>
          <strong>{gazeStrength}°</strong>
        </div>
        <input
          type="range"
          min={2}
          max={20}
          step={1}
          value={gazeStrength}
          disabled={!gazeEnabled}
          onChange={(event) => setGazeStrength(Number(event.target.value))}
        />
        <p className="settings-hint">仅对心仪卡面生效；系统开启「减少动效」时停用。</p>
      </div>
    </>
  );
}
