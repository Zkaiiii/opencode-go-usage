#!/usr/bin/env node
// 把 OpenCode Go 用量胶囊注入 ZCode 桌面端（修改 app.asar 的 out/main/index.js 头部一行）。
//
//   node overlay-install.mjs status            查看当前状态
//   node overlay-install.mjs install           复制运行时 + 注入（需完全退出 ZCode 才会替换生效）
//   node overlay-install.mjs finalize          上一次被占用时，退出 ZCode 后补完替换
//   node overlay-install.mjs remove            移除注入
//   node overlay-install.mjs watch             后台等待 ZCode 退出后自动完成挂起的替换
//
// 做法：只改 asar 里的一个文件（out/main/index.js），在文件头加一行动态 import 指向运行时目录的
// loader.cjs；其余文件流式原样拷贝，并重算被改文件的分块完整性哈希。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawn, execFileSync } from "node:child_process";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, "..");
const RUNTIME_DIR =
  process.env.OCG_RUNTIME_DIR || path.join(os.homedir(), ".zcode", "opencode-go-usage-overlay");
const ENTRY = "out/main/index.js";

const ALIGN = 4;
const BLOCK = 4 * 1024 * 1024;

// 注入行必须与 INJECT_RE 的形态一致（压缩写法），否则幂等/移除会失效
const INJECT_LINE =
  `\n;import(${JSON.stringify(pathToFileURL(path.join(RUNTIME_DIR, "loader.cjs")).href)})` +
  `.then(()=>null,e=>console.error("[opencode-go-usage] load failed",e));`;

// 匹配本插件的注入行（不限运行时路径，便于目录迁移后仍能幂等/移除）
const INJECT_RE = new RegExp(
  String.raw`\n;import\("(?:[^"\\]|\\.)*"\)\.then\(\(\)=>null,e=>console\.error\("\[opencode-go-usage\] load failed",e\)\);`,
);

function say(msg) {
  process.stdout.write(msg + "\n");
}

function die(msg) {
  process.stderr.write(msg + "\n");
  process.exit(1);
}

// ---------- asar 读 ----------

function readHeader(fd) {
  const head = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 16, 0);
  const a = head.readUInt32LE(0);
  const b = head.readUInt32LE(4);
  const c = head.readUInt32LE(8);
  const d = head.readUInt32LE(12);
  if (a !== 4) throw new Error(`不是 asar 文件（pickle 前缀 ${a}）`);
  const buf = Buffer.alloc(d);
  fs.readSync(fd, buf, 0, d, 16);
  return { header: JSON.parse(buf.toString("utf8")), base: 8 + b, sizes: { b, c, d } };
}

function walkFiles(node, prefix = "", out = new Map()) {
  for (const [name, child] of Object.entries(node.files || {})) {
    const p = `${prefix}/${name}`;
    if (child.files) walkFiles(child, p, out);
    else out.set(p, child);
  }
  return out;
}

function integrityOf(data) {
  const blocks = [];
  for (let i = 0; i < data.length; i += BLOCK) {
    blocks.push(crypto.createHash("sha256").update(data.subarray(i, i + BLOCK)).digest("hex"));
  }
  return { algorithm: "SHA256", hash: crypto.createHash("sha256").update(data).digest("hex"), blockSize: BLOCK, blocks };
}

// ---------- asar 写 ----------

