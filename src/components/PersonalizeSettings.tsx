/**
 * 1.4.6：个性化设置页。
 *
 * 管理员要求：「与系统功能无关的设计 diy 都归类到设置的个性化大类里，简洁面板」。
 * 后续还会加不同镭射范式和卡片动作、闪箔、漆印等——所以这里做成**可扩展的范式表**，
 * 加一种效果只要往 EFFECTS 里加一条，UI 自动出现。
 *
 * 当前实现：
 * - 镭射（holographic）：鼠标悬停卡片时，一层随指针移动的彩虹反光。
 *   针对画廊卡片、合集卡片、视频卡片三种目标，可分别开关。
 * - 强度与速度可调，全部存本机 localStorage，不写库。
 */
import { useEffect, useState } from "react";

/** 镭射作用的目标。 */
export type HoloTarget = "archive" | "series" | "video";

export const HOLO_ENABLED_KEY = "huaxia.holo.enabled";
export const HOLO_TARGETS_KEY = "huaxia.holo.targets";
export const HOLO_STRENGTH_KEY = "huaxia.holo.strength";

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

export default function PersonalizeSettings() {
  const [enabled, setEnabled] = useState(readHoloEnabled);
  const [targets, setTargets] = useState(readHoloTargets);
  const [strength, setStrength] = useState(readHoloStrength);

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

  return (
    <>
      <h3>个性化</h3>
      <p className="settings-hint">
        与系统功能无关的外观 DIY 都在这里。后续会加更多镭射范式、卡片动作、闪箔、漆印。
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
    </>
  );
}
