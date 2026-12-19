# Chrome 应用商店（Chrome Web Store）上架与自动发布指南

本文档包含 **NyaBrowserBridge** 上架 Chrome Web Store 所需的全部步骤、可直接复制粘贴的表单文案（含给审核员看的英文版 + 中文说明），以及 GitHub Actions 自动发版配置方法。

---

## 1. 上传哪个安装包？

运行以下命令生成 Chrome 应用商店专用包（会自动剥离 `manifest.json` 里的 `"key"` 字段）：

```bash
npm run package:cws
```

在开发者后台点击 **新增内容（New item）** 时，上传这个文件：
`release/nya-browser-bridge-ext-v0.1.0-cws.zip`

---

## 2. 「商品详情（Store Listing）」填写内容

### 扩展名称
`NyaBrowserBridge`

### 简短说明（最多 132 字符，已自动从 manifest 读取）
- 英文：`Connect external Chrome/Edge/Brave profiles to Google Antigravity for fast multi-account browser automation.`
- 中文（如果后台语言选简体中文）：`将本机 Chrome/Edge/Brave 浏览器与本地 MCP 代理连接，实现高速、安全的多账号浏览器自动化。`

### 详细介绍（中文版，如果商店语言选择“简体中文”可直接贴这段）
```text
NyaBrowserBridge 将你现有的 Chrome、Edge 或 Brave 浏览器配置（Profile）连接到运行在本机（127.0.0.1）的本地 MCP（Model Context Protocol）服务，让 AI 代理或开发者工具能够高速、安全地协助你操作真实浏览器。

核心特性：
• 多浏览器 / 多账号并行 — 支持同时配对多个浏览器与独立 Profile，并设置自定义别名（如 admin、buyer、测试号），轻松完成跨角色联调。
• 紧凑快照与批量执行 — 使用轻量级可交互元素编号快速理解页面，一次批量完成多步填表、点击与等待。
• 可视化控制与人工接管 — 受控标签页自带柔和边框、停靠光标与一键暂停/恢复；遇到登录密码、短信/2FA 验证码、人机校验或支付页面时，会主动交还给用户手动操作。
• 按需开发者诊断 — 仅在需要时通过 Chrome DevTools Protocol (CDP) 获取截图、控制台报错和失败网络请求。
• 纯本地、零上传 — 仅连接本机 127.0.0.1，每个 Profile 首次连接均需 6 位配对码授权，默认屏蔽银行/支付/密码管理器等敏感域名，绝不向任何外部服务器发送用户数据。

前置说明：
本扩展需配合开源本地服务 NyaBrowserBridge Hub 使用：
https://github.com/stevennight/NyaBrowserBridge
```

### 详细介绍（英文版，如果商店语言选择“English”可直接贴这段）
```text
NyaBrowserBridge connects your existing Chrome, Edge, or Brave browser profiles to a local Model Context Protocol (MCP) Hub running strictly on your own computer (127.0.0.1).

Key Features:
• Multi-Profile & Multi-Account Ready — Pair multiple browser profiles with custom aliases (e.g., admin, buyer, QA) and orchestrate cross-role workflows side by side.
• Compact Interactive Snapshots & Fast Batching — Inspect pages using lightweight indexed element refs and execute multi-step form fills, clicks, and waits in a single batch.
• Visual Control Overlay & Human Takeover — Always know when a tab is controlled via a subtle border, parked cursor, and one-click Pause/Resume. Sensitive login, 2FA, CAPTCHA, and payment steps hand control directly back to you.
• On-Demand Developer Diagnostics — Capture screenshots, console errors, and failed network requests via Chrome DevTools Protocol (CDP) only when requested.
• Local-First & Secure by Design — Connects exclusively to 127.0.0.1, requires explicit 6-digit pairing per profile, protects sensitive banking/payment domains by default, and sends zero data to external servers.

Requirement:
This extension is a companion to the open-source NyaBrowserBridge local MCP Hub:
https://github.com/stevennight/NyaBrowserBridge
```

### 分类与链接
- **分类（Category）**：`开发者工具（Developer Tools）`
- **语言（Language）**：`简体中文` 或 `English`（推荐选简体中文或英文均可；审核答辩建议用英文更稳妥）
- **官方网站（Homepage URL）**：`https://github.com/stevennight/NyaBrowserBridge`
- **支持网址（Support URL）**：`https://github.com/stevennight/NyaBrowserBridge/issues`
- **隐私权政策网址（Privacy Policy URL）**：`https://github.com/stevennight/NyaBrowserBridge/blob/main/PRIVACY.md`

### 宣传图片（已严格按 CWS 规范裁好，直接上传即可）
- **商店截图（1280×800）**：`docs/store-assets/screenshot-1280x800.jpg`
- **小型宣传图块（440×280）**：`docs/store-assets/promo-tile-440x280.jpg`

---

## 3. 「隐私权做法（Privacy Practices）」审核答辩（直接复制粘贴）

> 提示：Google 审核团队以英文审核为主，下面每项给出**直接可粘贴的英文原文**，并附上**中文含义说明**方便你核对。

### 单一用途说明（Single Purpose Description）
- 中文意思：作为纯本地（127.0.0.1）WebSocket 桥接扩展，将用户的浏览器配置连接到本机 NyaBrowserBridge MCP 自动化服务，用于开发者测试与多账号网页协作。
- **复制粘贴（英文）**：
```text
Act as a local-only WebSocket bridge (127.0.0.1) connecting the user's browser profile to their local NyaBrowserBridge MCP automation hub for developer testing and multi-account web workflows.
```