function repack(asarPath, modify, dstPath) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const { header, base } = readHeader(fd);
    const clone = JSON.parse(JSON.stringify(header));
    const files = walkFiles(clone);
    for (const p of modify.keys()) {
      if (!files.has(p)) throw new Error(`asar 里没有 ${p}`);
    }

    const out = fs.openSync(dstPath, "w");
    try {
      // 先把 header 和数据区算好偏移，但 header 大小依赖偏移无关，可先遍历一遍
      let offset = 0;
      const order = [];
      for (const [p, node] of files) {
        if (node.unpacked) {
          node.offset = "0";
          continue;
        }
        const data = modify.has(p) ? modify.get(p) : null;
        // 原偏移必须在被覆盖前抓取，否则未改动的文件会从错误位置拷贝
        const origOffset = Number(node.offset);
        const size = data ? data.length : node.size;
        if (data) {
          node.size = data.length;
          node.integrity = integrityOf(data);
        }
        node.offset = String(offset);
        order.push({ origOffset, size, data });
        offset += size;
      }

      const headerBytes = Buffer.from(JSON.stringify(clone), "utf8");
      const d = headerBytes.length;
      const c = Math.ceil((d + 4) / ALIGN) * ALIGN;
      const bTotal = c + 4;
      const head = Buffer.alloc(16);
      head.writeUInt32LE(4, 0);
      head.writeUInt32LE(bTotal, 4);
      head.writeUInt32LE(c, 8);
      head.writeUInt32LE(d, 12);
      fs.writeSync(out, head);
      fs.writeSync(out, headerBytes);
      fs.writeSync(out, Buffer.alloc(c - d - 4));

      const pool = Buffer.alloc(BLOCK);
      for (const { origOffset, size, data } of order) {
        if (data) {
          fs.writeSync(out, data);
          continue;
        }
        let left = size;
        let pos = base + origOffset;
        while (left > 0) {
          const n = Math.min(left, pool.length);
          fs.readSync(fd, pool, 0, n, pos);
          fs.writeSync(out, pool, 0, n);
          pos += n;
          left -= n;
        }
      }
    } finally {
      fs.closeSync(out);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function entryOf(asarPath) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const { header, base } = readHeader(fd);
    const files = walkFiles(header);
    const node = files.get("/" + ENTRY);
    if (!node) throw new Error(`asar 里没有入口 /${ENTRY}`);
    const buf = Buffer.alloc(node.size);
    fs.readSync(fd, buf, 0, node.size, base + Number(node.offset));
    return buf;
  } finally {
    fs.closeSync(fd);
  }
}

// ---------- 目标定位 ----------

function detectAsar(explicit) {
  if (explicit) return path.resolve(explicit);
  if (process.env.ZCODE_ASAR) return path.resolve(process.env.ZCODE_ASAR);

  const cfg = readRuntimeConfig();
  if (cfg.asarPath && fs.existsSync(cfg.asarPath)) return cfg.asarPath;

  const home = os.homedir();
  const candidates = [];
  const push = (p) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };

  if (process.platform === "win32") {
    const localAppData = process.env.LOCALAPPDATA || "";
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const programFilesX86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
    if (localAppData) push(path.join(localAppData, "Programs", "ZCode", "resources", "app.asar"));
    push(path.join(programFiles, "ZCode", "resources", "app.asar"));
    push(path.join(programFilesX86, "ZCode", "resources", "app.asar"));
    push("D:\\ZCode\\resources\\app.asar");
    push("E:\\ZCode\\resources\\app.asar");
  } else if (process.platform === "darwin") {
    push("/Applications/ZCode.app/Contents/Resources/app.asar");
    push(path.join(home, "Applications", "ZCode.app", "Contents", "Resources", "app.asar"));
  } else {
    push("/opt/ZCode/resources/app.asar");
    push("/usr/lib/zcode/resources/app.asar");
    push(path.join(home, ".local", "share", "ZCode", "resources", "app.asar"));
  }

  for (const p of candidates) if (fs.existsSync(p)) return p;

  // 兜底：从正在运行的 ZCode 进程反推安装目录（Windows）
  const fromProcess = asarFromRunningProcess();
  if (fromProcess) return fromProcess;

  die(
    [
      "找不到 ZCode 的 app.asar。",
      "请用 --asar <完整路径> 指定，例如：",
      '  node overlay-install.mjs install --asar "D:\\\\ZCode\\\\resources\\\\app.asar"',
      "也可以设置环境变量 ZCODE_ASAR。",
    ].join("\n"),
  );
}

