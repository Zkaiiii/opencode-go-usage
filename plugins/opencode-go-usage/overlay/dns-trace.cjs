// DNS 解析观测 / 边缘 IP 固定。
//
// 两步走里的第一步：只观测，不改行为。挂一层 dns.lookup 的旁路日志，
// 用来回答一个关键问题——ZCode 的模型请求到底走不走主进程的 DNS 解析。
// 只有把 edgeIp.enabled 打开、且 edgeIp.pin 填了合法 IPv4 时，才会真正接管解析。
//
// 之所以在进程内劫持而不是写 hosts：不影响系统里其它程序、不需要管理员权限、卸载即还原。
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const MAX_LOG = 256 * 1024;

function isIPv4(s) {
  return IPV4.test(String(s || "")) && String(s).split(".").every((n) => Number(n) <= 255);
}

/** 取调用栈前几帧（跳过本文件），用来判断请求来自哪个模块。 */
function callerOf(skipFile) {
  const prev = Error.stackTraceLimit;
  Error.stackTraceLimit = 30;
  const stack = new Error().stack || "";
  Error.stackTraceLimit = prev;
  const frames = [];
  for (const line of stack.split("\n").slice(1)) {
    const t = line.trim();
    if (!t.startsWith("at ")) continue;
    if (skipFile && t.includes(skipFile)) continue;
    frames.push(t.replace(/^at\s+/, ""));
    if (frames.length >= 3) break;
  }
  return frames.join(" <- ").slice(0, 300);
}

function rotate(logPath) {
  try {
    const st = fs.statSync(logPath);
    if (st.size < MAX_LOG) return;
    fs.renameSync(logPath, logPath + ".1");
  } catch {
    /* 首次写或轮转失败都无所谓 */
  }
}

/**
 * @param {object} opts
 * @param {object} opts.dnsLike   形如 { lookup, promises: { lookup } }，测试时可注入
 * @param {string} opts.logPath   日志文件
 * @param {string} [opts.host]    受管主机名（默认 opencode.ai）
 * @param {boolean} [opts.enabled] 是否真正接管解析（默认 false，只观测）
 * @param {string} [opts.pin]     接管的 IP
 */
function createDnsTrace(opts) {
  const dnsLike = opts.dnsLike;
  const logPath = opts.logPath;
  const host = String(opts.host || "opencode.ai").toLowerCase();
  const enabled = !!opts.enabled && isIPv4(opts.pin);
  const pinIp = enabled ? String(opts.pin) : "";
  const skipFile = __filename;

  const origLookup = dnsLike.lookup;
  const origPromise = dnsLike.promises && dnsLike.promises.lookup;
  let installed = false;
  const seen = new Map();

  function log(line) {
    try {
      rotate(logPath);
      fs.appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);
    } catch {
      /* 日志写不进去不影响请求 */
    }
  }

  function record(hostname, address, error, caller) {
    const key = `${hostname} -> ${address || "-"}`;
    const n = (seen.get(key) || 0) + 1;
    seen.set(key, n);
    // 同一结果记前 20 次，够看模式又不至于刷屏
    if (n > 20) return;
    // [own] 标记：这次解析来自插件自己的用量查询，不是模型请求
    const own = globalThis.__OCG_OWN_DNS__ ? "[own] " : "";
    log(`${own}${hostname} -> ${address || "-"}${error ? ` (${error})` : ""} #${n} | ${caller}`);
  }

  function patchedLookup(hostname, options, callback) {
    let opts = options;
    let cb = callback;
    if (typeof opts === "function") {
      cb = opts;
      opts = {};
    }
    const name = String(hostname || "");
    const managed = name.toLowerCase() === host;
    const caller = callerOf(skipFile);

    if (managed && enabled) {
      const family = typeof opts === "number" ? opts : Number((opts && opts.family) || 0);
      if (!family || family === 4) {
        const all = !!(opts && opts.all);
        record(name, pinIp, null, `pin | ${caller}`);
        process.nextTick(() => {
          try {
            if (all) cb(null, [{ address: pinIp, family: 4 }]);
            else cb(null, pinIp, 4);
          } catch {
            /* 调用方已返回 */
          }
        });
        return;
      }
    }

    return origLookup.call(dnsLike, hostname, opts, (err, address, family) => {
      const ip = typeof address === "object" && address ? address.map((a) => a.address).join(",") : address;
      record(name, err ? null : ip, err && err.code, caller);
      cb(err, address, family);
    });
  }

  function patchedPromise(hostname, options) {
    const name = String(hostname || "");
    const managed = name.toLowerCase() === host;
    const caller = callerOf(skipFile);

    if (managed && enabled) {
      const family = Number((options && options.family) || 0);
      if (!family || family === 4) {
        record(name, pinIp, null, `pin | ${caller}`);
        if (options && options.all) return Promise.resolve([{ address: pinIp, family: 4 }]);
        return Promise.resolve(pinIp);
      }
    }

    return origPromise.call(dnsLike.promises, hostname, options).then(
      (res) => {
        const ip = Array.isArray(res) ? res.map((a) => a.address).join(",") : res;
        record(name, ip, null, caller);
        return res;
      },
      (err) => {
        record(name, null, err && err.code, caller);
        throw err;
      },
    );
  }

  function install() {
    if (installed) return;
    dnsLike.lookup = patchedLookup;
    if (dnsLike.promises && origPromise) dnsLike.promises.lookup = patchedPromise;
    installed = true;
    log(
      `# dns-trace 已安装 pid=${process.pid} host=${host} ` +
        `enabled=${enabled}${enabled ? ` pin=${pinIp}` : ""} node=${process.versions.node}`,
    );
  }

  function uninstall() {
    if (!installed) return;
    dnsLike.lookup = origLookup;
    if (dnsLike.promises && origPromise) dnsLike.promises.lookup = origPromise;
    installed = false;
    log("# dns-trace 已卸载");
  }

  return { install, uninstall, logPath, host, enabled, pinIp, isIPv4 };
}

module.exports = { createDnsTrace, isIPv4 };
