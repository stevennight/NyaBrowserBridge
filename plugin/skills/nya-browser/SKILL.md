---
name: nya-browser
description: Fast external multi-browser automation workflow using NyaBrowserBridge (nya_snapshot, nya_batch, multi-profile routing, pairing, diagnostics, and human takeover).
---

# NyaBrowserBridge Fast Automation Skill

Use this workflow whenever controlling external browsers through the `nya_*` tools.

## 1. Check & Pair Profiles

- Call `nya_profiles` to inspect online and pending browser profiles.
- If a new Chrome/Edge/Brave profile shows as `pending`, ask the user for the 6-digit code shown in the extension popup (or call `nya_pair` directly when only one browser is pending), optionally passing a friendly `alias` (e.g. `admin`, `buyer`).

## 2. Inspect with Compact Snapshots

- Call `nya_snapshot` on the target `profile` (and `tabId` if known).
- Use `scopeSelector` (e.g. `"dialog"`, `".modal"`, `"table"`) on dense pages to keep snapshots tiny.
- Save the returned `SNAPSHOT_ID` (e.g. `snap_14`) and pass it to `nya_batch` whenever you use numeric `ref` locators so stale snapshots are caught safely.

## 3. Combine Steps with `nya_batch`

Instead of calling one tool per click/fill, bundle the entire interaction into one `nya_batch` call:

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
    { "op": "wait_for", "text": "确认提交", "timeoutMs": 4000 },
    { "op": "click", "role": "button", "text": "确定" },
    { "op": "wait_for", "text": "下单成功", "timeoutMs": 6000 }
  ],
  "returnSnapshot": true
}
```

### Dual-Mode Locators
- **`ref`**: Fastest for elements already present in the current `snapshotId`.
- **Semantic / CSS** (`role`, `text`, `exact`, `placeholder`, `label`, `selector`, `index`): Ideal for elements that appear **after** an earlier step (modals, toasts, dropdown menus, next page). Supports `>>` in `selector` to pierce open Shadow DOM.

### Failure Handling
- `nya_batch` stops on the first failing step and returns `{ completedSteps, failedStep, error, currentSnapshot }`.
- Use the returned `currentSnapshot` directly to recover without making a separate `nya_snapshot` call.

## 4. Advanced Tools (On-Demand)

- **`nya_eval`**: Run a JS expression in the page `MAIN` world (bypasses strict CSP `eval` restrictions). Pass `useCdp: true` if needed.
- **`nya_screenshot`**: Capture a viewport, element (`selector`/`ref`), or `fullPage` screenshot only when visual verification is required.
- **`nya_diagnostics`**: Read console messages and failed network requests (4xx/5xx/CORS). Pass `attachCdp: true` on the first call to enable full CDP capture. Failed 4xx/5xx text/JSON response bodies are automatically cached; inspect headers + request/response body on-demand with `nya_diagnostics({ requestId })` (or pass `includeAllRequests: true` / `urlFilter` / `resourceTypes: ["XHR", "Fetch"]` to inspect successful API calls too).
- **`nya_upload`**: Attach local files to an `<input type="file">` via on-demand CDP.
- **`nya_takeover`**: Pause and display a top banner asking the user to manually finish login, 2FA, CAPTCHA, or payment. Wait for resume, then continue seamlessly.
- **Release on finish**: While a tab is controlled, the glowing border, status pill, and parked cursor stay visible across turns. Always call `nya_tabs({ action: "detach", profile, tabId })` when done (unless closing the tab) to release control and dismiss the overlay.
