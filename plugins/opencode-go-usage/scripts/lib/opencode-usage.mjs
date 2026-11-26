// OpenCode Go 套餐用量查询核心逻辑。
// 用量端点（第一方未文档化）：GET https://opencode.ai/zen/go/v1/usage
// 认证：Authorization: Bearer <API key>（与推理侧只认 x-api-key 相反）
// 响应：{ usage: { rolling|weekly|monthly: { status, percent(已用 0-100), resetsAt(ISO) } } }

import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const USAGE_URL = "https://opencode.ai/zen/go/v1/usage";
export const DEFAULT_TIMEOUT_MS = 10000;

/** 用量窗口的中文标签，顺序即展示顺序。 */
const WINDOWS = [
  { key: "rolling", label: "5 小时窗口", narrowLabel: "5h" },
  { key: "weekly", label: "本周", narrowLabel: "周" },
  { key: "monthly", label: "本月", narrowLabel: "月" },
];

/** opencode auth.json 里优先使用的账号条目。 */
const PREFERRED_ENTRIES = ["opencode-go", "opencode", "opencode-zen"];

class UsageError extends Error {
  constructor(code, message, hint) {
    super(message);
    this.code = code;
    this.hint = hint || "";
  }
}

/** 候选 auth.json 路径（按优先级），全部存在性与可读性在读取时判断。 */
export function authFileCandidates(env = process.env) {
  const out = [];
  const push = (p) => {
    if (p && !out.includes(p)) out.push(p);
  };
  push(env.OPENCODE_GO_USAGE_AUTH_FILE);
  push(env.OPENCODE_AUTH_FILE);
  const home = env.HOME || env.USERPROFILE || homedir();
  const xdg = env.XDG_DATA_HOME;
  if (xdg) push(join(xdg, "opencode", "auth.json"));
  if (env.LOCALAPPDATA) push(join(env.LOCALAPPDATA, "opencode", "auth.json"));
  if (env.APPDATA) push(join(env.APPDATA, "opencode", "auth.json"));
  push(join(home, ".local", "share", "opencode", "auth.json"));
  push(join(home, ".opencode", "auth.json"));
  push(join(home, ".config", "opencode", "auth.json"));
  return out;
}

function pickEntry(auth) {
  if (!auth || typeof auth !== "object") return null;
  for (const id of PREFERRED_ENTRIES) {
    const e = auth[id];
    if (e && typeof e === "object" && typeof e.key === "string" && e.key) {
      return { id, key: e.key };
    }
  }
  // 退化：任何带 key 的条目（多数是 opencode.ai 的 workspace key）
  for (const [id, e] of Object.entries(auth)) {
    if (e && typeof e === "object" && typeof e.key === "string" && e.key) {
      return { id, key: e.key };
    }
  }
  return null;
}

/**
 * ZCode 当前配置的 OpenCode Go provider 的 key。
 * ZCode 自己在跑的这把 key 通常是最新的（auth.json 里的可能早已过期），所以优先用它。
 */
export function zcodeProviderCandidates(env = process.env) {
  const out = [];
  const push = (p) => {
    if (p && !out.includes(p)) out.push(p);
  };
  push(env.ZCODE_PROVIDER_CONFIG);
  const home = env.HOME || env.USERPROFILE || homedir();
  push(join(home, ".zcode", "v2", "provider_config.json"));
  return out;
}

function pickZcodeProviderKey(file) {
  let doc;
  try {
    doc = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  const rules = doc?.config?.providerConfigRules?.providerRules;
  if (!Array.isArray(rules)) return null;
  for (const rule of rules) {
    const api = rule?.config?.api;
    const key = rule?.config?.access?.apiKey;
    if (typeof key !== "string" || !key) continue;
    let url = null;
    try {
      url = new URL(api?.baseUrl);
    } catch {
      continue;
    }
    if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "opencode.ai") continue;
    const p = url.pathname.toLowerCase().replace(/\/+$/, "");
    // 只认 Go 套餐的两档预设；/zen/v1 是按量版，没有用量接口
    if (p !== "/zen/go" && !p.startsWith("/zen/go/")) continue;
    return { key, providerId: rule.providerId || "" };
  }
  return null;
}

/**
 * 解析凭据。顺序：环境变量/插件配置 → ZCode 里配置的 OpenCode Go provider → opencode auth.json。
 * 返回值不含完整 key，只带掩码指纹，便于排错又不泄露。
 */
