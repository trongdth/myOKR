# RFC 0006: Authenticated Local Write Bridge (Safe CRUD for Focus, Plan, Analytics)

## 1. Status & goal

**Status:** Implementing (Desktop-only; `mobile/` is out of scope; depends on [RFC 0005](./0005-local-mcp-server-readonly.md))

This RFC adds an authenticated local loopback bridge inside the running `myOKR` desktop app so the TypeScript MCP server can perform CRUD operations across `Focus`, `Plan`, and `Progress` (Analytics), plus live `Day plan` / `Active Task` read parity (`GET /v1/state/focus`). All CRDT writes flow through the desktop app's single Automerge `updateQueue` so CRDT integrity, live UI updates, and Dropbox sync stay 100% intact.

## 2. Why

Read-only MCP (RFC 0005) lets an AI analyze goals, but the user still has to copy-paste suggested tasks, objectives, habit ticks, and weekly review drafts back into `myOKR`, and `focus_get_day_plan` cannot read device-local `TodayPlan` (`myokr_today_plan`) or `Active Task` (`myokr_timer_state`) while the desktop app is open.

Writing directly to `myokr-data.automerge` from an external MCP process is unsafe while the desktop app is open: `src/lib/automerge-storage.ts` treats its in-memory `currentDoc` and `persistedBuffer` as the single runtime source of truth (Persistence Rule 1 and Incident Playbook #1). External disk writes break the incremental chunk baseline and cause silent data loss on the next save. Routing writes through the running desktop app solves this cleanly.

## 3. How it works

When the user enables the local bridge, `src-tauri` (Rust) binds a `hyper` HTTP/1.1 server strictly to `127.0.0.1:0` with a per-session 256-bit CSPRNG bearer token and atomically writes the runtime discovery file + token to a sibling directory outside the WebView's `AppData` filesystem scope (`0700`/`0600` + `O_NOFOLLOW` on POSIX; `%LOCALAPPDATA%` user-profile inherited ACLs + `share_mode(0)` lock on Windows, with explicit Windows user-SID DACL hardening left as future Windows work). Before sending the bearer token, `mcp-server` verifies the listener via `GET /v1/hello` HMAC challenge-response (and re-verifies `/v1/hello` on cached connections) to defeat port-squatting. Rust forwards validated requests over a `tauri::ipc::Channel` (`mcp_webview_ready` handshake) to the WebView, which validates `deadlineEpochMs` (`12s` budget below Rust's `15s` wait timeout) and concurrency-safe `idempotencyKey`, runs the mutation inside `updateAutomergeDocWithDeadline` using Rule-11 in-place helpers, dispatches `myokr-data-synced`, and replies with `{ ok: true, data }` (unwrapped by `bridge-client.ts` into the flat tool result).

```mermaid
sequenceDiagram
  actor User
  participant AI as AI client (Claude / Cursor)
  participant MCP as mcp-server/ (TypeScript stdio)
  participant Disc as 0600 Runtime Dir (mcp-bridge.json + .lock)
  participant Rust as src-tauri/ Local Bridge (hyper 127.0.0.1:0)
  participant Web as WebView Single Writer (updateAutomergeDocWithDeadline)

  User->>AI: "Add 2 tasks for KR X and save my weekly review draft"
  AI->>MCP: call_tool("plan_create_task", ...)
  MCP->>Disc: Read { port, pid, instanceId, token }
  alt myOKR desktop app is closed or bridge disabled
    MCP-->>AI: Error: "myOKR desktop app is not running (or local bridge disabled). Open myOKR and retry."
  else myOKR desktop app is running (window or tray)
    MCP->>Rust: GET /v1/hello?nonce=...
    Rust-->>MCP: { instanceId, hmac } (anti-port-squatting check)
    MCP->>Rust: POST http://127.0.0.1:<port>/v1/write (Bearer token, Content-Type: application/json)
    Rust->>Rust: Reject Origin/Referer/Sec-Fetch, verify Host + constant-time Bearer, check post-auth rate limit & delete toggle
    Rust->>Web: Channel::send({ requestId, deadlineEpochMs, kind, op, params })
    Web->>Web: Check idempotencyKey + deadlineEpochMs -> Rule-11 updateAutomergeDocWithDeadline
    Web->>Web: Dispatch myokr-data-synced (UI rebases live)
    Web->>Rust: invoke("mcp_write_response", { requestId, result })
    Rust-->>MCP: 200 OK ({ ok: true, data: ... }, unwrapped by client)
    MCP->>MCP: clearLoaderCache()
    MCP-->>AI: Flat structured result
  end
```

