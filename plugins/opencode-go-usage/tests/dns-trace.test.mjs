// DNS 旁路观测 / 固定测试：全部用注入的假 dns，不打网络、不碰真实解析。
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createDnsTrace, isIPv4 } = require("../overlay/dns-trace.cjs");

const HOST = "opencode.ai";

function fakeDns() {
  const calls = [];
  const dnsLike = {
    lookup(hostname, options, cb) {
      if (typeof options === "function") {
        cb = options;
        options = {};
      }
      calls.push(hostname);
      cb(null, "1.2.3.4", 4);
    },
    promises: {
      lookup: async (hostname) => {
        calls.push(hostname);
        return "1.2.3.4";
      },
    },
  };
  return { dnsLike, calls };
}

function logPathOf() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ocg-dns-"));
  return path.join(dir, "dns-trace.log");
}

function callLookup(dnsLike, hostname) {
  return new Promise((resolve) => {
    dnsLike.lookup(hostname, {}, (err, address, family) => resolve({ err, address, family }));
  });
}

test("默认只观测：仍走真实解析，但写入日志", async () => {
  const { dnsLike, calls } = fakeDns();
  const logPath = logPathOf();
  const trace = createDnsTrace({ dnsLike, logPath, host: HOST });
  trace.install();

  const r = await callLookup(dnsLike, HOST);
  assert.equal(r.address, "1.2.3.4");
  assert.deepEqual(calls, [HOST]);

  const log = fs.readFileSync(logPath, "utf8");
  assert.match(log, /dns-trace 已安装/);
  assert.match(log, new RegExp(`${HOST} -> 1\\.2\\.3\\.4`));
});

test("开启固定后：目标域名直接返回 pin，不再走真实解析", async () => {
  const { dnsLike, calls } = fakeDns();
  const trace = createDnsTrace({ dnsLike, logPath: logPathOf(), host: HOST, enabled: true, pin: "172.64.155.209" });
  trace.install();

  const r = await callLookup(dnsLike, HOST);
  assert.equal(r.address, "172.64.155.209");
  assert.equal(r.family, 4);
  assert.deepEqual(calls, [], "不应再调用真实解析");
});

test("固定只对受管域名生效，其它域名照常解析", async () => {
  const { dnsLike, calls } = fakeDns();
  const trace = createDnsTrace({ dnsLike, logPath: logPathOf(), host: HOST, enabled: true, pin: "172.64.155.209" });
  trace.install();

  const r = await callLookup(dnsLike, "example.com");
  assert.equal(r.address, "1.2.3.4");
  assert.deepEqual(calls, ["example.com"]);
});

test("非法 pin 不生效（退回观测模式）", async () => {
  const { dnsLike, calls } = fakeDns();
  const trace = createDnsTrace({ dnsLike, logPath: logPathOf(), host: HOST, enabled: true, pin: "not-an-ip" });
  trace.install();

  const r = await callLookup(dnsLike, HOST);
  assert.equal(r.address, "1.2.3.4");
  assert.equal(trace.enabled, false);
  assert.deepEqual(calls, [HOST]);
});

test("请求 IPv6 时不接管（只 pin IPv4）", async () => {
  const { dnsLike, calls } = fakeDns();
  const trace = createDnsTrace({ dnsLike, logPath: logPathOf(), host: HOST, enabled: true, pin: "172.64.155.209" });
  trace.install();

  await new Promise((resolve) => dnsLike.lookup(HOST, { family: 6 }, () => resolve()));
  assert.deepEqual(calls, [HOST], "family=6 应走真实解析");
});

test("promises.lookup 同样被接管，卸载后还原", async () => {
  const { dnsLike } = fakeDns();
  const original = dnsLike.promises.lookup;
  const trace = createDnsTrace({ dnsLike, logPath: logPathOf(), host: HOST, enabled: true, pin: "172.64.155.209" });
  trace.install();

  assert.equal(await dnsLike.promises.lookup(HOST), "172.64.155.209");
  trace.uninstall();
  assert.equal(await dnsLike.promises.lookup(HOST), "1.2.3.4");
  assert.equal(dnsLike.promises.lookup, original);
});

test("重复 install 不叠加，uninstall 幂等", () => {
  const { dnsLike } = fakeDns();
  const original = dnsLike.lookup;
  const trace = createDnsTrace({ dnsLike, logPath: logPathOf(), host: HOST });
  trace.install();
  const patched = dnsLike.lookup;
  trace.install();
  assert.equal(dnsLike.lookup, patched, "重复安装应保持同一个补丁函数");
  trace.uninstall();
  trace.uninstall();
  assert.equal(dnsLike.lookup, original);
});

test("isIPv4 边界", () => {
  assert.equal(isIPv4("1.2.3.4"), true);
  assert.equal(isIPv4("256.2.3.4"), false);
  assert.equal(isIPv4("1.2.3"), false);
  assert.equal(isIPv4(""), false);
  assert.equal(isIPv4("::1"), false);
});
