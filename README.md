# NyaBrowserBridge

面向 **Google Antigravity** 深度优化的轻量级外部浏览器控制插件（Chrome MV3 扩展 + 本地多浏览器 Hub MCP + Antigravity Plugin）。

> **核心定位**：把多个日常已登录不同账号的外部浏览器（Chrome 多 Profile / Edge / Brave）变成 AI Agent 的高速执行手脚——**像 ChatGPT Chrome 插件一样开箱即用，又具备多账号并发联调与批量高速执行能力。**

> **兼容性说明（Antigravity 优先，兼容标准 MCP）**：
> - **Google Antigravity（一等公民 / 开箱即用）**：提供完整原生 Plugin（`plugin/`）、自动路由防抢占规则（`rules/AGENTS.md`）、`flash` 轻量专属 Subagent（`nya-browser-runner`）、专属 Skill 与一键安装脚本（`npm run install:plugin`）。
> - **其他支持 stdio MCP 的客户端（Claude Desktop / Claude Code / Cursor / Windsurf / Cline 等）**：底层的 MV3 扩展 + 单例 Hub + `mcp-shim.mjs` 是**完全通用的标准 stdio MCP Server**，只需执行 `npm install && npm run build`，并将下方配置加入对应客户端的 MCP 设置即可使用全部 10 个 `nya_*` 工具（不含 Antigravity 专属的子代理/规则包）：
>   ```json
>   {
>     "mcpServers": {
>       "nya-browser-bridge": {
>         "command": "node",
>         "args": ["/绝对路径/NyaBrowserBridge/packages/hub-mcp/dist/bundle/mcp-shim.mjs"]
>       }
>     }
>   }
>   ```

---

## 为什么做这个项目？

在使用 Antigravity 测试完整业务流程时，现有方案存在明显痛点：

| 痛点 | 现有方案的问题 | 本项目的目标 |
| :--- | :--- | :--- |
| **配置繁琐** | 需要记 `--remote-debugging-port`、重启浏览器或折腾多套 MCP 端口配置 | **零 dev port**，首次 5 秒一键配对后永久自动重连 |
| **多账号测试难** | Antigravity 内置浏览器只有单套登录态；外部 Chrome 原生连接只能单实例 | **多外部浏览器/多 Profile 同时在线**，给每个浏览器起别名（如 `admin`、`user`），一句话跨账号联调 |
| **执行速度慢** | 传统 MCP 每步一截图 + 单步原子调用，填表单要 5~8 轮模型往返 | **紧凑交互快照 + `nya_batch` 双模批处理 + `flash` 轻量 Subagent**，大幅减少往返轮次 |
| **交互不够友好** | 命令行/纯后台操作缺少直观状态提示与随时接管能力 | **极简弹窗/侧边栏 + 一键暂停/接管**，体验贴近 ChatGPT 浏览器插件 |

---

## 文档导航

- **[2 分钟快速上手指南 (docs/QUICKSTART.md)](./docs/QUICKSTART.md)**：安装、加载扩展、首次配对与常见问题排查。
- **[项目目标与产品需求 (docs/GOALS.md)](./docs/GOALS.md)**：详细记录核心目标、易用性原则、目标场景、非目标边界与验收标准。
- **[技术架构与开发路线 (docs/ARCHITECTURE.md)](./docs/ARCHITECTURE.md)**：结合 Antigravity 特性的系统架构、提速机制、多账号路由设计、安全边界与分阶段里程碑。

---

## 理想使用体验（预览）

1. **一次安装**：运行一条安装命令注册 Antigravity Plugin，在需要测试的 Chrome Profile 里加载扩展并完成首次一键配对。
2. **随手命名**：打开扩展图标，给当前浏览器打个标签（如 `管理员`、`买家A`），绿灯亮起即连上。
3. **自然语言跨账号联调**：直接在 Antigravity 对话中下达指令：
   > “在 `买家A` 浏览器里下单商品 X，然后切到 `管理员` 浏览器审批通过，最后回到 `买家A` 确认订单状态已变为已发货。”
4. **随时人工接管**：遇到扫码、短信验证码或支付页时自动暂停提醒，你手动点完继续，无缝衔接。

---

## 快速开始

```bash
npm install
npm run install:plugin
```

随后在 Chrome / Edge / Brave 中打开 `chrome://extensions`（开启开发者模式），点击 **加载已解压的扩展程序**，选择 `~/.gemini/config/plugins/nya-browser-bridge/extension`，最后在 Antigravity 中完成一次 6 位码配对即可。详细步骤见 [docs/QUICKSTART.md](./docs/QUICKSTART.md)。

### 常用开发命令

```bash
npm run build         # 构建全部 workspace（shared / hub-mcp / extension）
npm run typecheck     # TypeScript 严格类型检查
npm test              # 运行 shared 与 hub-mcp 自动化测试
npm run install:plugin# 构建并安装到 ~/.gemini/config/plugins/nya-browser-bridge
npm run package:ext   # 打包 release/nya-browser-bridge-ext-v*.zip
```

---

## 当前状态

- **阶段**：Phase 1 ~ Phase 3 全部实现完成（`v0.1.0`）
- **核心能力**：
  - 单例守护 Hub（`127.0.0.1:43919`，文件锁防竞态，CSWSH/Origin 三层鉴权，`0600` 密钥存储）+ 多进程 `stdio` MCP Shim；
  - 全部 10 个 MCP 工具：`nya_profiles`、`nya_pair`、`nya_tabs`、`nya_snapshot`、`nya_batch`、`nya_screenshot`、`nya_eval`、`nya_diagnostics`、`nya_upload`、`nya_takeover`；
  - Chrome MV3 扩展（固定公钥 ID、20s WS 心跳保活 + `chrome.alarms` 兜底重连、React/Vue 原生 Setter 表单兼容、Closed Shadow DOM 悬浮状态条、按需 CDP 升级、Shadow DOM 穿透与同源 iframe 索引）；
  - Antigravity Plugin 完整套件（`plugin.json`、`mcp_config.json`、`rules/AGENTS.md`、`agents/nya-browser-runner.md`、`skills/nya-browser/SKILL.md`）。
