#!/usr/bin/env node
/**
 * 动效实验台截帧器。
 *
 * 用无头 Edge + CDP 把 motion-lab.html 里每个样例按帧拍下来，拼成联系表，
 * 让动效验收从「人眼看」变成「看图」。零依赖：Node 22+ 自带 fetch / WebSocket。
 *
 * 用法：
 *   node scripts/motion-capture.mjs --url http://localhost:5199/motion-lab.html
 *   node scripts/motion-capture.mjs --modes full,reduced --frames 12 --interval 40
 *
 * 说明：这是实时采样（每帧一次 screenshot），不是虚拟时间逐帧，
 * 所以相邻帧间隔会有几毫秒抖动。做「有没有闪帧 / 位移对不对」够用，
 * 做「精确时长」不够——那种要人工在 DevTools 里量。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
};

const URL_ = opt("url", "http://localhost:5199/motion-lab.html");
const OUT = path.resolve(opt("out", "out/motion"));
const FRAMES = Number(opt("frames", "10"));
const INTERVAL = Number(opt("interval", "40"));
const PORT = Number(opt("port", "9333"));
const MODES = opt("modes", "full").split(",").filter(Boolean);
const EDGE =
  opt("edge", "") ||
  [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ].find((p) => fs.existsSync(p));

if (!EDGE) {
  console.error("找不到 Edge，用 --edge 指定 msedge.exe 路径");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    ws.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value;
  }
}

async function waitForTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === "page");
      if (page) return page.webSocketDebuggerUrl;
    } catch {
      /* 还没起来 */
    }
    await sleep(250);
  }
  throw new Error("Edge 调试端口没起来");
}

async function main() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "wac-motion-"));
  const edge = spawn(
    EDGE,
    [
      "--headless=new",
      `--remote-debugging-port=${PORT}`,
      `--user-data-dir=${profile}`,
      "--window-size=1280,900",
      "--hide-scrollbars",
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: "ignore" },
  );

  const manifest = [];
  try {
    const wsUrl = await waitForTarget();
    const ws = new WebSocket(wsUrl);
    await new Promise((res, rej) => {
      ws.addEventListener("open", res, { once: true });
      ws.addEventListener("error", rej, { once: true });
    });
    const cdp = new CDP(ws);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.send("Page.navigate", { url: URL_ });

    for (let i = 0; i < 80; i++) {
      const ready = await cdp.eval("!!(window.__lab && window.__lab.ready)").catch(() => false);
      if (ready) break;
      await sleep(250);
    }
    const ids = await cdp.eval("window.__lab ? window.__lab.ids : []");
    if (!ids.length) throw new Error("实验台没起来：window.__lab.ids 为空");
    await sleep(400);

    for (const mode of MODES) {
      await cdp.eval(`window.__lab.mode(${JSON.stringify(mode)})`);
      await sleep(200);
      for (const id of ids) {
        const dir = path.join(OUT, mode, id);
        fs.mkdirSync(dir, { recursive: true });

        // 共享元素转场会把快照画到 :root 上，只能整屏截；其余按样例框裁剪。
        // 两种情况都要先把样例滚进视口，否则整屏截会拍到页面下半截。
        const rect = await cdp.eval(`(() => {
          const el = document.querySelector('[data-lab-id="${id}"]');
          if (!el) return null;
          el.scrollIntoView({ block: 'center' });
          const r = el.getBoundingClientRect();
          return ${id === "shared" ? "null" : "{ x: r.left, y: r.top, width: r.width, height: r.height }"};
        })()`);
        await sleep(120);
        await cdp.eval(`window.__lab.play(${JSON.stringify(id)})`);

        for (let f = 0; f < FRAMES; f++) {
          const shot = await cdp.send("Page.captureScreenshot", {
            format: "png",
            ...(rect
              ? {
                  clip: {
                    x: Math.max(0, rect.x - 8),
                    y: Math.max(0, rect.y - 8),
                    width: rect.width + 16,
                    height: rect.height + 16,
                    scale: 1,
                  },
                }
              : {}),
          });
          const file = path.join(dir, `f${String(f).padStart(2, "0")}.png`);
          fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
          await sleep(INTERVAL);
        }
        manifest.push({ mode, id, frames: FRAMES, dir });
        console.log(`  ✓ ${mode}/${id}  ${FRAMES} 帧`);
      }
    }
    ws.close();
  } finally {
    // Edge 退出有延迟，且子进程可能还握着 profile 目录；清理失败不能影响已拍到的帧
    try {
      edge.kill();
    } catch {
      /* 已经退了 */
    }
    await sleep(600);
    try {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
    } catch {
      console.warn("  ! 临时 profile 没清干净，可手动删：" + profile);
    }
  }

  // 联系表：纯 HTML，不用图像库
  const rows = manifest
    .map((m) => {
      const cells = Array.from({ length: m.frames }, (_, f) => {
        const rel = `${m.mode}/${m.id}/f${String(f).padStart(2, "0")}.png`;
        return `<figure><img src="${rel}" loading="lazy"><figcaption>${f}</figcaption></figure>`;
      }).join("");
      return `<section><h2>${m.mode} · ${m.id}</h2><div class="strip">${cells}</div></section>`;
    })
    .join("\n");
  const html = `<!doctype html><meta charset="utf-8"><title>动效联系表</title>
<style>
 body{background:#0b0d12;color:#e6e9ef;font:13px/1.5 "Microsoft YaHei",system-ui,sans-serif;margin:0;padding:16px}
 h2{font-size:13px;color:#9aa3b2;margin:18px 0 8px}
 .strip{display:flex;gap:6px;overflow-x:auto;padding-bottom:6px}
 figure{margin:0;flex:0 0 auto}
 img{display:block;height:150px;border:1px solid #1d222c;border-radius:6px;background:#000}
 figcaption{font-size:10px;color:#6b7484;text-align:center}
</style>
<h1>动效联系表（${manifest.length} 组 × ${FRAMES} 帧）</h1>
${rows}`;
  fs.writeFileSync(path.join(OUT, "index.html"), html, "utf8");
  console.log(`\n联系表：${path.join(OUT, "index.html")}`);
}

main().catch((e) => {
  console.error("截帧失败：", e.message);
  process.exit(1);
});