export function resolveCredential(env = process.env) {
  const fromEnv = env.OPENCODE_GO_USAGE_API_KEY || env.OPENCODE_API_KEY;
  if (fromEnv) {
    return { key: fromEnv.trim(), source: env.OPENCODE_GO_USAGE_API_KEY ? "config" : "env" };
  }
  const tried = [];
  for (const file of zcodeProviderCandidates(env)) {
    if (!existsSync(file)) continue;
    tried.push(file);
    const hit = pickZcodeProviderKey(file);
    if (hit) {
      const short = hit.providerId ? hit.providerId.slice(0, 8) : "custom";
      return { key: hit.key, source: `zcode-provider (${short})`, providerConfig: file };
    }
  }
  for (const file of authFileCandidates(env)) {
    if (!existsSync(file)) continue;
    tried.push(file);
    let auth;
    try {
      auth = JSON.parse(readFileSync(file, "utf8"));
    } catch {
      continue;
    }
    const hit = pickEntry(auth);
    if (hit) return { key: hit.key, source: `auth.json (${hit.id})`, authFile: file };
  }
  throw new UsageError(
    "no_credential",
    "没有找到 OpenCode Go 的 API key。",
    [
      "任选一种方式提供：",
      "  1. 在插件设置里填写 api_key；",
      "  2. 设置环境变量 OPENCODE_API_KEY；",
      "  3. 在 ZCode 里配置一个 baseUrl 为 https://opencode.ai/zen/go 的 provider；",
      "  4. 让 `opencode auth login` 把凭据写入 auth.json。",
      tried.length ? `已检查但未命中：${tried.join(", ")}` : "未找到任何凭据候选路径。",
    ].join("\n"),
  );
}

/** key 掩码，用于输出与日志。 */
export function maskKey(key) {
  if (!key) return "";
  if (key.length <= 8) return "****";
  return `${key.slice(0, 4)}…${key.slice(-4)}`;
}

/** 结构化错误 → 统一的中文说明。 */
export function classifyHttpError(status, body, rawText) {
  const apiType = body?.error?.type || "";
  const apiCode = body?.error?.code || "";
  const apiMsg = body?.error?.message || (typeof rawText === "string" ? rawText.slice(0, 200) : "");
  if (status === 401 || status === 403) {
    if (apiCode === "api_key_expired" || /expired/i.test(apiMsg)) {
      return new UsageError(
        "key_expired",
        "OpenCode API key 已过期。",
        "到 https://opencode.ai/console/account#api-keys 新建 key（重新登录不会续期旧 key），再更新凭据。",
      );
    }
    if (status === 403) {
      return new UsageError(
        "no_plan",
        "当前账号没有 OpenCode Go 订阅（或该 key 无权限）。",
        apiMsg ? `服务端说明：${apiMsg}` : "",
      );
    }
    return new UsageError(
      "unauthorized",
      "OpenCode 拒绝了这个 API key（鉴权失败）。",
      apiMsg ? `服务端说明：${apiMsg}` : "请确认 key 未失效、且复制完整。",
    );
  }
  return new UsageError(
    "http_error",
    `用量接口返回 HTTP ${status}${apiType ? ` (${apiType})` : ""}。`,
    apiMsg || "",
  );
}

function clampPct(n) {
  return Math.min(100, Math.max(0, n));
}

