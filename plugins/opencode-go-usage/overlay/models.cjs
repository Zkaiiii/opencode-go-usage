// 从 ZCode 的 provider 配置里找出「哪些模型属于 OpenCode Go」。
// 前端据此决定当前选中的模型是不是 OpenCode 的，不是就不显示胶囊。
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

function isOpencodeGoBaseUrl(baseUrl) {
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.hostname.toLowerCase() !== "opencode.ai") return false;
  const p = url.pathname.toLowerCase().replace(/\/+$/, "");
  // 只认 Go 套餐的两档预设；/zen/v1 是按量版
  return p === "/zen/go" || p.startsWith("/zen/go/");
}

/**
 * @param {object} cfg overlay 配置（可带 modelMatches 覆盖）
 * @param {object} [deps] 可注入 {configPath, readFile, homedir} 以便测试
 * @returns {{models: string[], providerIds: string[], source: string}}
 */
function readOpencodeModels(cfg, deps) {
  const c = cfg || {};
  const d = deps || {};
  const readFile = d.readFile || ((p) => fs.readFileSync(p, "utf8"));

  if (Array.isArray(c.modelMatches) && c.modelMatches.length) {
    return { models: c.modelMatches.map(String), providerIds: [], source: "config" };
  }

  const file =
    d.configPath ||
    process.env.ZCODE_PROVIDER_CONFIG ||
    path.join(d.homedir || os.homedir(), ".zcode", "v2", "provider_config.json");

  let doc;
  try {
    doc = JSON.parse(readFile(file));
  } catch (e) {
    return { models: [], providerIds: [], source: "error:" + (e && e.message) };
  }

  const rules = doc && doc.config && doc.config.providerConfigRules && doc.config.providerConfigRules.providerRules;
  if (!Array.isArray(rules)) return { models: [], providerIds: [], source: "none" };

  const providerIds = [];
  for (const rule of rules) {
    const api = rule && rule.config && rule.config.api;
    if (!api || !isOpencodeGoBaseUrl(api.baseUrl)) continue;
    if (rule.providerId) providerIds.push(rule.providerId);
  }
  if (!providerIds.length) return { models: [], providerIds: [], source: "none" };

  const modelRules = doc.config.modelConfigRules && doc.config.modelConfigRules.providerModelRules;
  const models = Array.isArray(modelRules)
    ? modelRules
        .filter((m) => m && providerIds.includes(m.providerId) && m.modelId)
        .map((m) => String(m.modelId))
    : [];
  return { models, providerIds, source: "zcode-config" };
}

/** 模型名是否命中列表（宽松包含匹配，模型名可能带后缀/别名）。 */
function matchesModel(label, models) {
  const norm = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/\s+/g, "");
  if (!Array.isArray(models) || !models.length) return true;
  const l = norm(label);
  if (!l) return false;
  return models.some((m) => {
    const n = norm(m);
    return n && (l.includes(n) || n.includes(l));
  });
}

module.exports = { readOpencodeModels, matchesModel, isOpencodeGoBaseUrl };