function asarFromRunningProcess() {
  if (process.platform !== "win32") return null;
  try {
    const out = execFileSync(
      "powershell",
      ["-NoProfile", "-Command", "(Get-Process ZCode -ErrorAction SilentlyContinue | Select-Object -First 1).Path"],
      { encoding: "utf8", timeout: 8000 },
    ).trim();
    if (!out) return null;
    const candidate = path.join(path.dirname(out), "resources", "app.asar");
    return fs.existsSync(candidate) ? candidate : null;
  } catch {
    return null;
  }
}

// ---------- 运行时复制 ----------

function readRuntimeConfig() {
  try {
    return JSON.parse(fs.readFileSync(path.join(RUNTIME_DIR, "config.json"), "utf8"));
  } catch {
    return {};
  }
}

function writeRuntimeConfig(patch) {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const next = { ...readRuntimeConfig(), ...patch };
  fs.writeFileSync(path.join(RUNTIME_DIR, "config.json"), JSON.stringify(next, null, 2) + "\n");
}

function syncRuntime() {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  const copies = [
    [path.join(PLUGIN_ROOT, "overlay", "loader.cjs"), "loader.cjs"],
    [path.join(PLUGIN_ROOT, "overlay", "renderer.js"), "renderer.js"],
    [path.join(PLUGIN_ROOT, "overlay", "models.cjs"), "models.cjs"],
    [path.join(PLUGIN_ROOT, "overlay", "dns-trace.cjs"), "dns-trace.cjs"],
    [path.join(PLUGIN_ROOT, "scripts", "lib", "opencode-usage.mjs"), "usage-lib.mjs"],
    // 安装器自身也放一份：计划任务的收尾命令引用这个稳定路径，插件升级/换目录都不受影响
    [fileURLToPath(import.meta.url), "overlay-install.mjs"],
  ];
  for (const [src, name] of copies) {
    if (!fs.existsSync(src)) die(`缺少源文件 ${src}`);
    fs.copyFileSync(src, path.join(RUNTIME_DIR, name));
  }
  const cfgPath = path.join(RUNTIME_DIR, "config.json");
  if (!fs.existsSync(cfgPath)) {
    fs.writeFileSync(
      cfgPath,
      JSON.stringify(
        { enabled: true, refreshMinutes: 5, timeoutMs: 10000, apiKey: "", authFile: "", autoRepair: true, modelMatches: [], edgeIp: { trace: true, enabled: false, pin: "" } },
        null,
        2,
      ) + "\n",
    );
  }
  return RUNTIME_DIR;
}

// ---------- 替换 / 挂起 ----------

function swap(tmp, asar) {
  try {
    fs.renameSync(tmp, asar);
    return { ok: true };
  } catch (e) {
    if (e.code === "EPERM" || e.code === "EBUSY" || e.code === "EACCES") return { ok: false, error: e };
    throw e;
  }
}

function spawnWatcher(asar, args) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "watch", "--asar", asar, ...args], {
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
}

// ZCode 退出时会把它的子进程一起带走，detached 也不行；计划任务跑在 Task Scheduler 服务下，
// 不受影响，所以挂起替换交给它完成。
const TASK_NAME = "ZCodeOpenCodeGoUsageOverlay";