### Write CRUD & Live Read tool surface (grouped by the 3 sections)

| Section | Read / Create & Update tools | Delete tools (gated + guarded) | Deliberate boundaries |
|---|---|---|---|
| **Focus** | `focus_get_day_plan` (live `TodayPlan` + `Active Task` via `GET /v1/state/focus` when bridge is on; falls back to RFC 0005 `disk_ranked` when closed), `focus_update_day_plan` (`set_plan`, `pin_first`, `add_tasks`, `skip_tasks`, `reset_auto`), `focus_create_habit`, `focus_update_habit` (`name`, `status`), `focus_set_habit_tick` (idempotent `ticked: boolean`, rejects future dates `> today`) | `focus_delete_habit` (atomically converts linked `habit` KRs to `manual` and freezes current count) | `Habit` has no `target` field (targets belong on `KeyResult.targetValue`). Live Pomodoro `Session` timer start/pause stays user-driven in the app; `focus_update_day_plan` normalizes through `buildTodayList` (`MAX_CARDS = 5`), rejects non-local `today`/`date` values and empty `set_plan { taskIds: [] }` (requiring `reset_auto`), and keeps an active running focus task visible (even clearing stale prior skips) unless `respectRunningFocus: false`. |
| **Plan** | `plan_create_task`, `plan_update_task` (patch fields + itemized `todoOps`/`commentOps`, `allowClearNotes`, `expectedUpdatedAt`), `plan_create_cycle`, `plan_clone_cycle`, `plan_create_objective`, `plan_update_objective`, `plan_create_key_result`, `plan_update_key_result` (title, target, `completionMode` + synced `unit`, manual `currentValue`, `habitId`, `Confidence`) | `plan_delete_task` (blocked if `completedPomodoros > 0` or `DailyRecord.sessions` references task), `plan_delete_objective` (requires `cascadeKeyResults: true` if KRs exist — deleting the objective and all child KRs while clearing task `keyResultId` links), `plan_delete_key_result` (clears task `keyResultId` links), `plan_delete_cycle` | `plan_delete_cycle` enforces future empty cycles only **and** blocks deleting the active `resolveTodayCycle` (month-end rollover) or any cycle referenced by `reviews`. Derived KR `currentValue` cannot be overwritten directly; only `manual` KRs accept manual values. |
| **Analytics / Progress** | `analytics_save_review_draft` (merge entries/prompts on finished weeks only; recomputes `pomodoroStats` & live derived KR values), `analytics_link_unlinked_tasks` (assign `keyResultId` for unlinked/other-cycle tasks via hardened `assignTaskKeyResults`) | `analytics_delete_review_draft` (unfinished drafts only) | **Draft-first rule:** MCP can never stamp `completedAt` to finish a `Weekly review` and does **not** expose `analytics_reopen_review` — finishing/reopening stays user-driven in `myOKR`. Completed `DailyRecord` Pomodoro history is append-only and read-only. |

### Behavior when `myOKR` desktop app is closed

- **Reads (RFC 0005):** Continue working directly from `myokr-data.automerge` on disk (`focus_get_day_plan` falls back to `source: "disk_ranked"`).
- **Writes (this RFC):** Fail fast with a clear, actionable message: `"myOKR desktop app is not running (or the local write bridge is disabled in Settings). Open myOKR, enable the local bridge, and retry."` No offline write queue is created, keeping single-writer guarantees absolute.

### Module boundaries

