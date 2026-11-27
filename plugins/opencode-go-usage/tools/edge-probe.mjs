#!/usr/bin/env node
// 边缘候选测速：只读、只测量，不改任何解析或路由。
//
//   node tools/edge-probe.mjs               测量内置候选 + 当前 DNS 解析结果
//   node tools/edge-probe.mjs --json        输出 JSON
//   node tools/edge-probe.mjs --host x.y    换目标域名
//
// 输出每个候选的 TCP / TLS / 首字节耗时与 Cloudflare colo，并按首字节排序。
// 结果同时写到运行时目录的 probe.json，方便和 dns-trace.log 对照。

import https from "node:https";
import dns from "node:dns";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const RUNTIME_DIR = process.env.OCG_RUNTIME_DIR || path.join(os.homedir(), ".zcode", "opencode-go-usage-overlay");
const CF_TRACE_PATH = "/cdn-cgi/trace";

// 已知的 Cloudflare anycast 地址，覆盖多个网段；不是序列号，只是采样点
const BUILTIN = [
  "172.64.155.209",
  "162.159.140.245",
  "188.114.96.1",
  "104.18.10.66",
  "104.18.11.66",
  "104.16.132.229",
  "104.17.1.1",
  "104.19.0.1",
];

function isUsable(ip) {
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip))) return false;
  const p = String(ip).split(".").map(Number);
  if (p.length !== 4 || p.some((n) => !Number.isFinite(n) || n > 255)) return false;
  if (p[0] === 0 || p[0] === 10 || p[0] === 127) return false;
  if (p[0] === 192 && p[1] === 168) return false;
  if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return false;
  if (p[0] === 198 && (p[1] === 18 || p[1] === 19)) return false; // Clash fake-ip 段
  if (p[0] === 169 && p[1] === 254) return false;
  return true;
}

function resolveHost(host) {
  return new Promise((resolve) => {
    dns.lookup(host, { all: true }, (err, addrs) => {
      resolve(err ? [] : addrs.map((a) => a.address).filter((a) => a.includes(".")));
    });
  });
}

function measure(host, ip, timeoutMs = 6000) {
  return new Promise((resolve) => {
    const t0 = process.hrtime.bigint();
    const ms = (n) => Number(n) / 1e6;
    const out = { ip, colo: "", tcp: null, tls: null, ttfb: null, status: null, error: "" };
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve(out);
    };

    const req = https.request(
      {
        host,
        port: 443,
        path: CF_TRACE_PATH,
        method: "GET",
        servername: host,
        // 必须禁用连接池：Node 的 agent 按 host:port 复用 socket，
        // 否则第二个候选会直接复用第一条连接，量到的全是同一个边缘。
        agent: false,
        headers: { host, "user-agent": "opencode-go-usage-edge-probe" },
        // 把解析钉死在候选 IP 上，只影响这一次请求
        lookup: (_h, _o, cb) => cb(null, [{ address: ip, family: 4 }]),
        timeout: timeoutMs,
      },
      (res) => {
        out.status = res.statusCode;
        out.ttfb = ms(process.hrtime.bigint() - t0);
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (c) => {
          if (body.length < 4096) body += c;
        });
        res.on("end", () => {
          const m = /(?:^|\n)colo=([A-Z]{3})/.exec(body);
          if (m) out.colo = m[1];
          finish();
        });
      },
    );

    req.on("socket", (s) => {
      s.on("connect", () => {
        out.tcp = ms(process.hrtime.bigint() - t0);
      });
      s.on("secureConnect", () => {
        out.tls = ms(process.hrtime.bigint() - t0);
      });
    });
    req.on("timeout", () => {
      out.error = "timeout";
      req.destroy();
    });
    req.on("error", (e) => {
      out.error = (e && e.code) || (e && e.message) || "error";
      finish();
    });
    req.end();
  });
}

function round(n) {
  return n == null ? null : Math.round(n);
}

function fmt(v) {
  return v == null ? "  -  " : `${String(round(v)).padStart(5)}ms`;
}

async function main() {
  const argv = process.argv.slice(2);
  const hostArg = argv.indexOf("--host");
  const host = hostArg >= 0 ? argv[hostArg + 1] : "opencode.ai";
  const json = argv.includes("--json");

  const fromDns = await resolveHost(host);
  const candidates = [...new Set([...fromDns, ...BUILTIN])].filter(isUsable);

  const results = [];
  for (const ip of candidates) {
    // 串行测量，避免互相抢带宽把数字打乱
    results.push(await measure(host, ip));
  }

  results.sort((a, b) => (a.ttfb == null ? Infinity : a.ttfb) - (b.ttfb == null ? Infinity : b.ttfb));

  const payload = {
    measuredAt: new Date().toISOString(),
    host,
    dns: fromDns,
    results: results.map((r) => ({
      ip: r.ip,
      colo: r.colo,
      tcp: round(r.tcp),
      tls: round(r.tls),
      ttfb: round(r.ttfb),
      status: r.status,
      error: r.error,
      current: fromDns.includes(r.ip),
    })),
    best: results.find((r) => r.ttfb != null && !r.error) || null,
  };

  try {
    fs.mkdirSync(RUNTIME_DIR, { recursive: true });
    fs.writeFileSync(path.join(RUNTIME_DIR, "probe.json"), JSON.stringify(payload, null, 2) + "\n");
  } catch {
    /* 写不进去不影响输出 */
  }

  if (json) {
    process.stdout.write(JSON.stringify(payload, null, 2) + "\n");
    return;
  }

  console.log(`目标 ${host}   DNS: ${fromDns.join(", ") || "(解析失败)"}\n`);
  console.log("边缘       TCP     TLS     首字节   colo  备注");
  console.log("─".repeat(58));
  for (const r of payload.results) {
    const note = r.error ? r.error : r.current ? "当前" : "";
    console.log(`${r.ip.padEnd(15)} ${fmt(r.tcp)}  ${fmt(r.tls)}  ${fmt(r.ttfb)}  ${(r.colo || "---").padEnd(4)} ${note}`);
  }
  const best = payload.best;
  const cur = results.find((r) => fromDns.includes(r.ip) && r.ttfb != null);
  if (best) {
    const gain = cur && cur.ttfb ? `${(cur.ttfb / best.ttfb).toFixed(2)}x` : "-";
    console.log(`\n最快: ${best.ip} (${best.colo || "?"}) 首字节 ${round(best.ttfb)}ms` + (cur ? `；当前 ${cur.ip} ${round(cur.ttfb)}ms，快 ${gain}` : ""));
  }
  console.log(`\n明细已写入 ${path.join(RUNTIME_DIR, "probe.json")}`);
}

main().catch((e) => {
  console.error("测速失败:", e && e.message);
  process.exit(1);
});