function writeFinalizeCmd(asar) {
  // 两层结构：
  //   finalize.cmd      —— 计划任务的动作，只负责用 `start` 拉起一个「独立控制台」的进程后立刻退出
  //   finalize-run.cmd  —— 真正干活的命令行
  // 之所以要独立控制台：ZCode 退出时会给它所在的控制台发 CTRL_C，同控制台的进程会被一起终止，
  // 而那一刻正是 app.asar 解锁的瞬间（实测日志里留下 ^C）。`start` 会为控制台程序新建控制台，
  // 从此不受 ZCode 影响。node 侧另外还忽略了 SIGINT/SIGBREAK 作为第二道保险。
  //
  // 另外：cmd 的 >> 重定向会占住日志文件的写权限，node 自己就写不进去了。所以 cmd 的标准输出
  // 单独走 finalize.out.log，install.log 由 node 独占。
  const runPath = path.join(RUNTIME_DIR, "finalize-run.cmd");
  const cmdPath = path.join(RUNTIME_DIR, "finalize.cmd");
  const outPath = path.join(RUNTIME_DIR, "finalize.out.log");
  const installer = path.join(RUNTIME_DIR, "overlay-install.mjs");

  fs.writeFileSync(
    runPath,
    [
      "@echo off",
      `"${process.execPath}" "${installer}" finalize --asar "${asar}" --retry 43200 --task ${TASK_NAME} >> "${outPath}" 2>&1`,
    ].join("\r\n") + "\r\n",
  );
  fs.writeFileSync(
    cmdPath,
    ["@echo off", `start "OCG finalize" /min "${runPath}"`].join("\r\n") + "\r\n",
  );
  return cmdPath;
}

function runSchtasks(args) {
  try {
    return execFileSync("schtasks", args, { encoding: "utf8" });
  } catch (e) {
    return `ERROR ${e.status || ""} ${(e.stdout || "") + (e.stderr || "")}`.trim();
  }
}

function registerFinalizeTask(asar) {
  // 测试用开关：不真的去建系统计划任务
  if (process.env.OCG_NO_SCHTASKS) return { ok: false, detail: "OCG_NO_SCHTASKS=1（已禁用计划任务）" };
  const cmdPath = writeFinalizeCmd(asar);
  const created = runSchtasks(["/create", "/tn", TASK_NAME, "/tr", cmdPath, "/sc", "once", "/st", "23:59", "/f"]);
  if (created.startsWith("ERROR")) return { ok: false, detail: created };
  const ran = runSchtasks(["/run", "/tn", TASK_NAME]);
  if (ran.startsWith("ERROR")) return { ok: false, detail: ran };
  return { ok: true };
}

function removeFinalizeTask() {
  runSchtasks(["/delete", "/tn", TASK_NAME, "/f"]);
}

// ---------- 命令 ----------

function status(asar) {
  const tmp = asar + ".ocg.tmp";
  const cfg = readRuntimeConfig();
  let injected = false;
  try {
    injected = INJECT_RE.test(entryOf(asar).toString("utf8"));
  } catch (e) {
    say(`读取 asar 入口失败：${e.message}`);
  }
  say(`运行时目录: ${RUNTIME_DIR}${fs.existsSync(RUNTIME_DIR) ? "" : "（不存在）"}`);
  say(`asar:       ${asar}`);
  say(`注入状态:   ${injected ? "已注入" : "未注入"}`);
  say(`挂起替换:   ${fs.existsSync(tmp) ? "有（已交给计划任务，退出 ZCode 后自动完成）" : "无"}`);
  say(`刷新间隔:   ${cfg.refreshMinutes ?? 5} 分钟`);
  return injected;
}

