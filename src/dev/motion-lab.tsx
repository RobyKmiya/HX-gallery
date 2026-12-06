/**
 * 动效实验台（dev only）。
 *
 * 目的：把任务书里每一条动效单独摆出来，让「按帧截图」能验收，
 * 而不是靠人眼在真实界面里碰运气。
 *
 * 不进生产：motion-lab.html 不在 vite build 的输入里，src/dev 也没有被
 * main.tsx 引用，所以打包产物里没有它；但 tsc 会检查它（等于多一道类型门禁）。
 */
import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import type { CSSProperties } from "react";
import "./lab.css";

type Mode = "full" | "reduced" | "off";
const MODES: Mode[] = ["full", "reduced", "off"];

const DURATIONS = [
  "--dur-instant",
  "--dur-fast",
  "--dur-quick",
  "--dur-base",
  "--dur-slow",
  "--dur-slower",
  "--dur-cinematic",
];
const EASES = [
  "--ease-out",
  "--ease-std",
  "--ease-in",
  "--ease-spring",
  "--ease-spring-soft",
  "--ease-land",
];

/** 每个样例把自己的「重播」函数注册进来，截帧脚本按 id 触发 */
const players = new Map<string, () => void>();

function useReplay(id: string) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    players.set(id, () => {
      const el = ref.current;
      if (!el) return;
      el.classList.remove("is-run");
      void el.offsetWidth; // 强制回流，动画复位
      el.classList.add("is-run");
    });
    return () => {
      players.delete(id);
    };
  }, [id]);
  return ref;
}

function Section({
  id,
  title,
  note,
  children,
}: {
  id: string;
  title: string;
  note: string;
  children: React.ReactNode;
}) {
  return (
    <section className="lab-sec" data-lab-id={id}>
      <header>
        <h2>{title}</h2>
        <code>{note}</code>
        <button className="lab-replay" onClick={() => players.get(id)?.()}>
          重播
        </button>
      </header>
      <div className="stage">{children}</div>
    </section>
  );
}

/* 1. token 样条：验证 M0.1 的时长与缓动 */
function Tokens() {
  const ref = useReplay("tokens");
  return (
    <Section id="tokens" title="token 样条" note="M0.1 · 时长 / 缓动">
      <div ref={ref}>
        {DURATIONS.map((t) => (
          <div className="tok-row" key={t}>
            <b>{t}</b>
            <div className="tok-track">
              <i className="tok-dot" style={{ animationDuration: "var(--dur-cinematic)" }} />
            </div>
          </div>
        ))}
        {EASES.map((e) => (
          <div className="tok-row" key={e}>
            <b>{e}</b>
            <div className="tok-track">
              <i
                className="tok-dot"
                style={{ ["--lab-ease" as string]: `var(${e})` } as CSSProperties}
              />
            </div>
          </div>
        ))}
      </div>
    </Section>
  );
}

/* 2. stagger 入场：验证 M0.2 的 .stagger 与 --i */
function Stagger() {
  const ref = useReplay("stagger");
  return (
    <Section id="stagger" title="stagger 入场" note="M0.2 · 32ms × 最多 8 项">
      <div className="grid stagger" ref={ref}>
        {Array.from({ length: 12 }, (_, i) => (
          <div className="cell" key={i} style={{ ["--i" as string]: i } as CSSProperties} />
        ))}
      </div>
    </Section>
  );
}

/* 3. 共享元素：验证 M0.3 —— 必须 flushSync，否则前后快照相同 */
type VT = (cb: () => void) => { finished: Promise<void> };
function SharedElement() {
  const [open, setOpen] = useState(false);
  const coverStyle = { viewTransitionName: "lab-cover" } as CSSProperties;

  const toggle = () => {
    const doc = document as unknown as { startViewTransition?: VT };
    const apply = () => flushSync(() => setOpen((v) => !v));
    if (!doc.startViewTransition) {
      apply();
      return;
    }
    // 关键：回调里必须 flushSync。React 19 的异步批处理会让 DOM 更新晚于快照，
    // 结果前后快照一样，过渡退化成两张相同图交叉淡入。
    doc.startViewTransition(apply);
  };

  useEffect(() => {
    players.set("shared", () => toggle());
    return () => {
      players.delete("shared");
    };
  });

  return (
    <Section id="shared" title="共享元素转场" note="M0.3 · 卡片 → 详情（flushSync）">
      <div className="shared-wrap">
        {!open ? (
          <div className="shared-card" onClick={toggle}>
            <div className="cover" style={coverStyle} />
            <p>点我 → 详情</p>
          </div>
        ) : (
          <div className="shared-detail">
            <div className="cover" style={coverStyle} />
            <h3>详情头部</h3>
            <p>封面应当从 120px 连续放大到 220px，中间不闪。</p>
            <button className="lab-replay" onClick={toggle}>
              返回卡片
            </button>
          </div>
        )}
      </div>
    </Section>
  );
}

