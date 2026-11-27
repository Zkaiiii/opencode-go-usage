# OpenCode Go 用量 · ZCode 插件市场

在 [ZCode](https://zcode.z.ai) 里查看 **OpenCode Go** 套餐用量（opencode.ai 的 $10/月订阅）：
5 小时滚动窗口 / 本周 / 本月，各自的已用百分比、剩余额度和重置时间。

插件本体在 [`plugins/opencode-go-usage`](./plugins/opencode-go-usage)，详见
[插件说明](./plugins/opencode-go-usage/README.md)。

## 效果

选中 OpenCode 的模型时，对话框工具栏里出现用量胶囊（只显示已用百分比，不打扰）：

![工具栏里的用量胶囊](./plugins/opencode-go-usage/docs/images/composer-badge.png)

点一下展开三个窗口的详情：进度条、剩余额度、重置倒计时：

![用量详情面板](./plugins/opencode-go-usage/docs/images/usage-popover.png)

切换成其它模型后胶囊自动消失，不会常驻。也可以随时用 `/opencode-usage` 要一份文本报告：

```
OpenCode Go 用量
──────────────────────────────────────────────
5 小时窗口  ████░░░░░░░░      3% 已用  剩余 97%
            ↳ 重置于 2026-11-26 21:30（3 小时 2 分钟后）
本周        █░░░░░░░░░░░      1% 已用  剩余 99%
本月        ░░░░░░░░░░░░      0% 已用  剩余 100%
```

## 安装

1. 打开 ZCode →「插件市场」→「添加」→「添加插件市场」
2. 粘贴本仓库地址：

   ```
   https://github.com/Zkaiiii/opencode-go-usage
   ```

3. 在「个人」里找到 **OpenCode Go 用量**，点击安装

## 三种用法

| 方式 | 入口 | 说明 |
| --- | --- | --- |
| 技能 | 说「opencode go 用量」 | 自动触发 |
| 命令 | `/opencode-usage` | 直接出一条报告 |
| 常驻胶囊 | `/opencode-overlay install` | 在对话框工具栏显示，**仅选中 OpenCode 模型时出现** |

## 安全说明

- 只调用 OpenCode 的**只读**用量接口 `GET https://opencode.ai/zen/go/v1/usage`，不修改任何账号状态。
- API key 从插件设置、环境变量或 `auth.json` / ZCode provider 配置中读取，**不会**出现在任何输出里（只显示 `sk-x…abcd` 掩码）。
- 常驻胶囊是可选功能：它会修改 ZCode 的 `app.asar`（在 `out/main/index.js` 头部加一行注入）。每次 ZCode 升级后由插件自带的 SessionStart 钩子自动修复；不想要就用 `/opencode-overlay remove` 卸载。

## 开发

```bash
cd plugins/opencode-go-usage
npm test
```

## 许可

[MIT](./plugins/opencode-go-usage/LICENSE)