function install(asar) {
  const runtime = syncRuntime();
  writeRuntimeConfig({ asarPath: asar });
  const entry = entryOf(asar).toString("utf8");
  const stripped = entry.replace(INJECT_RE, "");
  const next = Buffer.from(INJECT_LINE + stripped, "utf8");

  const tmp = asar + ".ocg.tmp";
  say(`重打包中（${(fs.statSync(asar).size / 1024 / 1024).toFixed(0)} MB，约十几秒）…`);
  repack(asar, new Map([["/" + ENTRY, next]]), tmp);

  // 自检：header 可解析、文件数一致、注入行存在
  const origCount = (() => {
    const fd = fs.openSync(asar, "r");
    try {
      return walkFiles(readHeader(fd).header).size;
    } finally {
      fs.closeSync(fd);
    }
  })();
  const fd = fs.openSync(tmp, "r");
  let newCount = 0;
  try {
    newCount = walkFiles(readHeader(fd).header).size;
  } finally {
    fs.closeSync(fd);
  }
  if (newCount !== origCount) die(`自检失败：文件数 ${origCount} → ${newCount}`);
  if (!INJECT_RE.test(entryOf(tmp).toString("utf8"))) die("自检失败：临时 asar 里没有注入行");
  say(`自检通过：文件数 ${newCount}，注入行正确`);

  const r = swap(tmp, asar);
  if (r.ok) {
    say(`已注入：${asar}`);
    say(`运行时：${runtime}`);
    say("完全退出 ZCode 并重新打开后生效（只关窗口无效）。");
    return;
  }
  say(`ZCode 正在运行，无法替换 app.asar（${r.error.code}）。`);
  say(`已挂起的临时文件：${tmp}`);
  const task = registerFinalizeTask(asar);
  if (task.ok) {
    say(`已注册计划任务 ${TASK_NAME} 并立即触发：完全退出 ZCode 后它会自动完成替换。`);
    say("然后重新打开 ZCode 即可（日志：运行时目录下的 install.log）。");
  } else {
    spawnWatcher(asar, ["--expect", "install"]);
    say("计划任务注册失败，已改用后台监听兜底：完全退出 ZCode 后自动替换。");
    say(`若都没生效，退出 ZCode 后手动运行: node "${fileURLToPath(import.meta.url)}" finalize --asar "${asar}"`);
    if (task.detail) say(`（计划任务错误：${task.detail.split("\n")[0]}）`);
  }
}

function finalize(asar, { retrySeconds = 0, task = "" } = {}) {
  const tmp = asar + ".ocg.tmp";
  const logPath = path.join(RUNTIME_DIR, "install.log");
  const stamp = (msg) => {
    try {
      fs.appendFileSync(logPath, `${new Date().toISOString()} ${msg}\n`);
    } catch {
      /* 日志写不进去不影响替换 */
    }
  };

  if (!fs.existsSync(tmp)) {
    stamp("没有挂起的替换，收尾结束");
    if (task) removeFinalizeTask();
    return;
  }

  // 关键：ZCode 退出时会关闭控制台，控制台中断信号会顺手杀掉本进程，
  // 而那一刻正是文件解锁的瞬间。忽略 SIGINT/SIGBREAK 才能等到替换成功。
  const ignore = () => stamp("收到中断信号，忽略并继续等待");
  process.on("SIGINT", ignore);
  process.on("SIGBREAK", ignore);
  process.on("SIGHUP", ignore);

  const deadline = Date.now() + retrySeconds * 1000;
  let lastCode = "";
  let attempts = 0;
  stamp(`开始等待替换（最长 ${retrySeconds || 0} 秒）`);

  for (;;) {
    const r = swap(tmp, asar);
    if (r.ok) {
      stamp(`替换完成：${asar}（第 ${attempts + 1} 次尝试）`);
      say(`替换完成：${asar}`);
      say("重新打开 ZCode 后生效。");
      if (task) removeFinalizeTask();
      return;
    }
    attempts += 1;
    if (r.error.code !== lastCode) {
      lastCode = r.error.code;
      stamp(`替换失败 ${lastCode}，继续重试`);
    }
    if (attempts % 15 === 0) stamp(`仍在等待（第 ${attempts} 次）`);
    if (Date.now() >= deadline) {
      stamp(`等待超时（${lastCode}）：ZCode 可能没有完全退出`);
      say(`替换仍失败（${r.error.code}）：请确认 ZCode 已完全退出后重试。`);
      if (task) removeFinalizeTask();
      process.exitCode = 1;
      return;
    }
    // Windows 没有 sleep 命令，用 Atomics.wait 同步等待
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  }
}

