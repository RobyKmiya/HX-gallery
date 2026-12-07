/**
 * M8.1：视频卡 hover 600ms 后开始静音预览（1–2 秒循环），移开即停并回到封面帧。
 * 同时最多 1 个在播 —— 新 hover 时先停上一个。
 */
let activeVideo: HTMLVideoElement | null = null;
let activeTimer = 0;

export function stopHoverPreview(): void {
  window.clearTimeout(activeTimer);
  const video = activeVideo;
  activeVideo = null;
  if (!video) return;
  try {
    video.pause();
    video.removeAttribute("src");
    video.load();
  } catch {
    /* 预览失败不影响封面 */
  }
  video.remove();
}

export function startHoverPreview(thumb: HTMLElement, src: string): void {
  window.clearTimeout(activeTimer);
  activeTimer = window.setTimeout(() => {
    stopHoverPreview();
    const video = document.createElement("video");
    video.muted = true;
    video.loop = true;
    video.playsInline = true;
    video.preload = "metadata";
    video.className = "vl-hover-preview";
    video.addEventListener("error", () => stopHoverPreview(), { once: true });
    video.src = src;
    thumb.appendChild(video);
    activeVideo = video;
    void video.play().catch(() => stopHoverPreview());
  }, 600);
}