---
description: 把 OpenCode Go 用量胶囊注入 ZCode 对话框底部（修改 app.asar，需完全退出并重开）
argument-hint: "[install|status|remove]"
---

把 OpenCode Go 用量常驻到对话框工具栏（「上下文容量」环右侧）。这是可选功能：会修改 ZCode 的 `app.asar`，ZCode 升级后需要重新执行一次。

$ARGUMENTS

按用户意图执行（默认 `install`）：

```bash
node "${CLAUDE_PLUGIN_ROOT}/tools/overlay-install.mjs" <install|status|remove>
```

结果处理：

- `install` 输出「已注入」→ 告诉用户**完全退出 ZCode（从菜单退出，关窗口无效）并重新打开**才会生效。
- `install` 输出「无法替换 app.asar」→ 说明 ZCode 正在运行，安装器已挂起临时文件并启动了后台监听；让用户完全退出 ZCode，监听会自动完成替换，然后重新打开。若监听没生效，退出后运行 `node "${CLAUDE_PLUGIN_ROOT}/tools/overlay-install.mjs" finalize`。
- **不要**在未完全退出 ZCode 的情况下宣称安装成功。
- 安装前提醒用户：如果装了 `zcode-token-usage-statusbar`（zusage），它的 SessionStart 钩子会自动注入另一套状态条，两套会叠在一起；要么先卸载它，要么接受重复。
- 卸载用 `remove`，同样需要完全退出并重开。

运行时文件位置：`~/.zcode/opencode-go-usage-overlay/`（`config.json` 可改刷新间隔 `refreshMinutes`、`apiKey`；改完重启 ZCode 生效）。