function removeInjection(asar) {
  const entry = entryOf(asar).toString("utf8");
  if (!INJECT_RE.test(entry)) {
    say("当前 asar 没有本插件的注入行，无需移除。");
    return;
  }
  const tmp = asar + ".ocg.tmp";
  const next = Buffer.from(entry.replace(INJECT_RE, ""), "utf8");
  say("重打包中…");
  repack(asar, new Map([["/" + ENTRY, next]]), tmp);
  if (!INJECT_RE.test(entryOf(tmp).toString("utf8"))) say("自检通过：注入行已移除");
  const r = swap(tmp, asar);
  if (r.ok) {
    say("已移除注入。完全退出 ZCode 并重开生效。");
  } else {
    say(`ZCode 正在运行，改动已挂起（${r.error.code}）。`);
    const task = registerFinalizeTask(asar);
    if (task.ok) say(`已注册计划任务 ${TASK_NAME}：完全退出 ZCode 后会自动完成移除。`);
    else {
      spawnWatcher(asar, ["--expect", "remove"]);
      say("计划任务注册失败，已改用后台监听兜底。");
    }
  }
}

function watch(asar) {
  const tmp = asar + ".ocg.tmp";
  const logPath = path.join(RUNTIME_DIR, "install.log");
  const started = Date.now();
  const timeoutMs = 60 * 60 * 1000;
  const tick = () => {
    if (!fs.existsSync(tmp)) return;
    const r = swap(tmp, asar);
    if (r.ok) {
      try {
        fs.appendFileSync(logPath, `${new Date().toISOString()} 替换完成 ${asar}\n`);
      } catch {
        /* ignore */
      }
      process.exit(0);
    }
    if (Date.now() - started > timeoutMs) {
      try {
        fs.appendFileSync(logPath, `${new Date().toISOString()} 等待超时，放弃替换\n`);
      } catch {
        /* ignore */
      }
      process.exit(1);
    }
    setTimeout(tick, 2000);
  };
  setTimeout(tick, 2000);
}

// 只把已有的挂起替换重新排队（不重打包）：上一次收尾被杀掉后用它补一枪
function arm(asar) {
  const tmp = asar + ".ocg.tmp";
  if (!fs.existsSync(tmp)) {
    say("没有挂起的替换，无需排队。");
    return;
  }
  if (INJECT_RE.test(entryOf(asar).toString("utf8"))) {
    say("asar 已经是注入状态，清理挂起的临时文件即可。");
    return;
  }
  const t = registerFinalizeTask(asar);
  say(t.ok ? `已重新挂起计划任务 ${TASK_NAME}，退出 ZCode 后自动完成替换。` : `计划任务注册失败：${t.detail}`);
  if (!t.ok) process.exitCode = 1;
}

// 只刷新运行时文件，不动 asar（改 loader/renderer/取数逻辑后用它，省掉一次 400MB 重打包）
function syncOnly() {
  const runtime = syncRuntime();
  say(`运行时已同步：${runtime}`);
  say("已注入的 ZCode 下次启动时生效；无需重打包 app.asar。");
}

// ---------- 入口 ----------

const argv = process.argv.slice(2);
const cmd = argv[0];
const asarIdx = argv.indexOf("--asar");
const asar = detectAsar(asarIdx >= 0 ? argv[asarIdx + 1] : undefined);
const retryIdx = argv.indexOf("--retry");
const retrySeconds = retryIdx >= 0 ? Number(argv[retryIdx + 1]) || 0 : 0;
const taskIdx = argv.indexOf("--task");
const taskName = taskIdx >= 0 ? argv[taskIdx + 1] || "" : "";

switch (cmd) {
  case "status":
    status(asar);
    break;
  case "install":
    install(asar);
    break;
  case "finalize":
    finalize(asar, { retrySeconds, task: taskName });
    break;
  case "remove":
    removeInjection(asar);
    break;
  case "watch":
    watch(asar);
    break;
  case "sync":
    syncOnly();
    break;
  case "arm":
    arm(asar);
    break;
  default:
    say(`用法: node overlay-install.mjs <status|install|finalize|remove|sync|watch> [--asar <app.asar>]`);
    process.exit(cmd ? 1 : 0);
}
