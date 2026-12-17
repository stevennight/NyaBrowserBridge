# NyaBrowserBridge — 技术架构与开发路线 (ARCHITECTURE)

## 1. 总体架构（单例守护 Hub + 多进程 MCP 多路复用）

本项目由三部分组成，打包为一个标准的 **Antigravity Plugin** + 一个轻量的 **Chrome MV3 扩展**：

```mermaid
flowchart LR
  subgraph Browsers["多个外部浏览器（各自独立登录态）"]
    B1["Chrome Profile 1<br/>别名: admin<br/>MV3 Extension"]
    B2["Chrome Profile 2<br/>别名: buyer<br/>MV3 Extension"]
    B3["Edge / Brave / 其他 Profile<br/>别名: reviewer<br/>MV3 Extension"]
  end

  subgraph LocalHost["本机托管层 (127.0.0.1:43919)"]
    HUB["Singleton Hub Daemon<br/>固定端口 43919 · Token 鉴权<br/>多浏览器会话池 & Profile 路由"]
    MCP1["MCP Shim #1 (stdio)<br/>主会话 / 窗口 A"]
    MCP2["MCP Shim #2 (stdio)<br/>并行 Subagent / 窗口 B"]
  end

  subgraph AGY["Antigravity"]
    PLUGIN["Antigravity Plugin (nya-browser-bridge)<br/>plugin.json + mcp_config.json<br/>rules/AGENTS.md + skills/ + agents/ (flash)"]
  end

  B1 <-->|"WebSocket (20s 心跳)"| HUB
  B2 <-->|"WebSocket (20s 心跳)"| HUB
  B3 <-->|"WebSocket (20s 心跳)"| HUB
  HUB <-->|"Local IPC / WS (Auth)"| MCP1
  HUB <-->|"Local IPC / WS (Auth)"| MCP2
  MCP1 <-->|"MCP stdio"| PLUGIN
  MCP2 <-->|"MCP stdio"| PLUGIN
```

### 核心进程模型：为什么采用「固定端口单例 Hub + 轻量 `stdio` Shim」？
1. **解决动态端口无法发现问题**：浏览器沙箱内的扩展无法读取本机文件系统（如 `~/.gemini/...`），因此 Hub 必须使用固定默认端口 **`127.0.0.1:43919`**（支持高级用户自定义），扩展装好即可零配置定位 Hub。
2. **解决多 `stdio` 进程 `EADDRINUSE` 端口撞车**：当用户同时打开多个 Antigravity 窗口，或**主 Agent 并发拉起 2 个 Subagent 同时操控 `buyer` 和 `admin`** 时，Antigravity 会启动多个 `stdio` MCP 进程：
   - 每个 `stdio` 进程启动时先做健康探测（`127.0.0.1:43919`）；
   - 若 Hub 未运行，自动以 `detached + unref` 方式拉起后台单例 `hub-daemon`（通过本地文件锁防并发竞态启动），随后作为认证客户端连入 Hub；
   - 若 Hub 已在运行，直接作为轻量 **MCP Client Shim** 接入既有 Hub，共享全部已连接的外部浏览器会话（Hub 在无浏览器且无 MCP 客户端空闲超时后可自动优雅退出，也可常驻）。

---

## 2. 极简易用性与保活设计（对标 ChatGPT 插件体验）

| 体验环节 | 设计方案 |
| :--- | :--- |
| **安全且顺滑的首次配对** | 1. `manifest.json` 固定扩展公钥 `"key"`，确保所有机器/Profile 上的扩展拥有恒定 `chrome-extension://<FIXED_ID>`；<br/>2. 新浏览器 Profile 首次连接进入 `pending` 待批准状态，扩展弹窗展示一个 6 位短配对码（或在 Antigravity 对话中调用 `nya_pair` 一键批准），批准后独立长期 Token 存入该 Profile 的 `chrome.storage.local`，**此后永久静默自动重连** |
| **直观别名管理** | 首次连接自动分配默认名（如 `Chrome-1`），弹窗顶部直接点击即可改成 `admin` / `buyer` 并实时同步给 Hub |
| **精简可靠的 MV3 保活** | 无需常驻沉重的 `offscreen` 页面：利用 Chrome 116+ 原生特性——**活跃 WebSocket 每 20 秒收发一次心跳帧即可持续保活 MV3 Service Worker**；同时注册 `chrome.alarms` 作为浏览器刚唤醒或 Hub 重启后的断线自动重连兜底 |
| **低干扰状态反馈** | 受控 Tab 可选归入 `NyaBridge` 标签组；页面顶部采用 Closed Shadow DOM 渲染极细悬浮状态条（当前动作 + `暂停/接管` 按钮），不遮挡页面元素、不污染页面样式 |
| **合规的一键安装脚本** | `scripts/install.mjs` 自动完成构建并将插件文件同步至 `~/.gemini/config/plugins/nya-browser-bridge/`；**严禁脚本手改 `~/.gemini/config/config.json`**（遵循 Antigravity 安全规范），安装完成后引导通过 `customization://nya-browser-bridge` 管理 |

