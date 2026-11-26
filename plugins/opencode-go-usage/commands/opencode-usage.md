---
description: 查看 OpenCode Go 套餐当前用量（5 小时 / 本周 / 本月）
argument-hint: "[text|compact|json]"
skills: opencode-go-usage
---

使用 `opencode-go-usage` 技能查询 OpenCode Go 套餐用量。

$ARGUMENTS

直接调用 `mcp__opencode_go__opencode_go_usage`。若参数里给了 `compact` 或 `json`，把它作为 `format` 传入，否则用默认的 `text`。
把返回的多行报告原样展示给用户；失败时按错误码说明原因和下一步（不要编造数字，不要索取 key 原文）。
