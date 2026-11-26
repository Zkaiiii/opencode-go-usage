#!/usr/bin/env node
// OpenCode Go 用量命令行入口。
// 用法：
//   node usage.mjs            人类可读的多行报告
//   node usage.mjs --compact  单行摘要
//   node usage.mjs --json     机器可读 JSON
//   node usage.mjs --from-file <path>  用本地响应文件做离线预览（调试用）

import { readFileSync } from "node:fs";
import {
  queryUsage,
  normalizeUsage,
  formatText,
  formatCompact,
  formatJson,
  UsageError,
} from "./lib/opencode-usage.mjs";

const HELP = `OpenCode Go 用量查询

用法: node usage.mjs [选项]

选项:
  --compact            输出单行摘要
  --json               输出 JSON
  --from-file <path>   读取本地用量响应文件，不联网（调试用）
  --timeout <ms>       请求超时，默认 10000
  -h, --help           显示帮助

凭据来源（按优先级）:
  1. 环境变量 OPENCODE_GO_USAGE_API_KEY
  2. 环境变量 OPENCODE_API_KEY
  3. opencode auth.json 中的 opencode-go / opencode 条目
     (~/.local/share/opencode/auth.json，Windows 另查 %LOCALAPPDATA%\\opencode\\auth.json)
`;

function parseArgs(argv) {
  const opts = { format: "text", timeoutMs: undefined, fromFile: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") opts.help = true;
    else if (a === "--json") opts.format = "json";
    else if (a === "--compact") opts.format = "compact";
    else if (a === "--from-file") opts.fromFile = argv[++i];
    else if (a === "--timeout") opts.timeoutMs = Number(argv[++i]);
    else if (a.startsWith("-")) throw new UsageError("bad_args", `未知参数：${a}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(HELP);
    return;
  }

  let result;
  if (opts.fromFile) {
    const body = JSON.parse(readFileSync(opts.fromFile, "utf8"));
    result = {
      body,
      windows: normalizeUsage(body),
      fetchedAt: new Date().toISOString(),
      credentialMasked: "(离线预览)",
      credentialSource: `file:${opts.fromFile}`,
    };
  } else {
    result = await queryUsage({ timeoutMs: opts.timeoutMs });
  }

  const out =
    opts.format === "json"
      ? formatJson(result)
      : opts.format === "compact"
        ? formatCompact(result)
        : formatText(result);
  process.stdout.write(out + "\n");
}

main().catch((e) => {
  if (e instanceof UsageError) {
    process.stderr.write(`[${e.code}] ${e.message}\n`);
    if (e.hint) process.stderr.write(e.hint + "\n");
  } else {
    process.stderr.write(`未预期的错误：${e?.stack || e}\n`);
  }
  process.exit(1);
});
