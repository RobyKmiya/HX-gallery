# 画匣 Motion 2.0 · 第二版施工规划

> 依据：`docs/UI-MOTION-2026-12-06.md`（130 项任务书）+ 2026-12-06 对 `D:\Qoderwork` 的实测。
> 本版**不改 130 项的内容**，只改三件事：**怎么验、怎么分批、怎么回退**。

---

## 0. 基线核对（实测）

| 项 | 值 |
|---|---|
| 仓库 | `D:\Qoderwork`，Tauri 2 + React 19.1 + Vite 8 + TS |
| 版本 | 1.5.11（HEAD `f6e8cc3`，2026-12-06 23:14） |
| 任务书基线 1.5.8 是否过期 | **没有**：`git diff --name-only 3ce16bf..HEAD -- src` 输出 0 个文件，1.5.9–1.5.11 全是 netdl（Rust 侧） |
| UI 规模 | 81 个 ts/tsx（36,401 行）+ 11 个 CSS（15,342 行，`App.css` 13,185 行） |
| 平台 | WebView2 158.0.4370.61（Chromium 158），任务书列的 9 项原生能力全部可用 |
| 类型门禁 | `npm run check` 7.7 秒、exit 0 |
| 自动化测试 | **无**（没有 playwright / puppeteer / vitest） |

结论：任务书的技术前提成立，**唯一缺的是验证手段**——这正是本版要补的。

---

## 1. 开工前先修 6 处（照抄会翻车）

| # | 位置 | 问题 | 修法 |
|---|---|---|---|
| 1 | M0.3 | 只说封装 `startViewTransition`，**没提 `flushSync`** | 回调里必须 `flushSync(() => setState(...))`，否则 React 19 异步批处理让 DOM 晚于快照 → 前后快照相同，退化成交叉淡入 |
| 2 | M0.3 | 文档级 VT 会在 `:root` 挂覆盖层，**期间整页指针事件被挡、遮住 fixed 标签栏与 Toast** | 优先用作用域级 `element.startViewTransition()`；与硬纪律「不得阻塞输入」冲突时以硬纪律为准 |
| 3 | M0.3 | **转场期间滚动冻结**（快照是 fixed 的） | 共享元素只用于「点卡片开详情」这类瞬时动作，不挂可滚动容器 |
| 4 | M0.6 | 调 `api.logFrontend("motion", …)` —— **代码里没有这个 API** | 改用 `src/applog.ts` 的 `warn("motion", …)` / `timed("motion", …)` |
| 5 | M0.7 | 说 `App.css` 还有约 10 处 `transition: all` —— **实测 0 处** | 标记已完成，直接勾验收 |
| 6 | 八 / 目录 | 目录写「验收 27 条」正文是 **30 条**；回退写 revert 到 `v1.5.8` | 目录改 30；回退基线改打 `v1.5.11`（revert 到 1.5.8 会把 1.5.9–1.5.11 的下载修复一起丢掉） |

---

## 2. 门禁：每一批必须过 4 道

| 门 | 命令 | 判据 |
|---|---|---|
| G1 类型 | `npm run check` | exit 0（8 秒） |
| G2 构建 | `npx vite build` | 成功，无新增 warning |
| G3 **截帧** | `node scripts/motion-capture.mjs --modes full,reduced` | 联系表 `out/motion/index.html` 生成；逐组看图无闪帧、无错位 |
| G4 装机 | 推 tag → Actions 出包 → 静默装机 | `FileVersion` 与 tag 一致；开机无报错 |

G3 是本版新增的，配套两个新文件（都是 dev-only，**不进生产包**）：

- `motion-lab.html` + `src/dev/motion-lab.tsx` + `src/dev/lab.css`：把 9 类动效单独摆出来，带重播按钮与 full / reduced / off 三档切换。
- `scripts/motion-capture.mjs`：无头 Edge + CDP 按帧截图，输出联系表。零依赖（Node 22+ 自带 `fetch` / `WebSocket`）。

用法：

```bash
npx vite --port 5199          # 实验台只存在于开发服务器
node scripts/motion-capture.mjs --url http://localhost:5199/motion-lab.html --modes full,reduced
```

它是**实时采样**（每帧一次 screenshot，间隔有毫秒级抖动）：判「有没有闪帧 / 位移对不对」够用，判「精确时长」不够，那种要人工在 DevTools 里量。