---

## 3. 高速执行引擎设计（核心差异化）

### 3.1 分层执行通道：默认免黄条快速通道 + 按需 CDP 升级
- **日常操作（约 90% 场景，默认通道）**：DOM 快照、点击、填表、下拉选择、滚动、等待元素出现，直接通过 **Content Script** 在页面本地执行：
  - **极低延迟**：省去 CDP 多层调试协议往返；
  - **免调试黄条**：默认不挂载 `chrome.debugger`，不会一上来就在所有外部浏览器顶部弹出烦人的 *"started debugging this browser"* 黄色横幅；
  - **Phase 1 原生兼容 React / Vue 受控表单**：`fill` 操作内置原生原型 Setter（`HTMLInputElement` / `HTMLTextAreaElement` / `HTMLSelectElement` 的 `Object.getOwnPropertyDescriptor(..., 'value').set`）并触发完整冒泡事件链（`focus` → `keydown` → `beforeinput` → `input` → `change` → `blur`），确保现代前端框架状态同步生效。
- **绕过 CSP 的脚本执行（`nya_eval`）**：不直接在 Content Script 中调 `eval()`（会被严格 CSP 站点拦截），统一通过后台调用 `chrome.scripting.executeScript({ world: 'MAIN' })` 或按需降级 CDP `Runtime.evaluate`。
- **高级操作（约 10% 场景，按需动态挂载 CDP）**：遇到 `<input type="file">` 本地文件上传（`DOM.setFileInputFiles`）、强校验 `event.isTrusted === true` 的特殊组件、完整 Network/Console 诊断抓包或全页长截图时，按需挂载 `chrome.debugger`，任务结束或空闲后可自动释放。

### 3.2 带版本护栏的超紧凑交互快照 (`nya_snapshot`)
直接提取视口（或指定容器）内可见且有意义的交互元素与关键语义文本，输出极简短编号并附带自增 `snapshotId`：
```text
SNAPSHOT_ID: snap_14
PROFILE: buyer | TAB: 102
URL: https://app.example.com/orders/new
TITLE: 新建订单
[1] input[text] placeholder="收件人姓名" val=""
[2] input[tel] placeholder="手机号" val=""
[3] select "配送方式" options=["普通快递","加急"] val="普通快递"
[4] button "提交订单"
```
- **极省 Token**：典型页面仅 **300 ~ 1,200 Tokens**，过滤隐藏节点、纯装饰容器与重复文本；
- **局部快照**：支持传 `scopeSelector`（如 `"dialog"`、`".order-table"`），只提取弹窗或表格区域；
- **防过期误点**：后续通过 `ref` 点击时可校验 `snapshotId`（或当前页面 URL 未发生意外跨域跳转），若页面已跳变则拒绝盲点并直接返回最新快照。

### 3.3 双模定位批处理宏动作 (`nya_batch`)
解决纯数字 `ref` 在跨弹窗/跨页面跳转后立刻失效的痛点，`nya_batch` 的每一步同时支持 **快照编号定位 (`ref`)** 与 **语义/选择器定位 (`selector` / `text` / `placeholder` / `role`)**：

```json
{
  "profile": "buyer",
  "tabId": 102,
  "snapshotId": "snap_14",
  "actions": [
    { "op": "fill", "ref": 1, "value": "张三" },
    { "op": "fill", "ref": 2, "value": "13800138000" },
    { "op": "select", "ref": 3, "value": "加急" },
    { "op": "click", "ref": 4 },
    { "op": "wait_for", "text": "确认提交订单？", "timeoutMs": 3000 },
    { "op": "click", "role": "button", "text": "确定" },
    { "op": "wait_for", "text": "下单成功", "timeoutMs": 5000 }
  ],
  "returnSnapshot": true
}
```
- **跨弹窗一气呵成**：前 4 步用 `snap_14` 的 `ref` 毫秒级填表提交，第 5~6 步针对新弹出的确认框直接用语义定位点击“确定”，**1 次 MCP 调用完成原本 7 轮 LLM 往返**；
- **原子中断与即时上下文回传**：若第 K 步超时或找不到元素，立即停止后续步骤，返回 `{ completedSteps: K - 1, failedStep: K, error, currentSnapshot }`，让模型无需额外再调一次 `nya_snapshot` 就能直接决策下一步。

