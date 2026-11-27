# opencode-go-usage

在 ZCode 里查看 **OpenCode Go** 套餐（opencode.ai 的 $10/月订阅）用量。

![工具栏里的用量胶囊](docs/images/composer-badge.png)

![用量详情面板](docs/images/usage-popover.png)

## 功能

- 三个用量窗口：`rolling`（5 小时滚动窗口）、`weekly`（本周）、`monthly`（本月）
- 每个窗口给出**已用百分比**、**剩余百分比**、进度条和**重置时间**（本地时间 + 相对时间）
- 只用读接口，不改动任何账号状态

数据来自 OpenCode 第一方未公开文档的端点：

```
GET https://opencode.ai/zen/go/v1/usage
Authorization: Bearer <API key>
```

响应形态：`{ usage: { rolling|weekly|monthly: { status, percent(已用 0-100), resetsAt } } }`。
该端点形态可能随服务端调整而变化，`percent` 为 0 的窗口不会给出重置时间（服务端此时是占位值）。

## 组件

| 组件 | 入口 | 说明 |
| --- | --- | --- |
| MCP 工具 | `opencode_go_usage`（ZCode 中为 `mcp__opencode_go__opencode_go_usage`） | 查询用量，`format` 支持 `text` / `compact` / `json` |
| 技能 | `opencode-go-usage` | 自然语言触发，如“opencode go 用量” |
| 命令 | `/opencode-usage` | 直接出一条用量报告 |
| 命令 | `/opencode-overlay` | 把用量胶囊注入对话框工具栏（可选，改 app.asar） |
| CLI | `node scripts/usage.mjs` | 不经过 ZCode 也能用 |

## 常驻胶囊（可选）

ZCode 的插件体系（skills / commands / hooks / MCP）没有 UI 挂载点，想常驻只能在对话框那一排注入 DOM。
本插件自带一套最小实现，做法与 zusage 那类插件相同：在 `app.asar` 的 `out/main/index.js` 头部加一行
动态 `import()`，指向运行时目录的 `loader.cjs`。

```
out/main/index.js
  └─ ;import("file:///~/.zcode/opencode-go-usage-overlay/loader.cjs")
        ├─ 主进程每 5 分钟查询一次用量
        └─ 注入 renderer.js → 挂在 [data-testid="chat-context-usage-trigger"] 右侧
```

```bash
node tools/overlay-install.mjs status    # 查看注入状态
node tools/overlay-install.mjs install   # 复制运行时 + 注入（ZCode 运行时会挂起，退出后自动替换）
node tools/overlay-install.mjs remove    # 移除注入
```

要点：

- **完全退出 ZCode 再重开才生效**（关窗口无效）。ZCode 占用 asar 时无法替换，安装器会注册一个同名计划任务 `ZCodeOpenCodeGoUsageOverlay`，它跑在 Task Scheduler 下（不受 ZCode 退出影响），ZCode 一关就自动完成替换并自删。残留日志见运行时目录的 `install.log`。
- 不能用「后台常驻进程」等待：ZCode 退出时会把它自己派生的子进程先一步结束，等不到文件解锁。
- **ZCode 升级覆盖 asar 后会自动修复**：插件带一个 SessionStart 钩子，每次会话启动检查注入行，不在了就重新注入并提示重启。不想自动修复：`touch ~/.zcode/opencode-go-usage-overlay/.disabled`，或把 `config.json` 的 `autoRepair` 设为 `false`。
- 运行时文件复制到 `~/.zcode/opencode-go-usage-overlay/`（含安装器副本），注入行指向这个稳定目录，所以插件本身升级/重装不会让注入失效。
- **只在选中 OpenCode 模型时显示**：胶囊每次挂载都会比对模型选择器上的名字与「属于 opencode.ai/zen/go provider 的模型 id」列表（从 `~/.zcode/v2/provider_config.json` 读取），不匹配就隐藏。想手工指定匹配项，在 config.json 里写 `"modelMatches": ["deepseek-v4.1-flash"]`。
- 字号/行高/字体跟随模型选择器，垂直居中于同一排。
- `~/.zcode/opencode-go-usage-overlay/config.json` 可改 `refreshMinutes`、`apiKey`、`authFile`、`enabled`、`autoRepair`、`modelMatches`。
- 与 `zcode-token-usage-statusbar`（zusage）**会冲突**：它的 SessionStart 钩子会自动注入它自己的状态条，两套浮层会叠在一起。要用本插件这套，先在「设置 → 插件」里卸载或禁用 zusage。

