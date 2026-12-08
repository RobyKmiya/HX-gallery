#!/usr/bin/env node
/**
 * 从 GitHub Release 下载指定版本并静默装机（1.5.19 起用）。
 *
 * 为什么要有这个脚本：约定「编译一律走 GitHub 云端」，本地只负责下载安装包 +
 * 静默装机。手动那条流程（浏览器点下载 → 双击 → 下一步）容易装到旧包，
 * 而且本机网络要走本地代理（curl 直连 github 会 TLS 35），参数容易漏。
 *
 * 用法：
 *   node scripts/install-release.mjs            # 装最新 release
 *   node scripts/install-release.mjs 1.5.19     # 装指定版本
 *
 * 流程：查 release → 走代理下载到 release-out/v<ver>/ → 结束运行中的实例 →
 *       NSIS 静默安装 → 读回 exe 的 FileVersion 校验版本号是否真的换上了。
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const REPO = "RobyKmiya/HX-gallery";
// 1.5.21：不再写死代理端口（端口会漂，写死就会全量超时）。只用环境变量现查。
const PROXY = process.env.HTTPS_PROXY || process.env.https_proxy || "";
const ROOT = path.resolve(import.meta.dirname, "..");
const OUT = path.join(ROOT, "release-out");
const INSTALL_DIR = path.join(process.env.LOCALAPPDATA, "画匣");

const wanted = process.argv[2] || null;

function sh(cmd, args, opts = {}) {
  const result = spawnSync(cmd, args, { encoding: "utf8", stdio: "pipe", ...opts });
  if (result.status !== 0 && !opts.allowFail) {
    throw new Error(`${cmd} ${args.join(" ")} 失败：${result.stderr || result.stdout}`);
  }
  return (result.stdout || "").trim();
}

/** 查 release（tag + 安装包 asset）。只取需要的字段，不打印整块 JSON。 */
async function fetchRelease() {
  const url = wanted
    ? `https://api.github.com/repos/${REPO}/releases/tags/v${wanted}`
    : `https://api.github.com/repos/${REPO}/releases/latest`;
  const res = await fetch(url, { headers: { "User-Agent": "hx-install" } });
  if (!res.ok) throw new Error(`查 release 失败 HTTP ${res.status}（${url}）`);
  const data = await res.json();
  const asset = (data.assets || []).find((item) => item.name.endsWith("-setup.exe"));
  if (!asset) throw new Error("release 里没有 *-setup.exe");
  return { tag: data.tag_name, name: asset.name, size: asset.size, url: asset.browser_download_url };
}

async function download(release) {
  const dir = path.join(OUT, release.tag);
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, release.name);
  const expected = Math.round(fs.existsSync(target) ? fs.statSync(target).size : 0);
  if (expected === release.size) {
    console.log(`已存在且大小一致，跳过下载：${target}`);
    return target;
  }
  console.log(`下载 ${release.name}（${(release.size / 1024 / 1024).toFixed(1)} MB）…`);
  // 1.5.21：三级兜底 —— 直连 → 环境变量里的代理 → PowerShell 分块 Range。
  // 以前写死 http://127.0.0.1:55380，端口一漂就 HTTP=000 全超时。
  const attempts = [["-k", "-L", "--retry", "3", "-o", target, release.url]];
  if (PROXY) {
    attempts.push(["-k", "-L", "--proxy", PROXY, "--retry", "3", "-o", target, release.url]);
  }
  let ok = false;
  for (const args of attempts) {
    const result = spawnSync("curl", args, { stdio: "inherit" });
    if (result.status === 0 && fs.existsSync(target) && fs.statSync(target).size === release.size) {
      ok = true;
      break;
    }
  }
  if (!ok) {
    console.log("curl 两条路都不通，改用 PowerShell 分块下载…");
    const ps = `
$ErrorActionPreference = 'Stop'
$url = '${release.url}'
$out = '${target.replace(/'/g, "''")}'
$req = [System.Net.HttpWebRequest]::Create($url)
$req.UserAgent = 'Mozilla/5.0'
$req.Timeout = 60000
$resp = $req.GetResponse()
$total = $resp.ContentLength
$resp.Close()
$fs = [System.IO.File]::Open($out, 'Create', 'Write')
$chunk = 1048576
$pos = 0
while ($pos -lt $total) {
  $r = [System.Net.HttpWebRequest]::Create($url)
  $r.UserAgent = 'Mozilla/5.0'
  $r.Timeout = 60000
  $r.AddRange($pos, [Math]::Min($pos + $chunk - 1, $total - 1))
  $rs = $r.GetResponse().GetResponseStream()
  $buf = New-Object byte[] 65536
  while (($n = $rs.Read($buf, 0, $buf.Length)) -gt 0) { $fs.Write($buf, 0, $n) }
  $rs.Close()
  $pos += $chunk
}
$fs.Close()
`;
    sh("powershell", ["-NoProfile", "-Command", ps]);
  }
  const got = fs.statSync(target).size;
  if (got !== release.size) throw new Error(`下载不完整：${got} != ${release.size}`);
  return target;
}

function exeVersion(file) {
  if (!fs.existsSync(file)) return null;
  const out = sh("powershell", [
    "-NoProfile",
    "-Command",
    `(Get-Item -LiteralPath '${file}').VersionInfo.FileVersion`,
  ]);
  return out.trim();
}

(async () => {
  const release = await fetchRelease();
  console.log(`目标版本：${release.tag}`);
  const installer = await download(release);

  // 装之前先收掉运行中的实例，否则文件被占用、装完看到的还是旧界面。
  const running = spawnSync("tasklist", ["/FI", "IMAGENAME eq archive-gallery.exe"], {
    encoding: "utf8",
  }).stdout;
  if (running.includes("archive-gallery.exe")) {
    console.log("结束运行中的 archive-gallery.exe…");
    sh("taskkill", ["/IM", "archive-gallery.exe", "/F"], { allowFail: true });
  }
  // 回滚备份：留一份当前 exe，装坏了还能退回去。
  const current = path.join(INSTALL_DIR, "archive-gallery.exe");
  const version = exeVersion(current);
  if (version) {
    const backup = path.join(INSTALL_DIR, `archive-gallery.exe.bak-${version}`);
    if (!fs.existsSync(backup)) fs.copyFileSync(current, backup);
  }

  console.log("静默安装…");
  // NSIS：/S 静默，/D 指定目录（必须放最后、不带引号）。
  spawnSync(installer, ["/S", `/D=${INSTALL_DIR}`], { stdio: "inherit" });

  const after = exeVersion(path.join(INSTALL_DIR, "archive-gallery.exe"));
  console.log(`装机完成：FileVersion = ${after}`);
  if (wanted && after && !after.includes(wanted)) {
    console.error(`⚠ 版本不符：期望 ${wanted}，实际 ${after}`);
    process.exit(1);
  }
})().catch((error) => {
  console.error(`装机失败：${error.message}`);
  process.exit(1);
});
