#!/usr/bin/env node
// ZCode MCP 服务：暴露 opencode_go_usage 工具（stdio + 按行 JSON-RPC，无第三方依赖）。

import { createInterface } from "node:readline";
import {
  queryUsage,
  formatText,
  formatCompact,
  formatJson,
  maskKey,
  UsageError,
} from "./lib/opencode-usage.mjs";

const SERVER_INFO = { name: "opencode-go-usage", version: "0.1.0" };

const TOOLS = [
  {
    name: "opencode_go_usage",
    description:
      "查询 OpenCode Go 订阅当前用量（$10/月套餐）。返回 5 小时滚动窗口 / 本周 / 本月三个窗口的已用百分比、剩余百分比和重置时间。" +
      "凭据自动从插件配置、OPENCODE_API_KEY 环境变量或 opencode auth.json 读取，无需在对话里提供 key。",
    inputSchema: {
      type: "object",
      properties: {
        format: {
          type: "string",
          enum: ["text", "compact", "json"],
          description: "输出格式：text（多行报告，默认）、compact（单行摘要）、json（结构化数据）。",
        },
        timeout_ms: {
          type: "number",
          description: "请求超时毫秒数，默认 10000。",
        },
      },
      additionalProperties: false,
    },
  },
];

function result(id, value) {
  return { jsonrpc: "2.0", id, result: value };
}
function failure(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

async function callTool(name, args) {
  if (name !== "opencode_go_usage") {
    return { content: [{ type: "text", text: `未知工具：${name}` }], isError: true };
  }
  try {
    const started = Date.now();
    const usage = await queryUsage({ timeoutMs: Number(args?.timeout_ms) > 0 ? Number(args.timeout_ms) : undefined });
    const format = args?.format === "compact" || args?.format === "json" ? args.format : "text";
    const text =
      format === "json" ? formatJson(usage) : format === "compact" ? formatCompact(usage) : formatText(usage);
    // 用时只在 json 里补一个字段，避免破坏人读文本的排版
    const suffix = format === "json" ? "" : `\n（耗时 ${Date.now() - started}ms）`;
    return { content: [{ type: "text", text: text + suffix }] };
  } catch (e) {
    const hint = e instanceof UsageError && e.hint ? `\n${e.hint}` : "";
    const code = e instanceof UsageError ? e.code : "unexpected_error";
    return {
      content: [{ type: "text", text: `查询失败 [${code}]：${e?.message || e}${hint}` }],
      isError: true,
    };
  }
}

async function handle(message) {
  const { id, method, params } = message || {};
  // 通知（无 id）不需要响应
  if (method === "notifications/initialized" || method === "notifications/cancelled") return null;

  switch (method) {
    case "initialize":
      return result(id, {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions:
          "需要查看 OpenCode Go 套餐用量时调用 opencode_go_usage。默认输出多行报告，format=json 可拿结构化数据。",
      });
    case "ping":
      return result(id, {});
    case "tools/list":
      return result(id, { tools: TOOLS });
    case "tools/call":
      return result(id, await callTool(params?.name, params?.arguments || {}));
    default:
      if (id === undefined) return null;
      return failure(id, -32601, `Method not found: ${method}`);
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

// 每个请求一个 Promise，便于 stdin 关闭时等待在途请求（尤其是耗时的 usage 查询）写完再退出。
const inflight = new Set();

async function processLine(line) {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    process.stdout.write(JSON.stringify(failure(null, -32700, "Parse error")) + "\n");
    return;
  }
  try {
    const response = await handle(message);
    if (response) process.stdout.write(JSON.stringify(response) + "\n");
  } catch (e) {
    if (message?.id !== undefined) {
      process.stdout.write(JSON.stringify(failure(message.id, -32603, String(e?.message || e))) + "\n");
    }
  }
}

rl.on("line", (line) => {
  const task = processLine(line);
  inflight.add(task);
  task.finally(() => inflight.delete(task));
});

rl.on("close", async () => {
  await Promise.allSettled([...inflight]);
  process.exit(0);
});

process.on("uncaughtException", (e) => {
  process.stderr.write(`[opencode-go-usage] ${e?.stack || e}\n`);
});

// 启动时打印一行诊断（只在 stderr，不影响 JSON-RPC 通道）
process.stderr.write(`[opencode-go-usage] MCP server ready (${maskKey(process.env.OPENCODE_GO_USAGE_API_KEY || process.env.OPENCODE_API_KEY) || "凭据待解析"})\n`);
