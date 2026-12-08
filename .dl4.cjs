// 64KB 小块 + 8 并发 + 记账续传：镜像对单连接有节流，小块能稳定取回。
const https = require("node:https");
const fs = require("node:fs");

const SRC = process.argv[2];
const OUT = process.argv[3];
const LEDGER = OUT + ".done";
const CHUNK = 64 * 1024;
const CONCURRENCY = 8;
const MAX_TRY = 12;

const total = 8318875;
const ranges = [];
for (let s = 0; s < total; s += CHUNK) ranges.push([s, Math.min(total - 1, s + CHUNK - 1)]);

const done = new Set(fs.existsSync(LEDGER) ? fs.readFileSync(LEDGER, "utf8").split("\n").filter(Boolean).map(Number) : []);
if (!fs.existsSync(OUT) || fs.statSync(OUT).size !== total) fs.writeFileSync(OUT, Buffer.alloc(total));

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

function fetchChunk(direct, idx, start, end, attempt, cb) {
  const req = https.get(direct, { headers: { Range: `bytes=${start}-${end}`, "User-Agent": "hx-release" } }, (res) => {
    if (res.statusCode !== 206) { res.resume(); return retry(); }
    const parts = [];
    res.on("data", (c) => parts.push(c));
    res.on("end", () => {
      const buf = Buffer.concat(parts);
      if (buf.length !== end - start + 1) return retry();
      const fd = fs.openSync(OUT, "r+");
      fs.writeSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      fs.appendFileSync(LEDGER, `${idx}\n`);
      cb(null);
    });
  });
  function retry() {
    if (attempt >= MAX_TRY) return cb(new Error(`chunk ${idx} failed`));
    setTimeout(() => fetchChunk(direct, idx, start, end, attempt + 1, cb), 500 + attempt * 300);
  }
  req.on("error", retry);
  req.setTimeout(45000, () => req.destroy());
}

resolve(SRC, (err, resolved) => {
  const direct = err ? SRC : resolved;
  if (err) console.log("RESOLVE 失败，直用镜像地址:", err.message);
  const todo = ranges.map((r, i) => [i, r]).filter(([i]) => !done.has(i));
  console.log(`total ${total}, 已有 ${done.size}, 待下 ${todo.length}, chunk=${CHUNK}`);
  let cursor = 0, ok = 0, fail = 0, tick = 0;
  const pump = () => {
    if (cursor >= todo.length) {
      if (ok + fail === todo.length) {
        console.log(`结束 ok=${ok} fail=${fail} size=${fs.statSync(OUT).size}`);
        process.exit(fail ? 1 : 0);
      }
      return;
    }
    const [idx, [s, e]] = todo[cursor++];
    tick += 1;
    if (tick % 20 === 0) console.log(`进度 ${ok + fail + done.size}/${ranges.length}`);
    fetchChunk(direct, idx, s, e, 0, (e2) => {
      if (e2) { fail += 1; console.log(e2.message); } else ok += 1;
      pump();
    });
  };
  for (let i = 0; i < CONCURRENCY; i += 1) pump();
});
