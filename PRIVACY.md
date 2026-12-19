# NyaBrowserBridge 隐私政策 / Privacy Policy

最后更新 / Last updated: 2026-12-20

---

## 中文版

**NyaBrowserBridge**（以下简称“本扩展”）是一款开源的开发者浏览器自动化桥接扩展，仅用于将用户本机的 Chromium 系浏览器（Chrome、Edge、Brave、Arc）连接到运行在**同一台电脑本地回环地址（`127.0.0.1`）**上的本地 MCP（Model Context Protocol）服务。

### 1. 数据收集与传输

- **无远程服务器、无统计埋点、无数据追踪**：本扩展**不会**向开发者或任何第三方远程服务器发送、出售或共享你的浏览历史、网页内容、Cookie、账号凭据或任何个人数据。
- **严格仅限本机通信（`127.0.0.1`）**：由你本地 AI 助手或开发工具发起的所有操作指令、精简 DOM 快照、诊断日志和截图，均仅在本机浏览器与本地 NyaBrowserBridge Hub 进程之间通过 `ws://127.0.0.1:<port>/ext` 传输，绝不离开你的设备。
- **强制手动配对授权**：每个浏览器 Profile 首次连接本地 Hub 时，必须经过用户确认一次性 6 位配对码后才会建立授权，未授权前不接受任何控制指令。

### 2. 本地存储

本扩展仅使用 `chrome.storage.local` 在你的本机保存必要配置：
- Profile 别名、本地 Hub 端口（`127.0.0.1`）及本机配对 Token；
- 用户偏好设置（控制浮层开关、暂停状态、自定义域名白名单/黑名单）。

上述数据仅存储于本地浏览器，不会上传至任何服务器。

### 3. 敏感域名保护与人工接管

- 默认拦截主流银行、支付平台及密码管理器等高敏感域名。
- 本扩展绝不尝试绕过登录密码、短信/2FA 验证、人机校验（CAPTCHA）或支付流程；遇到敏感环节会弹出人工接管提示栏，交由用户亲自完成。

### 4. 权限用途说明

本扩展申请的所有浏览器权限仅用于响应用户本地发起的自动化任务：
- `tabs` 与 `tabGroups`：列出、切换、打开、关闭及分组受控标签页。
- `scripting` 与 `<all_urls>`：按需向用户指定的标签页注入内容脚本与可视化控制浮层，以生成精简交互快照并执行页面操作。
- `debugger`：仅在按需调用时通过 Chrome DevTools Protocol (CDP) 完成元素/整页截图、采集控制台/网络报错诊断、文件上传以及安全表达式求值。
- `storage` 与 `alarms`：保存本地配置并在本地 Hub 重启时可靠重连 `127.0.0.1`。

### 5. 开源与联系方式

本扩展全部源码公开可审计：
https://github.com/stevennight/NyaBrowserBridge

如有任何隐私或安全问题，请通过 GitHub Issues 联系我们：
https://github.com/stevennight/NyaBrowserBridge/issues

---

## English Version

NyaBrowserBridge ("the Extension") is an open-source developer browser automation bridge that connects your local Chromium-based browser profiles (Chrome, Edge, Brave, Arc) to a **local** Model Context Protocol (MCP) Hub running strictly on your own computer (`127.0.0.1`).

### 1. Data Collection & Transmission

- **No remote servers, no analytics, no tracking**: The Extension does **not** transmit, sell, or share any browsing history, page content, cookies, credentials, or personal data to the developer or any third-party remote server.
- **Local-only communication (`127.0.0.1`)**: All commands, compact DOM snapshots, diagnostics, and screenshots requested by your local AI/developer client stay strictly on localhost (`ws://127.0.0.1:<port>/ext`) between the Extension and your local NyaBrowserBridge Hub process.
- **Explicit pairing required**: Every browser profile must be explicitly paired with your local Hub using a one-time 6-digit pairing code before any automation command is accepted.

### 2. Local Storage

The Extension uses `chrome.storage.local` solely to persist local configuration on your device:
- Profile alias, local Hub port (`127.0.0.1`), and pairing token
- User preferences (visual overlay toggle, pause state, domain allowlist/blocklist)

No stored data leaves your machine.

### 3. Sensitive Domains & Human Takeover

- Sensitive banking, payment, and password-manager domains are blocked by default.
- The Extension never attempts to bypass logins, 2FA, CAPTCHAs, or payment flows; it provides a Human Takeover banner so the user completes sensitive steps manually.

### 4. Permissions Usage

- `tabs` & `tabGroups`: List, focus, open, close, and group tabs controlled by the local automation session.
- `scripting` & `<all_urls>`: Inject the on-demand content script and visual control overlay into user-selected tabs to capture interactive element snapshots and execute batch DOM actions.
- `debugger`: Attach Chrome DevTools Protocol (CDP) on demand for element/full-page screenshots, console/network diagnostics, file uploads, and CSP-safe expression evaluation.
- `storage` & `alarms`: Save local pairing/settings and maintain reliable WebSocket reconnection to `127.0.0.1`.

### 5. Open Source & Contact

Source code: https://github.com/stevennight/NyaBrowserBridge  
Issues & contact: https://github.com/stevennight/NyaBrowserBridge/issues
