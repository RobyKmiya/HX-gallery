// 断点续传下载（跟随 302，Node 走 OpenSSL 不受 schannel 吊销检查影响）
const https = require("node:https");
const fs = require("node:fs");

const URL0 = process.argv[2];
const OUT = process.argv[3];

function head(link, cb) {
  https.get(link, { headers: { "User-Agent": "hx-release" } }, (res) => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      return head(new URL(res.headers.location, link).toString(), cb);
    }
    cb(null, link, res.statusCode);
  }).on("error", (e) => cb(e));
}

function once() {
  const have = fs.existsSync(OUT) ? fs.statSync(OUT).size : 0;
  head(URL0, (err, direct) => {
    if (err) { console.log("HEAD ERR", err.message); return retry(); }
    const headers = have ? { Range: `bytes=${have}-` } : {};
    https.get(direct, { headers: { ...headers, "User-Agent": "hx-release" } }, (res) => {
      if (res.statusCode !== 200 && res.statusCode !== 206) {
        console.log("STATUS", res.statusCode);
        res.resume();
        return retry();
      }
      const total = res.headers["content-range"]
        ? Number(String(res.headers["content-range"]).split("/")[1])
        : Number(res.headers["content-length"]) + have;
      const ws = fs.createWriteStream(OUT, { flags: have ? "a" : "w" });
      let got = have, lastLog = Date.now();
      res.on("data", (chunk) => {
        got += chunk.length;
        if (Date.now() - lastLog > 4000) {
          console.log(`${(got / 1048576).toFixed(2)}/${(total / 1048576).toFixed(2)} MB`);
          lastLog = Date.now();
        }
      });
      res.pipe(ws);
      ws.on("finish", () => {
        const size = fs.statSync(OUT).size;
        console.log("finish", size, "of", total);
        if (size >= total) { console.log("DONE"); process.exit(0); }
        retry();
      });
    }).on("error", (e) => { console.log("ERR", e.message); retry(); })
      .setTimeout(120000, function () { console.log("TIMEOUT"); this.destroy(); });
  });
}

let tries = 0;
function retry() {
  tries += 1;
  if (tries > 40) { console.log("GIVEUP"); process.exit(1); }
  setTimeout(once, 1200);
}

once();
