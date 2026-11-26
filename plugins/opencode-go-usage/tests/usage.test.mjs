// 单元测试：node --test tests/
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveCredential,
  fetchUsage,
  normalizeUsage,
  formatText,
  formatJson,
  UsageError,
} from "../scripts/lib/opencode-usage.mjs";

const GO_BODY = {
  usage: {
    rolling: { status: "ok", percent: 37, resetsAt: "2026-08-26T14:12:03.000Z" },
    weekly: { status: "ok", percent: 62, resetsAt: "2026-08-31T00:00:00.000Z" },
    monthly: { status: "warning", percent: 80, resetsAt: "2026-09-11T00:00:00.000Z" },
  },
};

function fakeRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

test("normalizeUsage: 三个窗口按已用百分比归一化，状态透传", () => {
  const windows = normalizeUsage(GO_BODY);
  assert.deepEqual(
    windows.map((w) => [w.key, w.percent, w.remaining, w.status]),
    [
      ["rolling", 37, 63, "ok"],
      ["weekly", 62, 38, "ok"],
      ["monthly", 80, 20, "warning"],
    ],
  );
});

test("normalizeUsage: 坏窗口跳过、percent 超界夹紧、percent=0 丢弃占位重置时间", () => {
  const windows = normalizeUsage({
    usage: {
      rolling: { percent: 0, resetsAt: "2026-08-26T14:12:03.000Z" },
      weekly: { percent: 130 },
      monthly: { percent: "abc" },
    },
  });
  assert.equal(windows.length, 2);
  assert.equal(windows[0].resetsAt, null);
  assert.equal(windows[1].percent, 100);
});

test("normalizeUsage: 缺 usage 字段报 parse_error", () => {
  assert.throws(() => normalizeUsage({}), (e) => e instanceof UsageError && e.code === "parse_error");
});

test("fetchUsage: 成功时带 Bearer 头请求固定端点", async () => {
  let seen = null;
  const out = await fetchUsage({
    key: "sk-test",
    fetchImpl: async (url, init) => {
      seen = { url, auth: init.headers.authorization };
      return fakeRes(200, GO_BODY);
    },
  });
  assert.equal(seen.url, "https://opencode.ai/zen/go/v1/usage");
  assert.equal(seen.auth, "Bearer sk-test");
  assert.equal(out.windows.length, 3);
});

test("fetchUsage: 401 api_key_expired 归为 key_expired", async () => {
  await assert.rejects(
    fetchUsage({
      key: "sk-old",
      fetchImpl: async () =>
        fakeRes(401, { error: { type: "authentication_error", code: "api_key_expired", message: "expired" } }),
    }),
    (e) => e.code === "key_expired" && /api-keys/.test(e.hint),
  );
});

test("fetchUsage: 403 归为 no_plan，401 其他情况归为 unauthorized", async () => {
  await assert.rejects(
    fetchUsage({ key: "k", fetchImpl: async () => fakeRes(403, { error: { message: "no go plan" } }) }),
    (e) => e.code === "no_plan",
  );
  await assert.rejects(
    fetchUsage({ key: "k", fetchImpl: async () => fakeRes(401, { error: { message: "bad key" } }) }),
    (e) => e.code === "unauthorized",
  );
});

test("fetchUsage: 网络异常与超时分别归类", async () => {
  await assert.rejects(
    fetchUsage({
      key: "k",
      fetchImpl: async () => {
        throw new Error("ECONNREFUSED");
      },
    }),
    (e) => e.code === "network_error",
  );
  await assert.rejects(
    fetchUsage({
      key: "k",
      timeoutMs: 20,
      fetchImpl: (url, init) =>
        new Promise((_, reject) => {
          init.signal.addEventListener("abort", () => {
            const err = new Error("aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    }),
    (e) => e.code === "timeout",
  );
});

test("resolveCredential: 环境变量优先，其次 auth.json 的 opencode-go 条目", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocg-"));
  const authFile = join(dir, "auth.json");
  writeFileSync(authFile, JSON.stringify({ "opencode-go": { type: "api", key: "sk-file" } }));
  const isolated = { HOME: dir, USERPROFILE: dir };

  assert.deepEqual(
    resolveCredential({ ...isolated, OPENCODE_GO_USAGE_AUTH_FILE: authFile, OPENCODE_API_KEY: "sk-env" }),
    { key: "sk-env", source: "env" },
  );
  assert.deepEqual(resolveCredential({ ...isolated, OPENCODE_GO_USAGE_AUTH_FILE: authFile }), {
    key: "sk-file",
    source: "auth.json (opencode-go)",
    authFile,
  });
});

test("resolveCredential: 没有任何凭据时报 no_credential 并列出候选路径", () => {
  const isolatedHome = mkdtempSync(join(tmpdir(), "ocg-empty-"));
  assert.throws(
    () => resolveCredential({ HOME: isolatedHome, USERPROFILE: isolatedHome }),
    (e) => e.code === "no_credential" && /OPENCODE_API_KEY/.test(e.hint),
  );
});

test("resolveCredential: ZCode provider 配置优先于 auth.json（provider 里的 key 才是当前在用的）", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocg-prov-"));
  const providerCfg = join(dir, "provider_config.json");
  const authFile = join(dir, "auth.json");
  writeFileSync(
    providerCfg,
    JSON.stringify({
      config: {
        providerConfigRules: {
          providerRules: [
            {
              providerId: "f8e0a6c1-0000-0000-0000-000000000000",
              config: { api: { baseUrl: "https://opencode.ai/zen/go/v1" }, access: { apiKey: "sk-provider" } },
            },
          ],
        },
      },
    }),
  );
  writeFileSync(authFile, JSON.stringify({ "opencode-go": { key: "sk-stale" } }));

  assert.deepEqual(resolveCredential({ ZCODE_PROVIDER_CONFIG: providerCfg, OPENCODE_GO_USAGE_AUTH_FILE: authFile }), {
    key: "sk-provider",
    source: "zcode-provider (f8e0a6c1)",
    providerConfig: providerCfg,
  });
});

test("resolveCredential: 只认 /zen/go 档，按量版 /zen/v1 与外域不命中", () => {
  const dir = mkdtempSync(join(tmpdir(), "ocg-prov2-"));
  const providerCfg = join(dir, "provider_config.json");
  writeFileSync(
    providerCfg,
    JSON.stringify({
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: "payg", config: { api: { baseUrl: "https://opencode.ai/zen/v1" }, access: { apiKey: "sk-payg" } } },
            { providerId: "evil", config: { api: { baseUrl: "https://evil.example.com/zen/go" }, access: { apiKey: "sk-evil" } } },
          ],
        },
      },
    }),
  );
  assert.throws(
    () => resolveCredential({ ZCODE_PROVIDER_CONFIG: providerCfg, HOME: dir, USERPROFILE: dir }),
    (e) => e.code === "no_credential",
  );
});

test("格式化输出不泄露 key 明文", () => {
  const result = {
    windows: normalizeUsage(GO_BODY),
    fetchedAt: "2026-08-26T00:00:00.000Z",
    credentialMasked: "sk-t…test",
    credentialSource: "auth.json (opencode-go)",
  };
  for (const text of [formatText(result), formatJson(result)]) {
    assert.ok(!text.includes("sk-test-secret-value"));
  }
  assert.match(formatJson(result), /percentUsed/);
});
