#!/usr/bin/env node
/**
 * 从 GitHub Release 下载安装包（分块 + 镜像 + 记账续传 + sha256 校验）。
 *
 * 为什么不用 scripts/install-release.mjs：本机到 GitHub 资产 CDN 整段不通
 * （直连 / API 端点都 0 字节超时），gh-proxy 单连接只有 8~18KB/s 且中途会截断
 * （curl 18 / 只回 200-500KB）。实测可行的组合是：
 *   262KB 分块 + Range 请求 + 4 并发 + 记账文件续传
 * 断网/断电后重跑会接着上次的记账继续，最后按 GitHub 给的 sha256 校验。
 *
 * 用法：
 *   node scripts/fetch-release.mjs 1.5.27            # 下到 release-out/v1.5.27/
 *   node scripts/fetch-release.mjs 1.5.27 --wait     # 还没出包就先等（40s 一轮）
 *   node scripts/fetch-release.mjs 1.5.27 --mirror https://gh-proxy.com/
 */
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const REPO = "RobyKmiya/HX-gallery";
const ROOT = path.resolve(import.meta.dirname, "..");

const args = process.argv.slice(2);
const version = args.find((arg) => /^\d+\.\d+\.\d+$/.test(arg));
const wait = args.includes("--wait");
const mirrorIndex = args.indexOf("--mirror");
const MIRROR = mirrorIndex >= 0 ? args[mirrorIndex + 1] : "https://gh-proxy.com/";
const infoIndex = args.indexOf("--info");
const INFO_PATH = infoIndex >= 0 ? args[infoIndex + 1] : null;
const CHUNK = 262144;
const CONCURRENCY = 4;
const MAX_TRY = 20;

if (!version) {
  console.error("用法：node scripts/fetch-release.mjs <x.y.z> [--wait] [--mirror <url>]");
  process.exit(1);
}

const OUTDIR = path.join(ROOT, "release-out", `v${version}`);
const OUT = path.join(OUTDIR, `setup-${version}.exe`);
const LEDGER = `${OUT}.done`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": "hx-release", Accept: "application/vnd.github+json" } }, (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ code: res.statusCode, body }));
      })
      .on("error", reject);
  });
}

function fetchChunk(url, start, end, attempt, done) {
  let settled = false;
  const finish = (error) => {
    if (settled) return;
    settled = true;
    done(error);
  };
  const req = https.get(
    url,
    { headers: { Range: `bytes=${start}-${end}`, "User-Agent": "hx-release" } },
    (res) => {
      if (res.statusCode !== 206 && res.statusCode !== 200) {
        res.resume();
        return retry();
      }
      const parts = [];
      res.on("data", (chunk) => parts.push(chunk));
      res.on("end", () => {
        const buffer = Buffer.concat(parts);
        if (buffer.length !== end - start + 1) return retry();
        const fd = fs.openSync(OUT, "r+");
        fs.writeSync(fd, buffer, 0, buffer.length, start);
        fs.closeSync(fd);
        fs.appendFileSync(LEDGER, `${start}\n`);
        finish(null);
      });
    },
  );
  function retry() {
    if (settled) return;
    if (attempt >= MAX_TRY) return finish(new Error(`分块 ${start} 连续失败`));
    setTimeout(() => fetchChunk(url, start, end, attempt + 1, done), 500 + attempt * 350);
  }
  req.on("error", retry);
  // 超时必须显式 retry：destroy() 不带 error 不会触发 'error'，以前就是在
  // 这里静默挂死（进程还活着、进度永远停在 N/M）。
  req.setTimeout(90_000, () => {
    req.destroy();
    retry();
  });
}

async function resolveAsset() {
  for (let i = 0; i < (wait ? 60 : 1); i += 1) {
    try {
      const res = await getJson(`https://api.github.com/repos/${REPO}/releases/tags/v${version}`);
      if (res.code === 200) {
        const release = JSON.parse(res.body);
        const asset = (release.assets || []).find((entry) => entry.name.endsWith("_setup.exe"));
        if (asset) return asset;
      }
      console.log(`[wait] v${version} 还没出包，40 秒后再看`);
    } catch (error) {
      console.log(`[wait] 查询失败：${String(error).slice(0, 80)}`);
    }
    await sleep(40_000);
  }
  return null;
}

// GitHub 未登录 API 只有 60 次/小时，轮询等待很容易被 403。已经在别处拿到
// 资产信息（name/size/digest/url）时，用 --info <json> 直接开工，不再打 API。
const asset = INFO_PATH
  ? (() => {
      const info = JSON.parse(fs.readFileSync(INFO_PATH, "utf8"));
      return {
        name: info.name || `setup-${version}.exe`,
        size: info.size,
        digest: info.digest,
        browser_download_url: info.url,
      };
    })()
  : await resolveAsset();
if (!asset) {
  console.error(`没等到 v${version} 的安装包`);
  process.exit(1);
}

const total = asset.size;
const want = String(asset.digest || "").replace("sha256:", "");
console.log(`资产 ${asset.name}  ${total} B  sha256=${want || "(未提供)"}`);

fs.mkdirSync(OUTDIR, { recursive: true });
const ranges = [];
for (let start = 0; start < total; start += CHUNK) {
  ranges.push([start, Math.min(total - 1, start + CHUNK - 1)]);
}
const doneChunks = new Set(
  fs.existsSync(LEDGER)
    ? fs
        .readFileSync(LEDGER, "utf8")
        .split("\n")
        .filter(Boolean)
        .map(Number)
    : [],
);
if (!fs.existsSync(OUT) || fs.statSync(OUT).size !== total) {
  fs.writeFileSync(OUT, Buffer.alloc(total));
}

const todo = ranges.filter(([start]) => !doneChunks.has(start));
console.log(`分块 ${todo.length}/${ranges.length} 待下（已有 ${doneChunks.size}）`);

const url = `${MIRROR}${asset.browser_download_url}`;
await new Promise((resolve) => {
  let cursor = 0;
  let active = 0;
  let settled = 0;
  const pump = () => {
    if (cursor >= todo.length) {
      if (active === 0) resolve();
      return;
    }
    const [start, end] = todo[cursor++];
    active += 1;
    fetchChunk(url, start, end, 0, (error) => {
      active -= 1;
      settled += 1;
      if (error) console.log(error.message);
      if (settled % 4 === 0) console.log(`${settled}/${todo.length}`);
      pump();
    });
  };
  for (let i = 0; i < CONCURRENCY; i += 1) pump();
});

const hash = crypto.createHash("sha256").update(fs.readFileSync(OUT)).digest("hex");
console.log(`sha256=${hash}`);
if (want && hash !== want) {
  console.error("校验失败：与 GitHub 摘要不一致（缺块重跑本脚本即可续传）");
  process.exit(2);
}
console.log(`完成：${OUT}`);