function toNumber(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** 归一化服务端响应；坏窗口跳过而不是整体失败（端点形态变动过一次）。 */
export function normalizeUsage(body) {
  const usage = body?.usage && typeof body.usage === "object" ? body.usage : null;
  if (!usage) throw new UsageError("parse_error", "用量响应结构不认识（缺少 usage 字段）。");
  const windows = [];
  for (const meta of WINDOWS) {
    const w = usage[meta.key];
    if (!w || typeof w !== "object") continue;
    const pct = toNumber(w.percent);
    if (pct == null) continue;
    windows.push({
      ...meta,
      percent: Math.round(clampPct(pct) * 10) / 10,
      remaining: Math.round((100 - clampPct(pct)) * 10) / 10,
      status: typeof w.status === "string" ? w.status : "",
      // percent=0 时 resetsAt 通常是 now+窗长的占位值，没有意义
      resetsAt: pct > 0 && typeof w.resetsAt === "string" ? w.resetsAt : null,
    });
  }
  if (!windows.length) throw new UsageError("parse_error", "用量响应里没有任何可识别的窗口。");
  return windows;
}

/** 拉取用量。fetchImpl 可注入以便测试。 */
export async function fetchUsage({ key, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") {
    throw new UsageError("no_fetch", "当前 Node 运行时不支持 fetch（需要 Node 18+）。");
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetchImpl(USAGE_URL, {
      method: "GET",
      headers: { authorization: `Bearer ${key}`, accept: "application/json" },
      signal: ac.signal,
    });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    if (!res.ok) throw classifyHttpError(res.status, body, text);
    if (!body) throw new UsageError("parse_error", "用量接口返回了非 JSON 内容。", text.slice(0, 200));
    return { body, windows: normalizeUsage(body), fetchedAt: new Date().toISOString() };
  } catch (e) {
    if (e instanceof UsageError) throw e;
    if (e?.name === "AbortError") {
      throw new UsageError("timeout", `请求超时（${Math.round(timeoutMs / 1000)}s）。`, "检查网络或代理后重试。");
    }
    throw new UsageError("network_error", `请求失败：${e?.message || e}`, "检查网络或代理后重试。");
  } finally {
    clearTimeout(timer);
  }
}

function bar(percent, width = 12) {
  const filled = Math.round((clampPct(percent) / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function padVisual(text, width) {
  // 中文标签按 2 列宽估算，保证等宽终端里对齐
  const w = [...text].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0);
  return text + " ".repeat(Math.max(0, width - w));
}

function relative(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const diff = t - Date.now();
  if (diff <= 0) return "已到期";
  const mins = Math.round(diff / 60000);
  const d = Math.floor(mins / 1440);
  const h = Math.floor((mins % 1440) / 60);
  const m = mins % 60;
  const parts = [];
  if (d) parts.push(`${d} 天`);
  if (h) parts.push(`${h} 小时`);
  if (!d && m) parts.push(`${m} 分钟`);
  return parts.length ? `${parts.join(" ")}后` : "不到 1 分钟后";
}

function localTime(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function statusNote(w) {
  const s = (w.status || "").toLowerCase();
  if (!s || s === "ok" || s === "active" || s === "normal") return "";
  if (s === "exceeded" || s === "limited" || s === "blocked") return "（已超出限额）";
  if (s === "warning" || s === "near_limit") return "（接近上限）";
  return `（状态：${w.status}）`;
}

/** 面向人阅读的文本。 */
export function formatText(result) {
  const lines = [];
  lines.push("OpenCode Go 用量");
  lines.push("─".repeat(46));
  const width = Math.max(...result.windows.map((w) => [...w.label].reduce((n, ch) => n + (ch.charCodeAt(0) > 0x2e80 ? 2 : 1), 0)));
  for (const w of result.windows) {
    lines.push(
      `${padVisual(w.label, width + 2)}${bar(w.percent)}  ${String(w.percent).padStart(5)}% 已用  ` +
        `剩余 ${w.remaining}%${statusNote(w)}`,
    );
    if (w.resetsAt) {
      lines.push(`${" ".repeat(width + 2)}↳ 重置于 ${localTime(w.resetsAt)}（${relative(w.resetsAt)}）`);
    }
  }
  lines.push("─".repeat(46));
  lines.push(`查询时间 ${localTime(result.fetchedAt)} · 凭据 ${result.credentialMasked}（${result.credentialSource}）`);
  return lines.join("\n");
}

/** 紧凑单行文本，适合状态栏或一行结论。 */
export function formatCompact(result) {
  return (
    "OpenCode Go · " +
    result.windows
      .map((w) => `${w.narrowLabel} ${w.percent}%`)
      .join(" · ")
  );
}

/** 供 MCP 使用的 JSON（不含凭据明文）。 */
export function formatJson(result) {
  return JSON.stringify(
    {
      plan: "OpenCode Go",
      fetchedAt: result.fetchedAt,
      credential: { masked: result.credentialMasked, source: result.credentialSource },
      windows: Object.fromEntries(
        result.windows.map((w) => [
          w.key,
          {
            label: w.label,
            percentUsed: w.percent,
            percentRemaining: w.remaining,
            status: w.status || "ok",
            resetsAt: w.resetsAt,
          },
        ]),
      ),
    },
    null,
    2,
  );
}

/** 一步到位：解析凭据 → 请求 → 归一化。 */
export async function queryUsage({ env = process.env, timeoutMs, fetchImpl } = {}) {
  const cred = resolveCredential(env);
  const got = await fetchUsage({ key: cred.key, timeoutMs, fetchImpl });
  return {
    ...got,
    credentialMasked: maskKey(cred.key),
    credentialSource: cred.source,
  };
}

export { UsageError };