## 边缘 IP 测速与 DNS 观测（实验性）

参考 [opencode-go-boost](https://github.com/yueguangwangzuo/opencode-go-boost) 的思路：链路慢和模型慢是两件事，
换 Cloudflare 边缘修的是**首字节**，不是 tok/s。

```bash
node tools/edge-probe.mjs          # 测候选边缘，输出 TCP / TLS / 首字节 / colo
node tools/edge-probe.mjs --json   # 同上，JSON
```

实测样例（中国南方直连、未开代理）：

```
172.64.155.209   48ms   113ms   170ms  SIN
104.18.11.66    268ms   562ms   845ms  LAX   ← 当前
104.18.10.66   1333ms  1627ms  1916ms  LAX   ← 当前
```

**观测**（默认开，只写日志、不改解析）：主进程会挂一层 `dns.lookup` 旁路，
把每个域名的解析结果和调用方写进 `~/.zcode/opencode-go-usage-overlay/dns-trace.log`。
用来回答「模型请求到底走不走主进程解析」——不走的话，下面的 pin 没有意义。

**固定**（默认关）：确认有效后，在 `config.json` 里打开：

```json
{
  "edgeIp": {
    "trace": true,
    "enabled": true,
    "pin": "172.64.155.209",
    "host": "opencode.ai"
  }
}
```

只对 `host` 生效，只接管 IPv4，卸载/改回 `enabled:false` 即还原，不写系统 hosts、不需要管理员权限。

注意事项：

- 边缘 colo 由网络路由决定，pin 一个 IP 不保证永远落在同一个 colo；数值波动大时以多轮中位数为准。
- 只影响本进程（ZCode 主进程），不影响系统里其它程序。
- 这个功能是实验性的：请先用 `edge-probe` 和 `dns-trace.log` 确认收益，再决定是否开启。


## 凭据解析顺序

1. 环境变量 / 插件设置里的 `api_key`（`OPENCODE_GO_USAGE_API_KEY` 或 `OPENCODE_API_KEY`）
2. **ZCode 里配置的 OpenCode Go provider**（`~/.zcode/v2/provider_config.json` 中 baseUrl 为 `https://opencode.ai/zen/go` 的条目）——客户端当前在用的那把 key 通常最新
3. opencode 的 `auth.json`：优先 `opencode-go` / `opencode` 条目（可能是早已过期的旧 key）
   - `~/.local/share/opencode/auth.json`
   - `%LOCALAPPDATA%\opencode\auth.json`、`%APPDATA%\opencode\auth.json`（Windows）
   - `~/.opencode/auth.json`、`~/.config/opencode/auth.json`
   - 父目录可用 `XDG_DATA_HOME`

key 明文不会出现在任何输出里，只显示 `sk-x…abcd` 形式的掩码。

## 命令行用法

```bash
node scripts/usage.mjs            # 多行报告
node scripts/usage.mjs --compact  # 单行摘要
node scripts/usage.mjs --json     # 结构化 JSON
node scripts/usage.mjs --from-file usage.json   # 离线预览本地响应
```

## 常见错误

| 错误码 | 含义 | 处理 |
| --- | --- | --- |
| `key_expired` | key 已过期 | 到 https://opencode.ai/console/account#api-keys 新建 key 并更新配置；重新登录不会续期旧 key |
| `unauthorized` | key 鉴权失败 | 确认 key 完整、有效 |
| `no_plan` | 账号无 Go 订阅 | 确认订阅状态 |
| `no_credential` | 找不到 key | 填插件设置 `api_key`，或设置 `OPENCODE_API_KEY`，或 `opencode auth login` |
| `network_error` / `timeout` | 网络异常 | 检查网络/代理后重试 |

## 开发者

```bash
node --test tests/
```

`tests/usage.test.mjs` 覆盖窗口归一化、错误归类、凭据优先级和输出不泄露 key；真实端点未做自动化测试（需要有效订阅 key）。
