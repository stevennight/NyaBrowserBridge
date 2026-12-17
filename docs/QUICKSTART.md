# NyaBrowserBridge — 2 分钟快速上手指南

无需 `--remote-debugging-port`，无需重启浏览器，无需手改端口号。

---

## 前置要求

- Node.js `>= 20`
- Chrome `>= 116`（或同内核 Edge / Brave / Arc）
- Google Antigravity

---

## 第 1 步：构建并安装 Antigravity 插件（约 30 秒）

在仓库根目录执行：

```bash
npm install
npm run install:plugin
```

该脚本会自动完成：
1. 编译 `shared`、`hub-mcp` 与 `extension`；
2. 将单文件打包后的 `hub-daemon.mjs` 与 `mcp-shim.mjs` 安装至 `~/.gemini/config/plugins/nya-browser-bridge/bin/`；
3. 同步 `plugin.json`、`mcp_config.json`、`rules/AGENTS.md`、`agents/nya-browser-runner.md`、`skills/nya-browser/SKILL.md`；
4. 复制可直接加载的扩展目录至 `~/.gemini/config/plugins/nya-browser-bridge/extension/`。

> 脚本**不会**修改 `~/.gemini/config/config.json`。安装后可在 Antigravity 中打开 `customization://nya-browser-bridge` 查看或启停插件（若未立即显示，刷新页面或重启 Antigravity 即可）。

---

## 第 2 步：在外部浏览器加载 MV3 扩展（约 30 秒）

对每一个你需要控制的 Chrome Profile（或 Edge / Brave）：

1. 地址栏打开 `chrome://extensions`（Edge 为 `edge://extensions`）。
2. 开启右上角 **开发者模式 (Developer mode)**。
3. 点击 **加载已解压的扩展程序 (Load unpacked)**，选择：
   ```text
   ~/.gemini/config/plugins/nya-browser-bridge/extension
   ```
4. 确认扩展 ID 为固定值 `omooegcalbfmdkdcdekgpemadmbbancf`（由 `manifest.json` 内置公钥生成）。

---

## 第 3 步：首次一键配对（约 10 秒）

1. 在 Antigravity 中发起任意对话（例如输入“列出已连接的外部浏览器”），MCP Shim 会自动在后台拉起本地单例 Hub（`127.0.0.1:43919`）。
2. 点击浏览器右上角的 **NyaBrowserBridge** 图标，弹窗会显示紫色 `PAIR` 状态和 **6 位配对码**。
3. 在 Antigravity 对话中发送配对码并顺便命名，例如：
   > “配对 482913，命名为 buyer”
4. 弹窗状态变为绿色 **已连接**，长期 Token 自动保存在该 Profile 本地，**此后每次打开浏览器自动静默重连**。
5. 对第二个 Profile（如 `admin`）重复第 2~3 步即可。

---

## 日常使用技巧

- **跨账号联调**：直接点名别名，例如：
  > “在 `buyer` 浏览器提交订单，再切到 `admin` 浏览器审核通过，最后回到 `buyer` 刷新确认。”
- **随时暂停 / 人工接管**：
  - 点击页面顶部悬浮状态条的 **暂停/接管** 按钮，或按快捷键 `Alt+Shift+P`；
  - 遇到登录、短信/2FA 验证码、CAPTCHA 或支付页时，Agent 会自动弹出黄色接管提示条，手动操作完成后点击 **完成并继续**。
- **高级设置**：在扩展弹窗底部展开 **高级设置**，可切换高敏域名保护、是否自动归入 `NyaBridge` 标签组、自定义 Hub 端口、配置域名白名单/黑名单或重置配对。
- **打包分发扩展 ZIP**：
  ```bash
  npm run package:ext
  ```
  生成 `release/nya-browser-bridge-ext-v0.1.0.zip`。

---

## 常见问题排查

### 1. 扩展一直显示“未连接（等待 Hub 启动）”
- 先在 Antigravity 中确认 `nya-browser-bridge` 插件已启用，并发送一条触发 `nya_profiles` 的消息（Hub 由 MCP Shim 按需自动拉起）。
- 如需手动检查或查看日志：
  ```bash
  curl http://127.0.0.1:43919/healthz
  tail -n 50 ~/.gemini/nya-browser-bridge/hub.log
  ```
- 若本机 `43919` 端口被其他程序占用，可在环境变量中设置 `NYA_BRIDGE_PORT=<端口>`，并在扩展弹窗“高级设置 → Hub 端口”中改成一致的值后点重连。

### 2. 配对后想重新命名或取消授权
- 在扩展弹窗顶部输入框修改别名点“保存”，或在 Antigravity 对话中调用 `nya_profiles`（`action: "rename"` / `"revoke"` / `"set_default"`）。
- 在扩展弹窗“高级设置”中点击 **重置配对** 可清除本地 Token 并重新生成配对码。

### 3. 提示“Multiple browsers are online”
- 这是防误操作保护：同时连接多个浏览器且未指定 `profile` 或已知 `tabId` 时，Hub 会拒绝猜测。在指令中明确写出别名（如 `buyer` 或 `admin`）即可。

### 4. Antigravity 误把任务发给了内置浏览器
- 确认 `nya-browser-bridge` 插件处于**启用**状态（`plugin/rules/AGENTS.md` 会自动将外部浏览器/别名/多账号请求路由到 `nya_*` 工具）。