---

## 3. 批次与「一轮」的可度量定义

任务书排期写「1 轮」，没定义是什么。本版定义：

> **一轮 = 一次独立会话**：上限 40 次工具调用 / 15 万 token 上下文 / 产出 ≤ 20 个条目。
> 超出任一上限就停下来拆批，不要硬撑——130 项塞进一个上下文必然爆。

| 批次 | 内容 | 条目 | 轮数 | 产出 |
|---|---|---|---|---|
| 2.0.0 | M0 底座 + M1 启动 + M2 主壳 + M3 主页 | 49 | 3 | 骨架动起来 |
| 2.0.1 | M4 卡片 + M5 抽屉 + M6 阅读 | 47 | 3 | 空间连续 |
| 2.0.2 | M7 浮层 + M8 影匣 + M9 反馈 | 34 | 2 | 手感补齐 |
| 2.0.3 | P2 + 空闲/彩蛋 | 31 | 2 | 惊喜层 |

**最省额度的走法**：只做 P0（42 项，2 轮），它覆盖了全部结构性动效（token、stagger、共享元素、降级、性能守卫）。

---

## 4. 额度估算

按上面的「一轮」口径：

| 路线 | 条目 | 工具调用 | 上下文 | 墙钟 |
|---|---|---|---|---|
| P0 only | 42 | 100–180 | 0.3–0.5M | 2.5–4 h |
| P0 + P1 | 99 | 250–420 | 0.8–1.3M | 6–10 h |
| 全量（含 P2） | 130 | 320–520 | 1.0–1.6M | 8–13 h |

估算里最大的变量**不是写代码，是验证**。没有 G3 之前，130 项只能靠人眼；G3 落地后，验证从「人眼看」变成「看图」，这部分成本能压掉一大半。

---

## 5. 风险登记（任务书 6 条 + 本版新增 3 条）

| 风险 | 表现 | 对策 |
|---|---|---|
| **新** React 19.1 异步批处理 | VT 前后快照相同 | 回调里 `flushSync`；实验台已按此实现，可直接抄 |
| **新** 文档级 VT 阻塞输入 | 转场期间点不动、标签栏被遮 | 用作用域级 `element.startViewTransition()` |
| **新** VT 期间滚动冻结 | 长列表画廊里翻页卡住 | 共享元素只挂瞬时动作 |
| VT 在 WebView2 偶发闪烁 | 卡片变大过程中 1 帧旧内容 | 保留 `if (!startViewTransition)` 兜底；3 台机器各测 20 次 |
| `content-visibility` 与 fixed 层 | 切回主页时残留 | 动画期间不改 `content-visibility`；可见性统一用 `checkVisibility()` |
| 96 卡同时 `filter: blur()` | 掉到 20fps | 模糊过渡只给「进入视口的前 12 张」 |
| 动效拖慢连续操作 | 连点 5 张卡动画排队 | `animation-fill-mode: both` + 新动画打断旧动画；同一元素 200ms 内只播一次 |
| 拆窗/多窗共享 body 类 | 沉浸态残留 | 全局类一律「可见性驱动 + 切标签重算」 |
| 用户晕动 | 抱怨头晕 | 三档降级，默认 full，`prefers-reduced-motion` 必须尊重 |
| `--dur-slow` 语义迁移 | 320→240ms 牵动 `App.css` 几十处 | 单独一个 commit + G3 联系表前后对比 |

---

## 6. 回退

- 开工前先打基线 tag：**`v1.5.11-motion-base`**（不是任务书写的 `v1.5.8`）。
- 每个 M 段一个 commit，提交信息带条目号（如 `4.7`），`git log` 就是施工台账。
- 新增的动效一律是「增强」：全部注释掉后界面仍可用。
- 出问题 `git revert` 到基线 tag；因为 1.5.8 之后 src 零改动，回退不会碰到下载修复。

---

## 7. 定义完成（DoD）

一批算完成，必须同时满足：

1. G1–G4 四道门全过；
2. 联系表里该批条目对应的样例**逐组看过**，无闪帧、无错位；
3. `reduced` 档位下状态变化保留、位移与缩放去掉；
4. `git log` 里每条都能对上任务书编号；
5. 广播站 `projects/huaxia/state.json` 与 `BOARD.md` 的版号已同步。
