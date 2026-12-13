# RFC 0005: Local Read-Only MCP Server (TypeScript)

## 1. Status & goal

**Status:** Draft (Desktop-only; `mobile/` is out of scope)

> **Amended by [RFC 0004](./0004-day-1-to-4-first-win-activation.md):** `Day plan`, `PlanDayModal` and the Focus tab label now show the cycle that holds today's week (`resolveTodayCycle`, `src/lib/month-cycle.ts`), which in the last days of a month is already next month's cycle. A tool that reports what `Day plan` shows must use that rule; `Plan` and `Progress` keep `resolveCurrentCycle`. Cycles can also exist twice for one month (two devices); `pickMonthCycle` is the one tie-break (goals first, then the oldest, then the lowest id).

This RFC adds a local TypeScript MCP server (`stdio`) that lets a user's own AI client read live `myOKR` data across all three core sections: `Focus`, `Plan`, and `Progress` (Analytics). It delivers AI-assisted weekly reviews, daily planning, and pace diagnostics with zero risk of corrupting `myokr-data.automerge`.

## 2. Why

Solo OKR users increasingly rely on their own paid AI assistants (Claude Desktop, Cursor, ChatGPT Desktop, Antigravity) to think through goals and review their week. Right now, getting `myOKR` context into an AI means manually copying objectives, key result numbers, tasks, and Pomodoro totals by hand.

Building a closed chatbot inside `myOKR` would require server API keys, ongoing LLM costs, and sending private goals to a third-party backend. A local read-only MCP server keeps `myOKR` 100% local-first while letting the user bring the AI they already pay for.

## 3. How it works

The MCP server runs as a local TypeScript/Node process (`mcp-server/`) talking JSON-RPC over `stdio`. On each tool call, it opens `myokr-data.automerge` in read-only mode, decodes it safely chunk-by-chunk, and reuses `myOKR`'s existing pure TypeScript modules so numbers match the desktop UI exactly.

```mermaid
flowchart LR
  AI["User's AI client<br/>(Claude / Cursor / Antigravity)"] <-->|"MCP JSON-RPC<br/>over stdio"| Server["mcp-server/<br/>TypeScript MCP Server"]
  Server -->|"read-only file read<br/>(chunk-by-chunk loadIncremental)"| Disk["myokr-data.automerge<br/>(Tauri AppData)"]
  Disk --> Pure["Shared pure TS modules<br/>(pace.ts, cycle-windows.ts,<br/>today-focus.ts, review-insights.ts,<br/>best-focus-window.ts)"]
  Pure -->|"Structured JSON<br/>(Focus / Plan / Analytics)"| Server
```

### Read tool surface (grouped by the 3 sections)

| Section | MCP Read Tools | Underlying pure module / data |
|---|---|---|
| **Focus** | `focus_get_day_plan`, `focus_list_habits` | `today-focus.ts` (`rankTasks`, `buildTodayList`, daily Pomodoro budget), `habit-storage.ts` (`computeHabitStreaks`, `buildHabitWeekMatrix`, `buildHabitAnalytics`) |
| **Plan** | `plan_list_tasks`, `plan_get_task`, `plan_list_cycles`, `plan_list_objectives` | `AppState` `tasks` (active and `Done`, including `Notes`, `todos`, `comments`), `cycles`, `objectives`, `keyResults` with derived `krValueAsOf` |
| **Analytics / Progress** | `analytics_get_focus_summary`, `analytics_get_cycle_pace`, `analytics_list_weekly_reviews`, `analytics_get_week_review_context` | `best-focus-window.ts`, `pomodoro-storage.ts` (`computeFocusStreak`), `pace.ts` (`Pace marker`, `Pace status`, `Projected landing`, `WhyRows`, `Trajectory`), `review-insights.ts` (`Week at a glance`, `KrMoves`, `Unlinked sessions`, `At-risk streak`, `One change`) |

### Built-in MCP prompts

Expose three read-only prompt templates so AI clients can launch common workflows in one step:

1. `weekly-review-coach`: Pulls `analytics_get_week_review_context` + `analytics_get_cycle_pace` and guides the user through `Score key results` and `Reflect` (`One change`).
2. `plan-my-day`: Pulls `focus_get_day_plan` + `analytics_get_cycle_pace` and helps pick a realistic task order for today's Pomodoro budget.
3. `diagnose-behind-pace`: Pulls `analytics_get_cycle_pace` + `plan_list_tasks` to explain why the worst objective is lagging and suggest concrete next tasks.

### Module boundaries

