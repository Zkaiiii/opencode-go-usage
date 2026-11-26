// 模型归属判定测试：从 provider 配置读出 OpenCode 模型集合，并验证只在这些模型下显示。
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { readOpencodeModels, matchesModel, isOpencodeGoBaseUrl } = require("../overlay/models.cjs");

const PROVIDER_A = "f8e0a6c1-8136-4764-ba15-ef860ebcb22b";

function cfgDoc({ baseUrl = "https://opencode.ai/zen/go/v1", models = ["deepseek-v4.1-flash"] } = {}) {
  return JSON.stringify({
    config: {
      providerConfigRules: {
        providerRules: [
          { providerId: PROVIDER_A, config: { api: { type: "openai-chat-completions", baseUrl } } },
          { providerId: "other", config: { api: { baseUrl: "https://api.example.com/v1" } } },
        ],
      },
      modelConfigRules: {
        providerModelRules: [
          ...models.map((m) => ({ modelId: m, providerId: PROVIDER_A })),
          { modelId: "gpt-4o", providerId: "other" },
        ],
      },
    },
  });
}

function read(doc) {
  return readOpencodeModels({}, { configPath: "/virtual/provider_config.json", readFile: () => doc });
}

test("只取 opencode.ai/zen/go provider 名下的模型", () => {
  const out = read(cfgDoc({ models: ["deepseek-v4.1-flash", "grok-code"] }));
  assert.deepEqual(out.models, ["deepseek-v4.1-flash", "grok-code"]);
  assert.deepEqual(out.providerIds, [PROVIDER_A]);
  assert.equal(out.source, "zcode-config");
});

test("按量版 /zen/v1 与外域地址不命中", () => {
  assert.equal(read(cfgDoc({ baseUrl: "https://opencode.ai/zen/v1" })).models.length, 0);
  assert.equal(read(cfgDoc({ baseUrl: "https://evil.example.com/zen/go" })).models.length, 0);
  assert.equal(read(cfgDoc({ baseUrl: "https://opencode.ai/zen/gopher" })).models.length, 0);
  assert.equal(isOpencodeGoBaseUrl("https://opencode.ai/zen/go"), true);
});

test("配置读不出来时返回空列表（前端会退化成始终显示）", () => {
  assert.deepEqual(readOpencodeModels({}, { configPath: "/nope", readFile: () => { throw new Error("ENOENT"); } }), {
    models: [],
    providerIds: [],
    source: "error:ENOENT",
  });
});

test("modelMatches 配置优先于读取 provider 配置", () => {
  const out = readOpencodeModels({ modelMatches: ["custom-x"] }, { configPath: "/nope", readFile: () => "{}" });
  assert.deepEqual(out, { models: ["custom-x"], providerIds: [], source: "config" });
});

test("matchesModel：只在 OpenCode 模型下为真", () => {
  const models = ["deepseek-v4.1-flash", "grok-code"];
  assert.equal(matchesModel("deepseek-v4.1-flash", models), true);
  assert.equal(matchesModel("DeepSeek-V4.1-Flash 低", models), true, "忽略大小写/空白/后缀");
  assert.equal(matchesModel("grok-code", models), true);
  assert.equal(matchesModel("claude-sonnet-4.5", models), false);
  assert.equal(matchesModel("", models), false);
  assert.equal(matchesModel("anything", []), true, "列表为空时不拦截");
});
