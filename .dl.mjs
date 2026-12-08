import https from "node:https";
import fs from "node:fs";
const url = "https://github.com/RobyKmiya/HX-gallery/releases/download/v1.5.24/_1.5.24_x64-setup.exe";
const out = "D:/Qoderwork/release-out/v1.5.24/setup-node.exe";
const start = fs.existsSync(out) ? fs.statSync(out).size : 0;
const req = https.get(url, { headers: start ? { Range: `bytes=${start}-` } : {} }, (res) => {
  console.log("status", res.statusCode, "len", res.headers["content-length"], "range", res.headers["content-range"]);
  const ws = fs.createWriteStream(out, { flags: start ? "a" : "w" });
  let got = 0, last = Date.now();
  res.on("data", (c) => { got += c.length; if (Date.now() - last > 5000) { console.log("got", got, "total", start + got); last = Date.now(); } });
  res.pipe(ws);
  res.on("end", () => { ws.end(); console.log("done size", fs.statSync(out).size); });
});
req.on("error", (e) => console.log("ERR", e.message));
req.setTimeout(60000, () => { console.log("timeout"); req.destroy(); });
