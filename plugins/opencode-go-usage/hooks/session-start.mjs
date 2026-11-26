#!/usr/bin/env node
// SessionStart hook：ZCode 升级会覆盖 app.asar，这里在每次会话启动时检查一次，
// 发现注入行不见了就自动重新注入（交给计划任务在你退出后完成替换）。
// 原则：绝不抛异常、绝不阻塞会话太久、任何情况都输出合法 JSON。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNTIME_DIR = process.env.OCG_RUNTIME_DIR || path.join(os.homedir(), ".zcode", "opencode-go-usage-overlay");
const INSTALLER = path.join(PLUGIN_ROOT, "tools", "overlay-install.mjs");
const DISABLED_MARK = path.join(RUNTIME_DIR, ".disabled");
const INJECT_MARK = "opencode-go-usage";

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function readStdin() {
  try {
    // 协议要求消费 stdin，但不使用内容；没有 EOF 时不能挂起
    const fd = 0;
    const buf = Buffer.alloc(65536);
    try {
      fs.readSync(fd, buf, 0, buf.length, null);
    } catch {
      /* 没有可读内容就算了 */
    }
  } catch {
    /* ignore */
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function asarPathFromConfig() {
  const cfg = readJson(path.join(RUNTIME_DIR, "config.json"));
  if (cfg && typeof cfg.asarPath === "string" && fs.existsSync(cfg.asarPath)) return cfg.asarPath;
  return null;
}

function main() {
  readStdin();

  // 没装过浮层就不插手（用户可能只想要 MCP 工具）
  if (!fs.existsSync(RUNTIME_DIR) || !fs.existsSync(path.join(RUNTIME_DIR, "loader.cjs"))) {
    return emit({ suppressOutput: true });
  }
  if (fs.existsSync(DISABLED_MARK)) return emit({ suppressOutput: true });

  const cfg = readJson(path.join(RUNTIME_DIR, "config.json"));
  if (cfg && cfg.autoRepair === false) return emit({ suppressOutput: true });

  const asar = asarPathFromConfig();
  if (!asar) return emit({ suppressOutput: true });

  // 已有挂起的替换（上一次收尾没跑完）：重新排队，不重复重打包
  const tmp = asar + ".ocg.tmp";
  if (fs.existsSync(tmp) && fs.statSync(tmp).mtimeMs >= fs.statSync(asar).mtimeMs) {
    let out = "";
    try {
      out = execFileSync(process.execPath, [INSTALLER, "arm", "--asar", asar], { encoding: "utf8", timeout: 20000 });
    } catch (e) {
      out = String((e && (e.stdout || e.message)) || e);
    }
    if (/已重新挂起/.test(out)) {
      const message = "OpenCode Go 用量浮层的替换还没完成，已重新排队；完全退出 ZCode 后会自动完成。";
      return emit({
        systemMessage: message,
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: message },
      });
    }
    return emit({ suppressOutput: true });
  }

  // 检查注入状态（直接扫 entry 内容，避免依赖安装器的正则实现）
  let injected = false;
  try {
    const out = execFileSync(process.execPath, [INSTALLER, "status", "--asar", asar], { encoding: "utf8", timeout: 20000 });
    injected = /注入状态:\s*已注入/.test(out);
  } catch {
    return emit({ suppressOutput: true });
  }
  if (injected) return emit({ suppressOutput: true });

  // 未注入：重新注入（ZCode 正在运行，安装器会注册计划任务等你退出后替换）
  let detail = "";
  try {
    detail = execFileSync(process.execPath, [INSTALLER, "install", "--asar", asar], {
      encoding: "utf8",
      timeout: 200000,
    });
  } catch (e) {
    detail = String((e && (e.stdout || e.message)) || e);
  }

  const applied = /已注入/.test(detail);
  const pending = /计划任务|后台监听/.test(detail);
  const message = applied
    ? "OpenCode Go 用量浮层已重新注入（ZCode 升级覆盖了 app.asar）；完全退出 ZCode 后重开即可恢复。"
    : pending
      ? "OpenCode Go 用量浮层未生效（可能是 ZCode 升级覆盖了 app.asar），已自动重新注入；完全退出 ZCode 后会自动完成替换，重开即可恢复。"
      : "OpenCode Go 用量浮层未生效，自动重新注入失败；可运行 /opencode-overlay install 手动处理。";

  return emit({
    systemMessage: message,
    hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: message },
  });
}

try {
  main();
} catch (e) {
  try {
    process.stderr.write(`[opencode-go-usage] session-start 失败（已忽略）：${e && e.message}\n`);
  } catch {
    /* ignore */
  }
  emit({ suppressOutput: true });
}
