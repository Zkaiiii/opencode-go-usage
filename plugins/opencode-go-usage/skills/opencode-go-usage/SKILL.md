---
name: opencode-go-usage
description: 查询 OpenCode Go（opencode.ai $10/月订阅）的套餐用量与额度：5 小时滚动窗口、本周、本月的已用百分比、剩余额度和重置时间。当用户问“opencode go 用量/还剩多少/额度/quota/重置时间/是不是快用完了”时使用。
---

# OpenCode Go 用量

当用户想了解 OpenCode Go 订阅（`opencode.ai/zen/go`）的用量、剩余额度或重置时间时，调用 MCP 工具。

## 工具

在 ZCode 中工具名为 `mcp__opencode_go__opencode_go_usage`。

参数：

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `format` | `"text"` \| `"compact"` \| `"json"` | 默认 `text`（多行报告）；`compact` 是一行摘要；`json` 是结构化数据 |
| `timeout_ms` | number | 请求超时，默认 10000 |

## 使用方式

1. 用户问用量 / 剩余额度 / 什么时候重置 → 直接调用工具，`format` 用默认 `text`。
2. 用户想要一行结论、或要塞进表格里 → 用 `compact`。
3. 用户要数据自行处理、做图表、写入文件 → 用 `json`。
4. 把工具返回的文本原样呈现给用户（多行报告已经排好版）；不要自己重新估算百分比。

## 结果解读

- 百分比是**已用**比例。`text` 输出同时给出“已用”和“剩余”。
- 三个窗口互相独立：`5 小时窗口` 是滚动窗口（`rolling`），`本周` 是 `weekly`，`本月` 是 `monthly`。
- 每个窗口附带的“重置于 …”是该窗口额度回满的时间。
- `percent` 为 0 的窗口没有重置时间，属于正常现象（服务端此时给的是占位值）。

## 出错时

工具返回 `isError: true` 时，按错误码向用户解释，不要编造用量：

| 错误码 | 含义 | 建议 |
| --- | --- | --- |
| `key_expired` | API key 已过期 | 到 https://opencode.ai/console/account#api-keys 新建 key，填到插件设置 `api_key`（重新登录不会续期旧 key） |
| `unauthorized` | key 鉴权失败 | 确认 key 完整、未失效 |
| `no_plan` | 账号没有 Go 订阅 | 提示订阅情况，不要重试 |
| `no_credential` | 找不到 key | 让用户在插件设置填 `api_key`，或设置环境变量 `OPENCODE_API_KEY`，或在 ZCode 里配置 baseUrl 为 `https://opencode.ai/zen/go` 的 provider |
| `network_error` / `timeout` | 网络或代理问题 | 建议检查网络后重试 |
| `parse_error` / `http_error` | 服务端响应异常 | 如实说明，可提示端点未公开、形态可能变动 |

## 注意

- 不要向用户索取 API key 原文，也不要把它打印出来；插件会自动从配置、环境变量或 `opencode auth.json` 读。
- 用量端点 `https://opencode.ai/zen/go/v1/usage` 是第一方未文档化的接口，服务端形态变化时以实际返回为准。