### 3.4 命名空间清晰的核心 MCP 工具集（10 个精简工具）
遵循 Antigravity 全局工具命名不冲突原则，MCP Server 命名为 **`nya-browser-bridge`**，所有工具统一以 **`nya_`** 开头（与宿主内置的 `browser` 工具彻底区分）：

| 工具名 | 作用 |
| :--- | :--- |
| `nya_profiles` | 列出在线与待配对的外部浏览器（别名、profileId、浏览器类型、活跃 Tab 数）及设置默认 Profile |
| `nya_pair` | 批准首次连入的外部浏览器 Profile（校验配对码或一键确认待配对实例） |
| `nya_tabs` | 列出指定/全部浏览器的标签页；支持新建、激活、断开、关闭 Tab |
| `nya_snapshot` | 获取指定 Tab 的紧凑交互快照（返回 `snapshotId` 与 `[1]..[N]` 元素索引，支持局部选择器） |
| `nya_batch` | **核心提速工具**：顺序执行多步动作（`navigate`/`click`/`fill`/`select`/`press`/`scroll`/`wait_for`），支持 `ref` 与语义双模定位，并可选返回最新快照 |
| `nya_screenshot` | 按需截取当前视口或指定元素截图（仅在视觉布局验收或异常排障时调用） |
| `nya_eval` | 通过 `MAIN` world（或 CDP）在页面执行受控 JS 表达式并返回可序列化结果 |
| `nya_diagnostics` | 读取指定 Tab 近期 Console 报错与失败的网络请求（4xx/5xx/CORS）摘要 |
| `nya_upload` | 按需挂载 CDP 向 `<input type="file">` 注入本地测试文件 |
| `nya_takeover` | 触发人工接管（登录、2FA、验证码、支付），高亮提示并挂起等待用户点击“完成继续” |

---

## 4. Antigravity Plugin 与专属 Subagent 规范适配

为了发挥 Antigravity 原生插件系统的最大威力并避开已知平台坑点，`plugin/` 目录严格遵循以下规范：

### 4.1 路由防抢占规则 (`plugin/rules/AGENTS.md`)
在 Antigravity App (`v2.30.0+`) 中，主 Agent 默认倾向于把网页请求委派给内置侧边栏 `browser` Subagent。`rules/AGENTS.md`（插件开启时常驻生效）将明确声明：
- 当用户提及**外部浏览器、Chrome / Edge / Brave、已连接的浏览器别名（如 `admin`、`buyer`）、多账号/多浏览器联调**，或显式点名 `NyaBrowserBridge` 时，**必须使用 `nya-browser-bridge` 的 `nya_*` 工具或委派给 `nya-browser-runner` Subagent，严禁委派给宿主内置的 `browser` Subagent**；
- 当操作遇到登录密码、短信/2FA 验证码、CAPTCHA 或真实支付页面时，严禁尝试绕过，必须调用 `nya_takeover` 交由用户完成。

### 4.2 轻量高速 Subagent (`plugin/agents/nya-browser-runner.md`)
- **Frontmatter 标准配置**：
  ```yaml
  ---
  name: nya-browser-runner
  description: 高速操作已连接外部浏览器的专用执行 Subagent，适用于单账号长流程或多账号并行浏览器联调任务。
  subagent: true
  mainAgent: false
  model: flash
  commandExecutionPolicy: off
  skills:
    - ../skills/nya-browser/SKILL.md
  ---
  ```
- **避坑护栏（重要）**：根据 Antigravity 官方 `subagents` 文档已知问题，YAML `tools` 列表若填写了未精确映射或拼写偏差的工具名会导致 Subagent 进程直接挂起（hang）。因此在 Phase 1 中**不手写硬编码 `tools` 白名单**（直接继承已启用插件注入的 MCP 工具并关闭终端执行权限 `commandExecutionPolicy: off`），待实测确认插件命名空间工具精确注册名后再按需收敛。
- **多账号并发模式**：主 Agent 可同时 `invoke_subagent` 拉起两个 `nya-browser-runner` 实例（分别指定负责 `profile: buyer` 与 `profile: admin`），由本地单例 Hub 无锁并发路由到两个外部浏览器。

---

## 5. 安全与权限边界

