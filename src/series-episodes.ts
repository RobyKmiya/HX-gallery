// 1.5.31（主人：合集详情改不了集数设定，无法自定义）：合集默认用「成员数」当集数，
// 现在允许手动设一个值覆盖它。值存在本机设置里，跟其它界面设置同一个家；
// 留空/删除就回到自动（成员数）。
const KEY = (id: number) => `huaxia.series.episodes.${id}`;
export const EPISODES_EVENT = "hx:series-episodes";

export function readEpisodes(id: number): number | null {
  try {
    const raw = window.localStorage.getItem(KEY(id));
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? Math.round(value) : null;
  } catch {
    return null;
  }
}

export function writeEpisodes(id: number, count: number | null): void {
  try {
    if (count && Number.isFinite(count) && count > 0) {
      window.localStorage.setItem(KEY(id), String(Math.round(count)));
    } else {
      window.localStorage.removeItem(KEY(id));
    }
    window.dispatchEvent(new CustomEvent(EPISODES_EVENT, { detail: { id } }));
  } catch {
    /* 存不进去就算了，不要因为一个设置把界面搞崩 */
  }
}
