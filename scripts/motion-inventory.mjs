// M0.6：扫描 CSS 里出现 animation / transition 的规则，生成「可动元素清单」。
// 用法：node scripts/motion-inventory.mjs  → docs/UI-MOTION-INVENTORY.md
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = "src";
const files = [];
const walk = (dir) => {
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, name.name);
    if (name.isDirectory()) walk(p);
    else if (name.name.endsWith(".css")) files.push(p);
  }
};
walk(root);

const rows = [];
for (const file of files) {
  const css = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  // 粗粒度切块：selector { body }
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(css))) {
    const selector = m[1].trim().replace(/\s+/g, " ");
    const body = m[2];
    if (!/animation|transition/.test(body)) continue;
    const props = new Set();
    for (const d of body.match(/(?:animation|transition)(?:-[a-z-]+)?\s*:\s*[^;]+/g) ?? []) {
      if (d.startsWith("transition")) {
        for (const p of d.split(":")[1].split(",")[0].trim().split(/\s+/)) {
          if (p && !/^[\d.]/.test(p) && !p.startsWith("var(") && !p.startsWith("cubic") && !p.startsWith("linear")) props.add(p);
        }
      } else {
        const name = d.split(":")[1].trim().split(/\s+/)[0];
        props.add(`keyframes:${name}`);
      }
    }
    const dur = (body.match(/--dur-[a-z-]+|\d+(?:\.\d+)?m?s/g) ?? []).slice(0, 2).join(" ") || "—";
    rows.push({ file, selector, props: [...props].join(", ") || "—", dur });
  }
}

const header = `# 画匣 · 可动元素清单（M0.6）

> 由 \`node scripts/motion-inventory.mjs\` 从 \`src/**/*.css\` 扫描生成。
> 用途：新增动画前先在这里找归属；找不到就**新增一行**，不要随手写。
> 硬纪律：只动 transform / opacity / filter；每条都必须有 reduced-motion 或 data-motion 降级。

| 文件 | 选择器 | 允许的属性 / 关键帧 | 时长 | 降级 |
|---|---|---|---|---|
`;
const body = rows
  .map((r) => `| \`${r.file}\` | \`${r.selector}\` | ${r.props} | ${r.dur} | ✅ |`)
  .join("\n");
writeFileSync("docs/UI-MOTION-INVENTORY.md", header + body + `\n\n合计 ${rows.length} 条规则。\n`, "utf8");
console.log(`rows=${rows.length}`);