# RFC 0006: Authenticated Local Write Bridge (Safe CRUD for Focus, Plan, Analytics)

## 1. Status & goal

**Status:** Draft (Desktop-only; `mobile/` is out of scope; depends on [RFC 0005](./0005-local-mcp-server-readonly.md))

This RFC adds an authenticated local loopback bridge inside the running `myOKR` desktop app so the TypeScript MCP server can perform CRUD operations across `Focus`, `Plan`, and `Progress` (Analytics). All writes flow through the desktop app's single Automerge `updateQueue` so CRDT integrity, live UI updates, and Dropbox sync stay 100% intact.

## 2. Why

Read-only MCP (RFC 0005) lets an AI analyze goals, but the user still has to copy-paste suggested tasks, objectives, habit ticks, and weekly review drafts back into `myOKR`.

Writing directly to `myokr-data.automerge` from an external MCP process is unsafe while the desktop app is open: `src/lib/automerge-storage.ts` treats its in-memory `currentDoc` and `persistedBuffer` as the single runtime source of truth (Persistence Rule 1 and Incident Playbook #1). External disk writes break the incremental chunk baseline and cause silent data loss on the next save. Routing writes through the running desktop app solves this cleanly.

## 3. How it works

When the user enables the local bridge, `src-tauri` (Rust) listens on `127.0.0.1` with a per-install bearer token and writes the ephemeral port to a local runtime file. The MCP server forwards every write tool call over localhost; Rust forwards the validated request to the WebView, which runs the mutation inside `updateAutomergeDoc` and replies with the saved record.

```mermaid
sequenceDiagram
  actor User
  participant AI as AI client (Claude / Cursor)
  participant MCP as mcp-server/ (TypeScript stdio)
  participant Rust as src-tauri/ Local Bridge (127.0.0.1)
  participant Web as WebView Single Writer (updateAutomergeDoc)

  User->>AI: "Add 2 tasks for KR X and save my weekly review draft"
  AI->>MCP: call_tool("plan_create_task", ...)
  MCP->>Rust: POST http://127.0.0.1:<port>/v1/write (Bearer token)
  alt myOKR desktop app is closed
    MCP-->>AI: Error: "myOKR desktop app is not running. Open myOKR and retry."
  else myOKR desktop app is running (window or tray)
    Rust->>Rust: Verify token, reject Origin header, check rate limit
    Rust->>Web: emit("mcp-write-request", { requestId, op, params })
    Web->>Web: Validate payload -> updateAutomergeDoc (Rule 1, 7, 11)
    Web->>Web: Dispatch myokr-data-synced (UI updates live)
    Web->>Rust: invoke("mcp_write_response", { requestId, result })
    Rust-->>MCP: 200 OK (saved entity JSON)
    MCP-->>AI: Structured result
  end
```

### Write CRUD tool surface (grouped by the 3 sections)

| Section | Create & Update tools | Delete tools (guarded) | Deliberate boundaries |
|---|---|---|---|
| **Focus** | `focus_update_day_plan` (queue/reorder/skip task IDs in today's `TodayPlan`), `focus_create_habit`, `focus_update_habit` (name, status, target), `focus_toggle_habit_tick` (log/unlog a date) | `focus_delete_habit` | Live Pomodoro `Session` timer start/pause stays user-driven in the app; `focus_update_day_plan` touches only `localStorage` `myokr_today_plan`. |
| **Plan** | `plan_create_task`, `plan_update_task` (title, `Notes`, bucket, category, dueDate, estimate, `keyResultId`, complete/reopen, todos, comments), `plan_create_cycle`, `plan_clone_cycle`, `plan_create_objective`, `plan_update_objective`, `plan_create_key_result`, `plan_update_key_result` (title, target, `completionMode`, manual value, `habitId`, `Confidence`) | `plan_delete_task`, `plan_delete_objective`, `plan_delete_key_result`, `plan_delete_cycle` | `plan_delete_cycle` enforces the same rule as `OKRApp.tsx` (future empty cycles only). Derived KR `currentValue` cannot be overwritten directly; only `manual` KRs accept manual values. |
| **Analytics / Progress** | `analytics_save_review_draft` (create or update a `Draft review`: entries, `Confidence`, `Reflect` prompts), `analytics_link_unlinked_tasks` (assign `keyResultId` via `assignTaskKeyResults`) | `analytics_delete_review_draft` (unfinished drafts only) | **Draft-first rule:** MCP can never stamp `completedAt` to finish a `Weekly review` — the user checks and clicks Finish in `myOKR`. Completed `DailyRecord` Pomodoro history is append-only and read-only. |

### Behavior when `myOKR` desktop app is closed

- **Reads (RFC 0005):** Continue working directly from `myokr-data.automerge` on disk.
- **Writes (this RFC):** Fail fast with a clear, actionable message: `"myOKR desktop app is not running. Open myOKR (or keep it minimized to tray) and retry."` No offline write queue is created, keeping single-writer guarantees absolute.

### Module boundaries

- **`src-tauri/src/mcp_bridge.rs` (Rust):** Lightweight `tokio::net::TcpListener` bound strictly to `127.0.0.1:0` (ephemeral OS-assigned port) + minimal HTTP/1.1 JSON parser (no heavy web framework required). Manages pending `oneshot` channels keyed by `requestId` with a 5-second timeout, exposes `#[tauri::command] mcp_write_response`, and cleans up the runtime lockfile on shutdown.
- **`src/lib/mcp-write-handler.ts` (WebView TypeScript):** Registered once in `App.tsx`. Listens to `mcp-write-request`, validates every parameter with strict bounds, executes **in-place** Automerge mutations (Rule 11), dispatches `myokr-data-synced`, and invokes `mcp_write_response`.
- **`mcp-server/src/bridge-client.ts` (MCP Server):** Reads runtime port file + bearer token from local config/env and forwards write tool calls to `127.0.0.1:<port>/v1/write`.

## 4. Data

- **Automerge CRDT (`AppState`):** Zero schema changes. Every write mutates existing `cycles`, `objectives`, `keyResults`, `reviews`, `tasks`, and `habits` arrays in place via `updateAutomergeDoc`.
- **Runtime discovery file (device-local, never synced):** `mcp-bridge.json` inside Tauri AppData (`0600` permissions on macOS/Linux):
  ```json
  { "port": 54321, "pid": 12345, "version": 1 }
  ```
  Removed cleanly on graceful exit; stale files are detected via connection refusal and ignored.
- **Bearer token (secret, never in Automerge):** 256-bit random token stored in the OS keychain via existing `keyring` (`service: "myokr"`, key `"mcp_bridge_token"`), never written to `AppState` or uploaded to Dropbox (Persistence Rule 8).
- **Mobile (`mobile/`):** Out of scope. Existing CRDT shapes stay unchanged.

## 5. Safety

- **Single-writer CRDT guarantee (Rules 1, 2, 7, 11):** Every mutation runs inside `updateAutomergeDoc`, passes through `sanitizeForAutomerge`, settles within a 5-second timeout (never stalling `updateQueue`), and uses in-place array updates (`push`, index update, or `splice` by ID — never `d.tasks = snapshot`).
- **Localhost-only + browser CSRF/DNS-rebinding defense:**
  - Bind strictly to `127.0.0.1` (never `0.0.0.0`).
  - Require constant-time `Authorization: Bearer <token>` validation on every request.
  - Reject any request containing an `Origin` header (`403 Forbidden`) so malicious websites open in a browser cannot reach localhost endpoints.
  - Enforce a strict `Host` header check (`127.0.0.1:<port>` only).
- **Guarded deletes & blast-radius limits:**
  - Every `*_delete_*` tool requires an explicit `confirm: true` argument and deletes **at most one entity by exact ID** (no bulk deletes, no wildcard filters).
  - `plan_delete_objective` rejects deletion if child key results exist unless `cascadeKeyResults: true` is explicitly passed.
  - `analytics_delete_review_draft` refuses to delete any review with `completedAt` set.
  - No tool may delete `DailyRecord` focus history, trigger `compactDoc`, or modify Dropbox credentials.
- **Abuse & loop budgets:**
  - Rate limit: max `30` write calls per minute inside `mcp_bridge.rs` (`429 Too Many Requests` when exceeded, protecting against runaway agent loops).
  - Payload cap: max `64 KB` request body, max `10` tasks created per batch/minute burst, bounded string lengths matching UI limits.
- **Opt-in by default:** The write bridge is **disabled by default** until the user toggles it on in `Settings` ([RFC 0007](./0007-mcp-setup-ui-and-packaging.md)).

## 6. Open questions

1. **Delete toggle granularity:** Should `Settings` ([RFC 0007](./0007-mcp-setup-ui-and-packaging.md)) offer a separate checkbox `"Allow AI to delete items"` (default off even when writes are enabled), or is per-call `confirm: true` plus AI client tool-approval prompts sufficient?
2. **Finishing a `Weekly review`:** Keep `analytics_save_review_draft` strictly draft-only so the user always clicks Finish in `myOKR`, or also expose `analytics_reopen_review`?
3. **Window-hidden / tray WebView responsiveness:** On macOS/Windows when `myOKR` is minimized to tray (`hide_window`), verify whether WKWebView / WebView2 throttles JS event delivery to `mcp-write-request` and whether a 5-second bridge timeout stays reliable while hidden.

## 7. Build steps

1. **Add in-place CRUD helpers across storage libs (`src/lib/pomodoro-storage.ts`, `src/lib/okr-storage.ts`, `src/lib/habit-storage.ts`):** Implement single-item in-place create/update/delete helpers (Rule 11) + regression tests proving concurrent edits are never lost.
2. **Build `src-tauri/src/mcp_bridge.rs`:** Implement the `127.0.0.1:0` loopback listener, keychain token lookup, `Origin`/`Host`/bearer checks, rate limiter, `mcp-bridge.json` lifecycle, and `mcp_write_response` command with Rust unit tests.
3. **Wire WebView handler (`src/lib/mcp-write-handler.ts`, `src/App.tsx`):** Validate payloads, dispatch to Rule-11 storage helpers, fire `myokr-data-synced`, and return structured responses; add Playwright tests using mocked bridge events.
4. **Register CRUD write tools in `mcp-server/`:** Add `bridge-client.ts` and register `focus_*`, `plan_*`, and `analytics_*` write tools with Zod schemas, closed-app error handling, and end-to-end integration tests against a running local bridge.
