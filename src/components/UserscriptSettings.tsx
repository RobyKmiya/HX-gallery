import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { api } from "../api";
import type { GmScriptMeta } from "../types";

/**
 * 设置 → 用户脚本（油猴）——UI 按 Tampermonkey 管理面板重排（管理员 2026-11-29
 * 「参考油猴面板/Edge 面板」）：序号 / 启停滑块 / 名称+描述 / 版本 / 匹配站点 / 操作，
 * 顶栏安装入口 + 徽标计数。与 D2 面板里那份共用同一套后端命令。
 */
export default function UserscriptSettings() {
  const [scripts, setScripts] = useState<GmScriptMeta[]>([]);
  const [url, setUrl] = useState("");
  const [hint, setHint] = useState("");
  const [busy, setBusy] = useState(false);

  const load = async () => {
    try {
      setScripts(await api.listGmScripts());
    } catch (error) {
      setHint(`读取脚本失败：${String(error)}`);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const importFile = async () => {
    const picked = await open({
      multiple: false,
      filters: [{ name: "油猴脚本", extensions: ["js"] }],
    });
    if (typeof picked !== "string") return;
    setBusy(true);
    setHint("");
    try {
      const meta = await api.addGmScriptFromPath(picked);
      setHint(`已安装：${meta.name}`);
      await load();
    } catch (error) {
      setHint(`安装失败：${String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const importUrl = async () => {
    const value = url.trim();
    if (!value) return;
    setBusy(true);
    setHint("");
    try {
      const meta = await api.addGmScriptFromUrl(value);
      setHint(`已安装：${meta.name}`);
      setUrl("");
      await load();
    } catch (error) {
      setHint(`安装失败：${String(error)}`);
    } finally {
      setBusy(false);
    }
  };

  const toggle = async (script: GmScriptMeta) => {
    try {
      await api.setGmScriptEnabled(script.id, !script.enabled);
      await load();
    } catch (error) {
      setHint(`切换失败：${String(error)}`);
    }
  };

  const remove = async (script: GmScriptMeta) => {
    if (!window.confirm(`删除脚本「${script.name}」？`)) return;
    try {
      await api.removeGmScript(script.id);
      await load();
    } catch (error) {
      setHint(`删除失败：${String(error)}`);
    }
  };

  const enabledCount = scripts.filter((s) => s.enabled).length;

  const th: React.CSSProperties = {
    textAlign: "left",
    padding: "6px 10px",
    color: "var(--text-dim, #9a9aa4)",
    fontSize: 11,
    fontWeight: 600,
    borderBottom: "1px solid var(--border, #2c2c34)",
    whiteSpace: "nowrap",
  };
  const td: React.CSSProperties = {
    padding: "8px 10px",
    borderBottom: "1px solid var(--border, #23242b)",
    fontSize: 12.5,
    color: "var(--text, #e8e8ee)",
    verticalAlign: "middle",
  };

  const switchBox = (on: boolean): React.CSSProperties => ({
    width: 34,
    height: 18,
    borderRadius: 999,
    background: on ? "var(--ok, #57d39b)" : "var(--border, #2c2c34)",
    position: "relative",
    cursor: "pointer",
    transition: "background .15s ease",
    flex: "0 0 auto",
    border: "none",
    padding: 0,
  });
  const switchKnob = (on: boolean): React.CSSProperties => ({
    position: "absolute",
    top: 2,
    left: on ? 18 : 2,
    width: 14,
    height: 14,
    borderRadius: "50%",
    background: "#fff",
    transition: "left .15s ease",
  });

  return (
    <>
      <h3>用户脚本（油猴）</h3>
      <p className="settings-hint">
        支持 Chrome/Edge 生态的 .user.js；脚本在「画匣浏览器」的内容页执行，画匣自己的库页面不跑。
        与「链接下载」面板里那份脚本列表是同一套。
      </p>

      <div className="browser-data-toolbar" style={{ alignItems: "center" }}>
        <button type="button" className="btn btn-quiet btn-compact" onClick={() => void importFile()} disabled={busy}>
          从本地安装 .user.js
        </button>
        <input
          value={url}
          onChange={(event) => setUrl(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void importUrl();
          }}
          placeholder="或粘贴脚本 URL"
          className="settings-inline-input"
        />
        <button type="button" className="btn btn-quiet btn-compact" onClick={() => void importUrl()} disabled={busy || !url.trim()}>
          从网址安装
        </button>
        <span
          style={{
            marginLeft: "auto",
            padding: "3px 12px",
            borderRadius: 999,
            fontSize: 11.5,
            fontWeight: 600,
            background: "var(--bg-raised, #1d2027)",
            border: "1px solid var(--border, #2c2c34)",
            color: "var(--text, #e8e8ee)",
          }}
        >
          已启用 {enabledCount} / 共 {scripts.length}
        </span>
      </div>

      {hint && <p className="settings-hint">{hint}</p>}

      <div style={{ overflowX: "auto", borderRadius: 10, border: "1px solid var(--border, #2c2c34)" }}>
        <table style={{ width: "100%", borderCollapse: "collapse", minWidth: 520 }}>
          <thead>
            <tr>
              <th style={{ ...th, width: 36 }}>#</th>
              <th style={{ ...th, width: 64 }}>启用</th>
              <th style={th}>名称</th>
              <th style={{ ...th, width: 76 }}>版本</th>
              <th style={{ ...th, width: 180 }}>匹配站点</th>
              <th style={{ ...th, width: 60 }}>操作</th>
            </tr>
          </thead>
          <tbody>
            {scripts.map((script, index) => (
              <tr
                key={script.id}
                style={{ background: script.enabled ? "transparent" : "rgba(255,255,255,.02)" }}
                onMouseEnter={(e) => (e.currentTarget.style.background = "rgba(124,147,255,.06)")}
                onMouseLeave={(e) =>
                  (e.currentTarget.style.background = script.enabled ? "transparent" : "rgba(255,255,255,.02)")
                }
              >
                <td style={{ ...td, color: "var(--text-dim, #9a9aa4)", fontSize: 11 }}>{index + 1}</td>
                <td style={td}>
                  <button
                    type="button"
                    style={switchBox(script.enabled)}
                    onClick={() => void toggle(script)}
                    title={script.enabled ? "点击停用" : "点击启用"}
                    aria-label={script.enabled ? "停用脚本" : "启用脚本"}
                  >
                    <span style={switchKnob(script.enabled)} />
                  </button>
                </td>
                <td style={td}>
                  <div style={{ fontWeight: 600 }}>{script.name}</div>
                  {script.description && (
                    <div style={{ color: "var(--text-dim, #9a9aa4)", fontSize: 11, marginTop: 2, maxWidth: 420 }}>
                      {script.description}
                    </div>
                  )}
                </td>
                <td style={{ ...td, fontVariantNumeric: "tabular-nums" }}>
                  {script.version ? `v${script.version}` : "—"}
                </td>
                <td style={{ ...td, color: "var(--text-dim, #9a9aa4)", fontSize: 11.5 }}>
                  {script.matches.length ? (
                    <span title={script.matches.join("\n")}>
                      {script.matches.slice(0, 2).join("，")}
                      {script.matches.length > 2 ? ` 等 ${script.matches.length} 站` : ""}
                    </span>
                  ) : (
                    "—"
                  )}
                </td>
                <td style={td}>
                  <button
                    type="button"
                    className="browser-data-remove"
                    onClick={() => void remove(script)}
                    title="删除"
                    style={{ width: 26, height: 26, borderRadius: 6, cursor: "pointer" }}
                  >
                    🗑
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {scripts.length === 0 && (
          <div style={{ padding: 24, textAlign: "center", color: "var(--text-dim, #9a9aa4)", fontSize: 12.5 }}>
            还没有脚本。可以装「漫画织机」等 .user.js，或从网址安装。
          </div>
        )}
      </div>
    </>
  );
}