### 逐条权限理由（Permission Justifications）

1. **`tabs`**（列出/切换/新建/关闭标签页，并在执行本地指令前校验 URL 安全规则）
   ```text
   Required to list open tabs, switch focus, create/close tabs, and verify URL safety rules before executing local automation commands requested by the user's local MCP client.
   ```

2. **`tabGroups`**（将当前被本地自动化控制的标签页归入可视化标签组，方便用户辨识管理）
   ```text
   Required to visually group tabs currently controlled by an active local automation session so users can easily identify and manage automated tabs.
   ```

3. **`scripting`**（按需向用户指定的标签页注入本地内容脚本，用于抓取精简 DOM 快照、显示控制浮层以及执行点击/输入等交互）
   ```text
   Required to inject the local content script on demand into user-targeted tabs to generate compact interactive element snapshots, render the visual control/takeover overlay, and perform DOM interactions (click, fill, select, scroll).
   ```

4. **`storage`**（仅在本地 `chrome.storage.local` 保存 Profile 别名、本地端口、配对 Token、浮层开关及域名黑白名单）
   ```text
   Required to persist local-only settings in chrome.storage.local, including profile alias, local Hub port (127.0.0.1), pairing token, visual overlay toggle, and domain allowlist/blocklist.
   ```

5. **`alarms`**（作为 MV3 Service Worker 的轻量保活/重连兜底机制，当本地 Hub 重启后自动重连 `127.0.0.1`）
   ```text
   Required as a lightweight MV3 Service Worker fallback mechanism to reconnect the local WebSocket to 127.0.0.1 if the local Hub restarts.
   ```

6. **`debugger`**（按需通过 CDP 协议实现元素/整页截图、采集控制台与网络错误诊断、文件选择框上传以及不依赖 `eval` 的开发者表达式求值）
   ```text
   Required on demand via Chrome DevTools Protocol (CDP) to capture element/full-page screenshots, attach console and failed-network diagnostics for developers, set local files on file inputs, and evaluate developer expressions without unsafe eval.
   ```

7. **主机权限 `<all_urls>`**（开发者与测试人员需要在任意 localhost、测试环境及指定网站上运行自动化；默认拦截银行/支付等敏感站点，且仅在已配对会话显式指定的标签页注入）
   ```text
   Developers and QA engineers automate arbitrary localhost apps, staging environments, and third-party websites chosen by the user. Sensitive banking/payment domains are blocked by default, and scripts are only injected into tabs explicitly targeted by a paired local session.
   ```

8. **是否使用远程代码（Are you using remote code?）**
   - 勾选：**否，我不使用远程代码（No, I am not using remote code）**
   - 说明：所有 JS 代码（`background.js`、`content.js`、`popup.js`）均在打包时静态内嵌在扩展包中。

### 数据使用声明（Data Usage）
- 是否收集或向外部服务器传输用户数据：**全部不勾选**（所有通信仅停留在用户本机 `127.0.0.1`）。
- 勾选页面底部的 **3 项有限使用政策认证（Certifications）**。

---

## 4. 使用 GitHub Actions 自动发版（Chrome Web Store API v2 + 服务账号）

仓库已内置两个工作流：
- `.github/workflows/ci.yml`：每次推送到 `main` 或发起 PR 时，自动执行构建、类型检查、单元测试，并校验 CWS 包不含 `manifest.key`（无需任何密钥）。
- `.github/workflows/release-cws.yml`：推送 `v*` 版本标签（例如 `v0.1.1`）或手动在 GitHub Actions 页面点击 **Run workflow** 时，自动打包、创建 GitHub Release，并通过 `scripts/publish-cws.mjs`（Chrome Web Store API v2）自动上传草稿或提交审核。

### 只需配置 1 个 GitHub Secret

`CWS_PUBLISHER_ID`（`4f367267-78e9-4825-afdf-51e54b818202`）和 `CWS_ITEM_ID`（`lbcjjnfgjlalhapkgekgmicbamlnggan`）已内置为默认值（也支持在仓库 Variables 中按需覆盖），你只需在仓库 **`Settings -> Secrets and variables -> Actions -> New repository secret`** 添加：

| Secret 名称 | 说明 |
| --- | --- |
| `CWS_SERVICE_ACCOUNT_JSON` | Google Cloud 服务账号的 JSON 私钥全文（该服务账号邮箱需已添加到 Chrome 应用商店开发者后台 →「账号」） |

#### 如果之前的 JSON 私钥找不到了怎么办？
**不需要新建服务账号**，也不影响 `NyaPassword-chrome` 原来的自动发版：
1. 打开 [Google Cloud Console → IAM 和管理 → 服务账号](https://console.cloud.google.com/iam-admin/serviceaccounts)
2. 点进你之前为 Chrome 应用商店建好的那个服务账号
3. 切到 **密钥（Keys）** 标签页 → **添加密钥（Add key）→ 创建新密钥（Create new key）→ JSON**
4. 将刚下载的 `.json` 文件完整内容粘贴到本仓库的 `CWS_SERVICE_ACCOUNT_JSON` Secret 即可（同一服务账号最多可共存 10 个有效私钥，旧项目的密钥继续有效）。

配置完成后，以后改完版本号推送标签（例如 `git tag v0.1.1 && git push origin v0.1.1`），或在 GitHub Actions 手动运行 `Release & Publish Chrome Web Store`，即可全自动完成打包与上架提交。
