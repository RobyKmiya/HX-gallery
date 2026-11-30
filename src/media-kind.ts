/**
 * 影匣融合 M7-C1：按文件名 / 页数 / 标签推断「这是什么」。
 *
 * 只做提示，不改任何库字段——识别错了最多少一行字，不会污染数据。
 * 规则按「越具体越优先」排：
 *   视频扩展名 > 动图标签 > 单页图 > 摄影类关键词 > 页数分档
 */
import type { ArchiveCardData, Tag } from "./types";

export type MediaKind = "manga" | "photo" | "animated" | "image" | "video";

export interface MediaKindGuess {
  kind: MediaKind;
  label: string;
  /** 命中依据，一句话，展示在详情里让用户知道为什么这么判。 */
  reason: string;
}

const VIDEO_EXT = new Set([
  "mp4",
  "mkv",
  "avi",
  "mov",
  "wmv",
  "flv",
  "webm",
  "m4v",
  "ts",
  "rmvb",
]);

const ANIMATED_WORDS = ["animated", "动图", "gif", "webp 动画", "anime gif"];
const PHOTO_WORDS = [
  "摄影",
  "写真",
  "cosplay",
  "photo",
  "photograph",
  "graphis",
  "idol",
  "model",
];

export function inferMediaKind(
  card: Pick<ArchiveCardData, "fileName" | "ext" | "pageCount" | "title"> & {
    tags?: Pick<Tag, "name" | "translatedName">[];
  },
): MediaKindGuess {
  const name = `${card.title} ${card.fileName}`.toLowerCase();
  const ext = (card.ext ?? "").toLowerCase() || card.fileName.split(".").pop()?.toLowerCase() || "";
  const tagText = (card.tags ?? [])
    .map((tag) => `${tag.name} ${tag.translatedName ?? ""}`)
    .join(" ")
    .toLowerCase();

  if (VIDEO_EXT.has(ext)) {
    return {
      kind: "video",
      label: "视频",
      reason: `扩展名 .${ext} 属于视频容器`,
    };
  }

  const animatedHit = ANIMATED_WORDS.find(
    (word) => name.includes(word) || tagText.includes(word),
  );
  if (animatedHit) {
    return {
      kind: "animated",
      label: "动图集",
      reason: `命中动图标记「${animatedHit}」`,
    };
  }

  if (card.pageCount === 1) {
    return { kind: "image", label: "单图", reason: "包内只有 1 页" };
  }

  const photoHit = PHOTO_WORDS.find(
    (word) => name.includes(word) || tagText.includes(word),
  );
  if (photoHit) {
    return {
      kind: "photo",
      label: "摄影 / 写真",
      reason: `命中写真类关键词「${photoHit}」`,
    };
  }

  if (card.pageCount >= 20) {
    return {
      kind: "manga",
      label: "漫画 / 画集",
      reason: `${card.pageCount} 页，按画集处理`,
    };
  }

  return {
    kind: "manga",
    label: "短篇 / 散页",
    reason: `${card.pageCount} 页，页数偏少`,
  };
}
