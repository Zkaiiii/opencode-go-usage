// OpenCode Go 用量浮层 —— 主进程侧。
// 由 app.asar 的 out/main/index.js 头部一行 `import("file://.../loader.cjs")` 拉起。
// 职责：定时查询用量 → 注入/刷新渲染进程里的胶囊组件。不启动网络服务、不改任何业务逻辑。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const RUNTIME = __dirname;
const CONFIG_PATH = path.join(RUNTIME, "config.json");
const RENDERER_PATH = path.join(RUNTIME, "renderer.js");
const LIB_PATH = path.join(RUNTIME, "usage-lib.mjs");
const { readOpencodeModels } = require("./models.cjs");
const LOG_PATH = path.join(RUNTIME, "overlay.log");

const TAG = "[opencode-go-usage]";
const DEFAULTS = { enabled: true, refreshMinutes: 5, timeoutMs: 10000, apiKey: "", authFile: "", modelMatches: [], edgeIp: {} };

function log(...args) {
  const line = `${new Date().toISOString()} ${args.join(" ")}`;
  try {
    fs.appendFileSync(LOG_PATH, line + "\n");
  } catch {
    /* 日志写不进去不影响功能 */
  }
}

function readConfig() {
  try {
    return { ...DEFAULTS, ...JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) };
  } catch {
    return { ...DEFAULTS };
  }
}

let libPromise = null;
function loadLib() {
  if (!libPromise) libPromise = import(pathToFileURL(LIB_PATH).href);
  return libPromise;
}

// 最近一次结果，新窗口加载时立刻补一帧，避免空白等待
let lastPayload = null;

function buildPayload(result, cfg) {
  return {
    ok: true,
    fetchedAt: result.fetchedAt,
    credential: result.credentialMasked,
    models: readOpencodeModels(cfg).models,
    windows: result.windows.map((w) => ({
      key: w.key,
      label: w.label,
      narrow: w.narrowLabel,
      percent: w.percent,
      remaining: w.remaining,
      status: w.status,
      resetsAt: w.resetsAt,
    })),
  };
}

async function fetchOnce(cfg) {
  const env = { ...process.env };
  if (cfg.apiKey) env.OPENCODE_GO_USAGE_API_KEY = String(cfg.apiKey);
  if (cfg.authFile) env.OPENCODE_GO_USAGE_AUTH_FILE = String(cfg.authFile);
  const { queryUsage } = await loadLib();
  // 标记「这次解析来自插件自己的用量查询」，dns-trace 据此把模型请求区分开
  globalThis.__OCG_OWN_DNS__ = true;
  let result;
  try {
    result = await queryUsage({ env, timeoutMs: Number(cfg.timeoutMs) || DEFAULTS.timeoutMs });
  } finally {
    globalThis.__OCG_OWN_DNS__ = false;
  }
  return buildPayload(result, cfg);
}

function errorPayload(e, cfg) {
  return {
    ok: false,
    fetchedAt: new Date().toISOString(),
    code: e && e.code ? e.code : "unexpected_error",
    message: e && e.message ? String(e.message) : String(e),
    hint: e && e.hint ? String(e.hint) : "",
    models: readOpencodeModels(cfg || {}).models,
  };
}

let electron = null;
try {
  electron = require("electron");
} catch (e) {
  log("无法加载 electron 模块，浮层退出", String(e && e.message));
}

if (electron && typeof electron === "object" && electron.app) {
  const { app, BrowserWindow } = electron;
  const windows = new Set();

  function pushTo(wc) {
    if (!wc || wc.isDestroyed() || !lastPayload) return;
    const js = `window.__ocgPush && window.__ocgPush(${JSON.stringify(lastPayload)})`;
    wc.executeJavaScript(js, true).catch(() => {});
  }

  function injectInto(wc) {
    if (!wc || wc.isDestroyed()) return;
    let src;
    try {
      src = fs.readFileSync(RENDERER_PATH, "utf8");
    } catch (e) {
      log("读取 renderer.js 失败", String(e && e.message));
      return;
    }
    wc.executeJavaScript(src, true)
      .then(() => pushTo(wc))
      .catch((e) => log("注入渲染进程失败", String(e && e.message)));
  }

  function attach(win) {
    if (!win || windows.has(win)) return;
    windows.add(win);
    const wc = win.webContents;
    // SPA 只触发一次 did-finish-load；后续 DOM 重建由 renderer.js 自己的 MutationObserver 兜底
    wc.on("did-finish-load", () => injectInto(wc));
    wc.on("destroyed", () => windows.delete(win));
    if (!wc.isLoading()) injectInto(wc);
  }

  app.on("browser-window-created", (_event, win) => attach(win));
  app.whenReady().then(() => {
    for (const win of BrowserWindow.getAllWindows()) attach(win);
  });

  async function refresh() {
    const cfg = readConfig();
    if (cfg.enabled === false) return;
    try {
      lastPayload = await fetchOnce(cfg);
    } catch (e) {
      lastPayload = errorPayload(e, cfg);
      log(`查询失败 [${lastPayload.code}] ${lastPayload.message}`);
    }
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) pushTo(win.webContents);
    }
  }

  const cfg = readConfig();
  installEdgeTrace(cfg);
  const intervalMs = Math.max(60_000, (Number(cfg.refreshMinutes) || DEFAULTS.refreshMinutes) * 60_000);
  refresh();
  setInterval(refresh, intervalMs).unref?.();
  log(`已启动，刷新间隔 ${Math.round(intervalMs / 60000)} 分钟`);
}

/**
 * DNS 观测 / 边缘 IP 固定（默认只观测，不改解析）。
 * 观测结果写到运行时的 dns-trace.log，用来确认模型请求是否走主进程的 DNS 解析。
 */
function installEdgeTrace(cfg) {
  const edge = cfg.edgeIp || {};
  if (edge.trace === false) {
    log("dns-trace 已按配置关闭");
    return;
  }
  try {
    const { createDnsTrace } = require("./dns-trace.cjs");
    const trace = createDnsTrace({
      dnsLike: require("node:dns"),
      logPath: path.join(RUNTIME, "dns-trace.log"),
      host: edge.host || "opencode.ai",
      enabled: !!edge.enabled,
      pin: edge.pin || "",
    });
    trace.install();
    log(`dns-trace 已安装（enabled=${trace.enabled}${trace.enabled ? ` pin=${trace.pinIp}` : ""}）`);
  } catch (e) {
    log("dns-trace 安装失败", String(e && e.message));
  }
}
