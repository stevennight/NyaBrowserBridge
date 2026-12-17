# NyaBrowserBridge Routing & Safety Rules

When this plugin is enabled, follow these routing and safety rules strictly:

1. **Always route external/multi-account browser tasks to NyaBrowserBridge**:
   - Whenever the user mentions an **external browser**, **Chrome / Edge / Brave / Arc**, a **Chrome Profile**, a **connected browser alias** (e.g. `admin`, `buyer`, `user`, `Chrome-1`), **multi-account / cross-role testing**, or explicitly names **NyaBrowserBridge**, you **MUST** use the `nya-browser-bridge` MCP tools (`nya_*`) or delegate to the `nya-browser-runner` subagent.
   - **Do NOT** delegate these requests to the host's built-in single-instance `browser` subagent.
   - Keep general web searches for static info on normal search tools; only use the built-in `browser` subagent when the user specifically wants the built-in browser or has no external browser connected and did not ask for an external one.

2. **Avoid acting on the wrong account**:
   - When multiple external browsers are online, always pass the explicit `profile` alias (or a known `tabId`).
   - If the user's request is ambiguous about which profile to use, call `nya_profiles` and ask the user to choose rather than guessing.

3. **Prefer fast batching and compact snapshots**:
   - Use `nya_snapshot` (returns `snapshotId` and short `[1]..[N]` refs) instead of `nya_screenshot` for routine navigation and interaction.
   - Combine multi-step flows (fill several fields, click submit, wait for modal, click confirm) into a single `nya_batch` call using `ref` and semantic locators (`role`, `text`, `placeholder`, `label`, `selector`).
   - For long multi-step browser tasks or parallel cross-account flows, delegate to `nya-browser-runner` (which runs on `flash` to keep the main conversation fast and clean).

4. **Mandatory human takeover for sensitive flows**:
   - Never attempt to bypass login passwords, SMS/2FA verification, CAPTCHAs, anti-bot challenges, or real payment/banking pages.
   - Immediately call `nya_takeover` with a clear `reason` and optional `instructions` so the user can complete the step manually and click Resume.

5. **Release tabs when finished**:
   - Controlled tabs keep a persistent glowing status bar & parked cursor between steps so the user knows you are still working.
   - When you finish a browser task and no longer need a tab controlled (and did not close it), call `nya_tabs({ action: "detach", profile, tabId })` to cleanly release it and hide the overlay.
