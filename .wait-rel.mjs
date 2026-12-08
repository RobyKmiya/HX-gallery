import { execFileSync } from "node:child_process";
const URL = "https://api.github.com/repos/RobyKmiya/HX-gallery/releases/tags/v1.5.24";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 45; i += 1) {
  try {
    const out = execFileSync("curl", ["-sS", "--ssl-no-revoke", "-m", "30", URL], { encoding: "utf8" });
    const data = JSON.parse(out);
    if (data && data.tag_name) {
      console.log("READY", data.tag_name, (data.assets || []).map((a) => `${a.name}:${a.size}`).join(", "));
      process.exit(0);
    }
  } catch { /* 还没生成 */ }
  await sleep(60_000);
}
console.log("TIMEOUT");
process.exit(1);