- **`src-tauri/src/mcp_bridge.rs` (Rust):** `hyper` HTTP/1.1 server bound strictly to `127.0.0.1:0` with `500 ms` read timeouts, `256 KB` body cap, `12s` WebView `deadlineEpochMs` budget below a `15s` Rust wait timeout (`oneshot` keyed by 128-bit `requestId`, reporting ambiguous outcome rather than false cancellation on 504), `GET /v1/hello` HMAC challenge, `GET /v1/state/focus`, `POST /v1/write`, post-auth sliding-window rate limiter, delete toggle gate (covering `*_delete_*` and destructive sub-ops), macOS App Nap suppression (`NSProcessInfo`), exclusive `mcp-bridge.lock` + atomic runtime discovery file outside WebView `AppData` scope, and `RunEvent::Exit` cleanup.
- **`src-tauri/src/lib.rs`:** Locks `secure_get`/`secure_set`/`secure_delete` to `DROPBOX_KEYS` only, registers `tauri-plugin-single-instance`, replaces macOS default `PredefinedMenuItem::quit` with a custom `"app-quit"` (`CmdOrCtrl+Q`) item routed through `.on_menu_event` alongside Tray `Quit` (`"tray-quit"`) and hooks macOS `applicationShouldTerminate:` (Dock `Quit`) plus `RunEvent::ExitRequested` so all quit paths flow through `app-quit-requested` -> `flushAutomergeQueue(5000)` -> `quit_app` (with `5.5s` watchdog), and mounts `mcp_bridge` commands & `RunEvent::Exit` cleanup.
- **`src/lib/mcp-write-validation.ts` (Pure TS):** Shared bounds, date checks, and canonicalized `>160`-char ID resolution (`tsconfig.pure.json`).
- **`src/lib/mcp-write-handler.ts` & `src/App.tsx` (WebView TypeScript):** Registered once via `mcp_webview_ready` `Channel` (StrictMode & HMR safe). Enforces `idempotencyKey` cache and `deadlineEpochMs` pre-mutation check inside `updateAutomergeDocWithDeadline`, calls Rule-11 `plainId()`-safe storage helpers, dispatches `myokr-data-synced`, and reconciles open modals/sessions (`SessionProvider`, `OKRApp`, `ReviewApp`, `ReviewWizard`, `TaskDetailModal`, `PlanDayModal`, `LinkSessionsModal`, `ObjectiveCard`).
- **`mcp-server/src/bridge-client.ts` (MCP Server):** Reads runtime port + token from the runtime discovery file (supporting `MYOKR_BRIDGE_PATH`), verifies `/v1/hello` HMAC on initial discovery and before reusing cached connections, unwraps `{ ok: true, data }` envelopes, auto-reloads once on `401` for zero-restart token rotation, clears `loader.ts` cache on successful writes, and routes live `focus_get_day_plan` + write tool calls.

## 4. Data

- **Automerge CRDT (`AppState`):** Zero schema changes. Every write mutates existing `cycles`, `objectives`, `keyResults`, `reviews`, `tasks`, and `habits` arrays in place via `updateAutomergeDocWithDeadline` using `plainId()` and `delete` for cleared optional fields.
- **Runtime discovery & secret file (device-local, never synced, outside WebView `AppData` scope):** Sibling dir `com.trongdth.myokr.bridge/mcp-bridge.json` (`.dev.bridge` in debug builds, overridable via `MYOKR_BRIDGE_PATH`), written atomically (`0700`/`0600` + `O_NOFOLLOW` on POSIX; user-profile ACLs + `share_mode(0)` on Windows) and paired with an exclusive lockfile `mcp-bridge.lock` that prevents multiple desktop bridge listeners from claiming the runtime directory:
  ```json
  { "version": 1, "port": 54321, "pid": 12345, "instanceId": "...", "token": "...", "deleteEnabled": false }
  ```
  Removed cleanly on `RunEvent::Exit` (after Tray `Quit`, macOS `Cmd+Q` / App Menu `Quit`, or Dock `Quit` flush completes); the MCP client detects stale/dead discovery files via socket errors (`ECONNREFUSED`) or `/v1/hello` HMAC failure (re-verified even on cached connections) without ever transmitting the bearer token.