1. **严格本机回环**：Hub 仅监听 `127.0.0.1:43919`，拒绝任何局域网/公网网卡连接。
2. **三层鉴权防劫持与防冒领**：
   - **层 1（防网页 CSWSH）**：HTTP 与 WebSocket Upgrade 严格拒绝任何 `http://`、`https://` `Origin`，仅接受锁定的 `chrome-extension://<FIXED_ID>` 与本地 MCP Shim 进程；
   - **层 2（防恶意扩展冒领）**：首次连接必须经过用户一次性配对批准（`nya_pair` / 配对码）才会签发每 Profile 独立的长期 Bearer Token；
   - **层 3（本机文件权限）**：本地 Hub 管理密钥与配对表存储于 `~/.gemini/nya-browser-bridge/`，目录权限 `0700`、密钥文件权限 `0600`。
3. **协议与高敏域名护栏**：
   - 硬性拦截 `chrome://`、`chrome-extension://`、`edge://`、`file://`、`javascript:`、`data:`；
   - 支持自定义允许/屏蔽域名规则，默认对支付、网银、密码管理器相关域名开启保护拦截，需人工接管或显式放行。
4. **人工最高优先级**：用户在页面状态条点击“暂停/接管”或按下快捷键时，扩展立即中断当前 `nya_batch` 队列并通知 Hub 返回人工接管状态。

---

## 6. 规划目录结构

```text
NyaBrowserBridge/
├── README.md
├── LICENSE                      # MIT License（个人与商业团队测试均无限制）
├── package.json                 # npm workspaces monorepo
├── docs/
│   ├── GOALS.md                 # 项目目标与产品需求
│   └── ARCHITECTURE.md          # 技术架构与开发路线
├── packages/
│   ├── shared/                  # 通信协议、双模定位器类型、快照模型、URL 安全校验
│   ├── hub-mcp/                 # 单例守护 Hub (127.0.0.1:43919) + stdio MCP Shim
│   └── extension/               # Chrome MV3 扩展（固定 key、Popup、Content Script、按需 CDP）
├── plugin/                      # Antigravity Plugin 模板
│   ├── plugin.json
│   ├── mcp_config.json          # 注册 nya-browser-bridge stdio 入口
│   ├── assets/
│   │   └── logo.svg
│   ├── agents/
│   │   └── nya-browser-runner.md# model: flash 高速浏览器 Subagent
│   ├── skills/
│   │   └── nya-browser/
│   │       └── SKILL.md         # 高速操作规范（优先 nya_batch + 紧凑快照）
│   └── rules/
│       └── AGENTS.md            # 外部浏览器路由分流与安全接管规则
└── scripts/
    ├── install.mjs              # 构建并安装到 ~/.gemini/config/plugins/nya-browser-bridge
    └── package-ext.mjs          # 打包可直接分发的扩展 zip
```

---

## 7. 分阶段里程碑（Roadmap）

### Phase 1 — MVP 高速核心闭环（立即可用）
- [ ] 搭建 TypeScript monorepo（`shared` / `hub-mcp` / `extension` / `plugin`）与固定公钥 `manifest.json`。
- [ ] 实现 **单例守护 Hub + 多进程 `stdio` MCP Shim**（解决多窗口/多 Subagent 并发）与一次性安全配对（`nya_pair`）。
- [ ] 实现 MV3 WebSocket 20s 心跳保活 + `chrome.alarms` 断线重连。
- [ ] 实现核心工具：`nya_profiles`、`nya_pair`、`nya_tabs`、`nya_snapshot`（含 `snapshotId`）、`nya_batch`（**含双模定位器 + React/Vue 原生 Setter 受控输入兼容**）。
- [ ] 完成 `plugin/` 最小套件（含 `rules/AGENTS.md` 防内置浏览器误抢占）与 `scripts/install.mjs`，跑通双 Chrome Profile 跨账号闭环联调。

### Phase 2 — 极简体验打磨（对标 ChatGPT 插件手感）
- [ ] 打磨极简扩展 Popup UI（连接状态灯、一键改别名、配对码展示、当前受控 Tab、高敏域名开关）。
- [ ] 页面顶部 Closed Shadow DOM 极细悬浮状态条 + 一键暂停/人工接管（`nya_takeover`）。
- [ ] 加入 `nya-browser-runner`（`model: flash`）专属高速 Subagent 与 `SKILL.md` 最佳实践调优。
- [ ] 补齐 `nya_eval`（`MAIN` world）、`nya_screenshot`、`nya_diagnostics`（Console/Network 异常摘要）、`nya_upload`（按需 CDP 文件上传）。

### Phase 3 — 复杂场景加固与分发
- [ ] 增强复杂 DOM 边界支持（开放/嵌套 Shadow DOM 穿透、同源 iframe 索引、`contenteditable` 富文本编辑器自动降级 CDP 输入）。
- [ ] 完善 Hub 与协议层自动化测试套件及打包发布脚本（`package-ext.mjs`）。
- [ ] 编写 2 分钟图文快速上手指南与常见问题排查手册。