- **New workspace package (`mcp-server/`):** Depends on `@modelcontextprotocol/sdk` and `@automerge/automerge` (`^3.2.6`, matching `package.json`).
- **Pure shared domain logic:** Imports `src/lib/pace.ts`, `src/lib/cycle-windows.ts`, and `src/lib/best-focus-window.ts` directly. Extracts any Tauri-free pure functions still living beside storage helpers in `review-insights.ts`, `today-focus.ts`, `pomodoro-storage.ts`, and `habit-storage.ts` into pure modules so Node never imports `@tauri-apps/*`.
- **Works open or closed:** Reads directly from disk whether the desktop app is open or closed. Note that `myokr_today_plan` (today's manually reordered `Day plan`) lives in browser `localStorage`; in read-only disk mode, `focus_get_day_plan` returns the deterministic ranked list from `today-focus.ts` and notes that manual drag/click overrides live in the running app (live `TodayPlan` sync is unlocked when the local bridge in [RFC 0006](./0006-local-mcp-write-bridge.md) is active).

## 4. Data

- **Automerge CRDT (`AppState`):** Zero schema changes. Zero writes.
- **File path discovery:** Defaults to the OS Tauri AppData path for identifier `com.trongdth.myokr` (`~/Library/Application Support/com.trongdth.myokr/myokr-data.automerge` on macOS, `%APPDATA%\com.trongdth.myokr\myokr-data.automerge` on Windows, `$XDG_DATA_HOME/com.trongdth.myokr/myokr-data.automerge` on Linux), overridable via `MYOKR_DATA_PATH` for development and tests.
- **`localStorage`:** Not read or written by the standalone process.
- **Mobile (`mobile/`):** Out of scope.

## 5. Safety

- **Strictly read-only file access:** Open `myokr-data.automerge` with read-only flags (`fs.readFile` only). Never write, compact, rotate `.bak`, or touch `.corrupt`.
- **OOM-safe chunk decoding (Incident Playbook #3):** Split bytes by Automerge magic header `85 6F 4A 83`, load the first snapshot with `Automerge.load`, and apply trailing chunks one by one with `Automerge.loadIncremental` so an uncompacted multi-chunk file never exhausts WASM memory.
- **Torn-read protection:** If a read races with an in-flight desktop save and fails to decode, retry once after `150 ms` (max 2 retries); if still unreadable, return a clean MCP tool error without crashing the server.
- **Zero credential leakage:** Never access the OS keychain (`keyring`), Dropbox refresh tokens, or `Settings` credentials. Only read `myokr-data.automerge`.
- **Output & context budgets:** Cap `plan_list_tasks` at `100` items per call (with filter and offset), cap `analytics_get_focus_summary` lookback at `90` days (default `30`), and truncate huge task `Notes` fields on list calls (full `Notes` returned only on `plan_get_task`).
- **Missing data handling:** If `myokr-data.automerge` does not exist yet (fresh install before first launch), return an empty structured payload with a clear message instead of throwing a stack trace.

## 6. Open questions

1. **Live `TodayPlan` read parity:** When the desktop app is open (RFC 0006 bridge running), should `focus_get_day_plan` automatically query the bridge first to reflect manual `UP NEXT` reordering and skipped tasks, falling back to disk-only ranking when the app is closed?
2. **Task `Notes` truncation threshold:** For `plan_list_tasks`, is omitting `Notes` completely (keeping list payloads tight and requiring `plan_get_task` for full Markdown) better than returning a 200-character preview?
3. **Pure-module extraction boundary:** Should shared pure helpers stay in `src/lib/` (imported by both Vite and `mcp-server/` via TypeScript path/workspace references), or move into a tiny `shared/` directory?

## 7. Build steps

1. **Extract remaining pure helpers from storage modules:** Ensure `today-focus.ts`, `review-insights.ts`, `computeFocusStreak`, `computeHabitStreaks`, `buildHabitWeekMatrix`, and `buildHabitAnalytics` run cleanly in Node without pulling in `@tauri-apps/*`; add pure-Node tests.
2. **Build read-only Automerge loader (`mcp-server/src/loader.ts`):** Implement OS AppData path resolution, magic-byte chunk-by-chunk `Automerge.loadIncremental`, retry-on-race, and normalization matching `okr-storage.ts` / `pomodoro-storage.ts` / `habit-storage.ts`; test against real and multi-chunk fixture binaries.
3. **Implement MCP `stdio` server & 3-section read tools (`mcp-server/src/tools/`):** Register `focus_*`, `plan_*`, and `analytics_*` read tools plus the 3 built-in prompts with strict Zod input schemas and response caps.
4. **Add end-to-end MCP contract tests:** Spawn the `stdio` server against seeded Automerge fixtures in Node/Playwright tests and verify every tool output matches desktop calculations (`pace.ts`, `today-focus.ts`, `review-insights.ts`).
