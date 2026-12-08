// 分块断点下载：每个 Range 请求单独建连，绕过镜像「单连接传几 MB 就掐」的限制。
const https = require("node:https");
const fs = require("node:fs");

const SRC = process.argv[2];
const OUT = process.argv[3];
const CHUNK = 512 * 1024;
const CONCURRENCY = 4;

function resolve(link, cb) {
  https.get(link, { headers: { "User-Agent": "hx-release" } }, (res) => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      return resolve(new URL(res.headers.location, link).toString(), cb);
    }
    res.resume();
    cb(null, link);
  }).on("error", cb);
}

function fetchChunk(direct, start, end, attempt, done) {
  const req = https.get(
    direct,
    { headers: { Range: `bytes=${start}-${end}`, "User-Agent": "hx-release" } },
    (res) => {
      if (res.statusCode !== 206 && res.statusCode !== 200) {
        res.resume();
        return retry();
      }
      const parts = [];
      res.on("data", (c) => parts.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(parts);
        if (buf.length !== end - start + 1) return retry();
        const fd = fs.openSync(OUT, "r+");
        fs.writeSync(fd, buf, 0, buf.length, start);
        fs.closeSync(fd);
        done();
      });
      function retry() { attempt >= 8 ? done(new Error("chunk failed")) : setTimeout(() => fetchChunk(direct, start, end, attempt + 1, done), 800); }
    },
  );
  req.on("error", () => {
    attempt >= 8 ? done(new Error("chunk failed")) : setTimeout(() => fetchChunk(direct, start, end, attempt + 1, done), 800);
  });
  req.setTimeout(90000, () => req.destroy());
}

resolve(SRC, (err, direct) => {
  if (err) { console.log("RESOLVE ERR", err.message); process.exit(1); }
  https.get(direct, { headers: { Range: "bytes=0-0", "User-Agent": "hx-release" } }, (res) => {
    const total = Number(String(res.headers["content-range"] || "").split("/")[1]);
    res.resume();
    if (!total) { console.log("NO TOTAL", res.statusCode, res.headers["content-range"]); process.exit(1); }
    console.log("total", total);
    fs.writeFileSync(OUT, Buffer.alloc(total));
    const ranges = [];
    for (let s = 0; s < total; s += CHUNK) ranges.push([s, Math.min(total - 1, s + CHUNK - 1)]);
    let next = 0, okCount = 0, failed = 0;
    const pump = () => {
      if (next >= ranges.length) {
        console.log(`chunks ${okCount}/${ranges.length} failed=${failed} size=${fs.statSync(OUT).size}`);
        process.exit(failed ? 1 : 0);
      }
      const [s, e] = ranges[next++];
      fetchChunk(direct, s, e, 0, (e2) => {
        if (e2) { failed += 1; console.log("chunk err", s); } else { okCount += 1; if (okCount % 4 === 0) console.log(`ok ${okCount}/${ranges.length}`); }
        pump();
      });
    };
    for (let i = 0; i < CONCURRENCY; i += 1) pump();
  }).on("error", (e) => { console.log("HEAD ERR", e.message); process.exit(1); });
});