/* 4. 抽屉：上一层运动语言 */
function Drawer() {
  const ref = useReplay("drawer");
  return (
    <Section id="drawer" title="抽屉滑入" note="M1 · 24px / 240ms + 遮罩渐显">
      <div ref={ref}>
        <div className="scrim" />
        <div className="drawer">抽屉内容</div>
      </div>
    </Section>
  );
}

/* 5. 对话框：从触发点生长 */
function Dialog() {
  const ref = useReplay("dialog");
  const [origin, setOrigin] = useState({ x: "50%", y: "50%" });
  return (
    <Section id="dialog" title="对话框生长" note="M1 · scale 0.94→1，从触发点">
      <div ref={ref}>
        <button
          className="lab-replay"
          style={{ marginLeft: 0 }}
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            const host = ref.current?.getBoundingClientRect();
            if (host) {
              setOrigin({
                x: `${r.left + r.width / 2 - host.left}px`,
                y: `${r.top + r.height / 2 - host.top}px`,
              });
            }
            players.get("dialog")?.();
          }}
        >
          从这里弹出
        </button>
        <div
          className="dlg"
          style={{ ["--origin-x" as string]: origin.x, ["--origin-y" as string]: origin.y } as CSSProperties}
        >
          对话框内容
        </div>
      </div>
    </Section>
  );
}

/* 6. Toast */
function Toast() {
  const ref = useReplay("toast");
  return (
    <Section id="toast" title="Toast 落下" note="M1 · -14px / 0.98→1">
      <div ref={ref}>
        <div className="toast">已收藏</div>
      </div>
    </Section>
  );
}

/* 7. 标签长出 / 塌缩 */
function Tabs() {
  const [tabs, setTabs] = useState<Array<{ id: number; name: string; isNew?: boolean }>>([
    { id: 1, name: "主页" },
  ]);
  const [closing, setClosing] = useState<number | null>(null);

  useEffect(() => {
    players.set("tabs", () => {
      setClosing(null);
      setTabs([{ id: 1, name: "主页" }]);
      requestAnimationFrame(() =>
        setTabs([{ id: 1, name: "主页" }, { id: 2, name: "新标签", isNew: true }]),
      );
    });
    return () => {
      players.delete("tabs");
    };
  }, []);

  return (
    <Section id="tabs" title="标签长出 / 塌缩" note="M2 · width 0→120 相邻标签被推右">
      <div className="tabs">
        {tabs.map((t) => (
          <div
            key={t.id}
            className={`tab${t.isNew ? " is-new" : ""}${closing === t.id ? " is-closing" : ""}`}
            onClick={() => {
              if (t.id === 1) return;
              setClosing(t.id);
              setTimeout(() => setTabs((cur) => cur.filter((x) => x.id !== t.id)), 160);
            }}
          >
            {t.name}
          </div>
        ))}
        <button className="lab-replay" style={{ marginLeft: 0 }} onClick={() => players.get("tabs")?.()}>
          新开一个
        </button>
      </div>
    </Section>
  );
}

/* 8. 骨架 → 卡片同尺寸替换 */
function Skeleton() {
  const ref = useReplay("skeleton");
  const [done, setDone] = useState(false);
  useEffect(() => {
    players.set("skeleton", () => {
      setDone(false);
      setTimeout(() => setDone(true), 900);
    });
    return () => {
      players.delete("skeleton");
    };
  }, []);
  return (
    <Section id="skeleton" title="骨架 → 卡片" note="M1 · 同尺寸替换，CLS 为 0">
      <div className="grid" ref={ref}>
        {Array.from({ length: 6 }, (_, i) => (
          <div className={`sk${done ? " is-done" : ""}`} key={i} />
        ))}
      </div>
    </Section>
  );
}

/* 9. 按下反馈 */
function Press() {
  const ref = useReplay("press");
  return (
    <Section id="press" title="按下反馈" note="M0 · 80ms + spring">
      <div ref={ref}>
        <div className="press">按我</div>
      </div>
    </Section>
  );
}

function Lab() {
  const [mode, setMode] = useState<Mode>("full");

  useEffect(() => {
    document.documentElement.dataset.motion = mode;
  }, [mode]);

  useEffect(() => {
    const api = {
      ready: true,
      ids: [...players.keys()],
      play: (id: string) => players.get(id)?.(),
      mode: (m: Mode) => setMode(m),
    };
    (window as unknown as { __lab?: typeof api }).__lab = api;
  }, []);

  return (
    <>
      <div className="lab-head">
        <h1>画匣 · 动效实验台</h1>
        {MODES.map((m) => (
          <button key={m} className={mode === m ? "is-on" : ""} onClick={() => setMode(m)}>
            {m}
          </button>
        ))}
        <button onClick={() => [...players.keys()].forEach((id) => players.get(id)?.())}>
          全部重播
        </button>
      </div>
      <div className="lab-main">
        <Tokens />
        <Stagger />
        <SharedElement />
        <Drawer />
        <Dialog />
        <Toast />
        <Tabs />
        <Skeleton />
        <Press />
      </div>
    </>
  );
}

const host = document.getElementById("lab");
if (host) {
  createRoot(host).render(
    <StrictMode>
      <Lab />
    </StrictMode>,
  );
}