- **Ephemeral bearer token (secret, never in Automerge, never in client env):** 256-bit random CSPRNG token generated per bridge session (`getrandom`), kept in Rust memory + the `0600` runtime file (not stored in `AppState`, `localStorage`, AI client JSON, or `keyring`).
- **`localStorage` preference (Rule 8):** `myokr_mcp_bridge_enabled` (`'true' | 'false'`, default `'false'`) controls auto-start. Delete access is not persisted; see the RFC 0007 amendment below.
- **Mobile (`mobile/`):** Out of scope. Existing CRDT shapes stay unchanged.

## 5. Safety

- **Single-writer CRDT guarantee (Rules 1, 2, 7, 11):** Every mutation runs inside `updateAutomergeDocWithDeadline`, passes through `sanitizeForAutomerge`, aborts cleanly before `Automerge.change` if `deadlineEpochMs` expires (`12s` WebView deadline budget under Rust's `15s` wait timeout), deduplicates retries via `(idempotencyKey, op, canonical params)` (`409 IDEMPOTENCY_CONFLICT` on parameter mismatch; caches `500 DISK_PERSIST_FAILED` after `BridgeDiskPersistError` so retries never duplicate committed in-memory writes), and uses `plainId()` + in-place array updates (and migrates existing UI callers in `OKRApp`, `SessionProvider`, `ReviewApp`, `HabitsApp` off whole-array `save*` overwrites).
- **Localhost-only + browser CSRF/DNS-rebinding + port-squatting defense:**
  - Bind strictly to `127.0.0.1:0` (never `0.0.0.0`).
  - `GET /v1/hello` HMAC challenge-response before sending `Authorization: Bearer <token>`.
  - Constant-time SHA-256 `Authorization: Bearer <token>` validation on every protected request.
  - Reject any request containing `Origin`, `Referer`, or `Sec-Fetch-*` headers (`403 Forbidden`), require `Content-Type: application/json` on `POST`, reject `Transfer-Encoding: chunked` / duplicate `Content-Length` (`400`), and enforce a single `Host: 127.0.0.1:<port>` header (`403`).
- **Guarded deletes & blast-radius limits:**
  - Every `*_delete_*` tool **and** destructive sub-operations (`plan_update_task` with `todoOps.removeIds`/`commentOps.removeIds`, `focus_update_day_plan` with `reset_auto`/`reset` or empty `set_plan { taskIds: [] }`) require the live Settings opt-in enforced in Rust (`403 DELETE_DISABLED`) and WebView, **and** explicit `confirm: true` (`set_plan { taskIds: [] }` is also rejected when enabled with guidance to use `reset_auto`). RFC 0007 amended this gate: a bridge starts with delete OFF, the permission can be enabled only while running, stopping drops it (including for new requests on already-accepted connections; only requests authorised before stop may finish), and it is never written to `localStorage`. Rust includes the current authority in each WebView envelope. Single-entity delete tools remove one entity by exact ID, while `plan_delete_objective { cascadeKeyResults: true }` cascades across all child key results of that objective.
  - `plan_delete_task` rejects deletion if `completedPomodoros > 0` or `DailyRecord.sessions` references the task (preserving historical derived KR integrity).
  - `plan_delete_objective` rejects deletion if child key results exist unless `cascadeKeyResults: true` is explicitly passed (in which case it deletes both the objective and all child key results), and clears `task.keyResultId` links on deleted KRs.
  - `analytics_delete_review_draft` refuses to delete any review with `completedAt` set.
  - No tool may delete `DailyRecord` focus history, trigger `compactDoc`, or modify Dropbox credentials.
- **Abuse & loop budgets:**
  - **Post-auth** rate limit inside `mcp_bridge.rs`: max `30` write calls/min + `10` creates/min burst (`429 Too Many Requests`).
  - Payload cap: max `256 KB` request body (accommodating `32,000`-char task `Notes`), bounded pure-TS string/numeric limits aligned with RFC 0005 and `PomoEstimatePopover` (`0..20` pomos).
- **Opt-in by default:** The write bridge (`myokr_mcp_bridge_enabled`) is **disabled by default** and remembered for auto-start. Delete tools are **disabled on every bridge start** and must be enabled again while it is running (RFC 0007).

## 6. Settled decisions (from adversarial reviews & `/grilling`)

1. **Delete toggle granularity:** Separate `"Allow AI to delete items"` gate, default `false` even when the write bridge is enabled. RFC 0007 made it session-only: it resets on every bridge stop/start and is never persisted. It is enforced in Rust (`403`) and WebView alongside `confirm: true`.
2. **Finishing / reopening a `Weekly review`:** Keep `analytics_save_review_draft` strictly draft-only (`isFinishedWeek` required; error if `completedAt` set) and **do not** expose `analytics_reopen_review`.
3. **Window-hidden / tray WebView responsiveness & split-brain:** Suppress macOS App Nap while the bridge is running, set Rust's HTTP wait timeout to `15s` with a `12s` WebView execution deadline passed into `updateAutomergeDocWithDeadline` so expired queued writes never mutate late, and deduplicate retries across `(idempotencyKey, op, params)` (including caching post-commit `DISK_PERSIST_FAILED` outcomes).
4. **Live `TodayPlan` parity & `Habit` schema:** Expose `GET /v1/state/focus` on the bridge for live `focus_get_day_plan` parity (falling back to `disk_ranked` when closed); drop nonexistent `Habit.target` and use idempotent `focus_set_habit_tick` (blocking future dates).
5. **Credential & discovery isolation:** Store `mcp-bridge.json` + ephemeral token in a `0600` sibling directory outside `AppData` (`fs:scope-appdata-recursive`), verify `/v1/hello` HMAC before sending Bearer, lock `secure_get/set/delete` to `DROPBOX_KEYS`, and support live token rotation without AI client restarts.

## 7. Build steps

1. **Add pure validation & shared domain fixes (`src/lib/mcp-write-validation.ts`, `src/lib/normalizers.ts`, `src/lib/okr-pure.ts`, `tsconfig.pure.json`):** Export `canonicalizeId`, clamp future habit ticks in `getEffectiveCurrentValue`, and define shared bounds/ID matching under `tsconfig.pure.json`.
2. **Add deadline-aware queue & Rule-11 `plainId()` storage writers (`src/lib/automerge-storage.ts`, `src/lib/okr-storage.ts`, `src/lib/pomodoro-storage.ts`, `src/lib/habit-storage.ts`):** Implement `updateAutomergeDocWithDeadline`, `getAutomergeQueueStatus`, `plainId()` fixes, and single-item in-place CRUD writers across all entities.
3. **Migrate UI to Rule-11 writers & modal reconciliation (`SessionProvider.tsx`, `OKRApp.tsx`, `ReviewApp.tsx`, `HabitsApp.tsx`, `PomodoroApp.tsx`, `ReviewWizard.tsx`, `TaskDetailModal.tsx`, `PlanDayModal.tsx`, `LinkSessionsModal.tsx`, `ObjectiveCard.tsx`):** Remove whole-array `save*` overwrites, clear orphaned `activeTaskId`, and safely rebase non-dirty modal fields on `myokr-data-synced`.
4. **Build hardened `src-tauri/src/mcp_bridge.rs` & update `src-tauri/src/lib.rs` / `Cargo.toml`:** Implement `hyper` `127.0.0.1:0` server, `/v1/hello` HMAC challenge, `GET /v1/state/focus`, `POST /v1/write`, `0600` + lockfile runtime lifecycle, App Nap suppression, `Channel` handshake, `DROPBOX_KEYS` keychain allowlist, `tauri-plugin-single-instance`, and `RunEvent::Exit` + Tray `Quit` cleanup with Rust unit tests.
5. **Wire WebView handler (`src/lib/mcp-write-handler.ts`, `src/App.tsx`) & MCP server tools (`mcp-server/src/`):** Implement StrictMode/HMR-safe handler, `bridge-client.ts`, live `focus_get_day_plan` parity, `focus_*`/`plan_*`/`analytics_*` write tools, updated `prompts.ts`, Playwright + Node + Rust test suites, and visual verification.
