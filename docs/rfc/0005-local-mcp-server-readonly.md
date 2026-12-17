# RFC 0005: Local Read-Only MCP Server (TypeScript)

## 1. Status & goal

**Status:** Built (Desktop-only; `mobile/` is out of scope)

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
| **Plan** | `plan_list_tasks`, `plan_get_task`, `plan_list_cycles`, `plan_list_objectives` | `AppState` `tasks` (active and `Done`, including `Notes`, `todos`, `comments`), `cycles`, `objectives`, `keyResults` with derived `krValueAsOf` (`effectiveValue`) and live Plan UI value (`planUiValue`) |
| **Analytics / Progress** | `analytics_get_focus_summary`, `analytics_get_cycle_pace`, `analytics_list_weekly_reviews`, `analytics_get_week_review_context` | `best-focus-window.ts`, `pomodoro-storage.ts` (`computeFocusStreak`), `pace.ts` (`Pace marker`, `Pace status`, `Projected landing`, `WhyRows`, `Trajectory`), `review-insights.ts` (`Week at a glance`, `KrMoves`, `Unlinked sessions`, `At-risk streak`, `One change`) |

### Built-in MCP prompts

Expose three read-only prompt templates so AI clients can launch common workflows in one step:

1. `weekly-review-coach`: Pulls `analytics_get_week_review_context` + `analytics_get_cycle_pace` and guides the user through `Score key results` and `Reflect` (`One change`).
2. `plan-my-day`: Pulls `focus_get_day_plan` + `analytics_get_cycle_pace` and helps pick a realistic task order for today's Pomodoro budget.
3. `diagnose-behind-pace`: Pulls `analytics_get_cycle_pace` + `plan_list_tasks` to explain why the worst objective is lagging and suggest concrete next tasks.

### Module boundaries

- **New workspace package (`mcp-server/`):** Depends on `@modelcontextprotocol/sdk` and `@automerge/automerge` (`^3.2.6`, matching `package.json`).
- **Pure shared domain logic:** Imports `src/lib/pace.ts`, `src/lib/cycle-windows.ts`, `src/lib/month-cycle.ts`, `src/lib/best-focus-window.ts`, and `src/lib/review-insights.ts` directly. Extracts Tauri-free types, normalizers, date helpers, and pure functions from `okr-storage.ts`, `pomodoro-storage.ts`, `habit-storage.ts`, and `today-focus.ts` into DOM-free pure modules under `src/lib/` (enforced by `tsconfig.pure.json`, re-exported from storage modules so UI/tests stay unchanged). Parameterizes `best-focus-window.ts` (`lookbackDays` `1..90`, default `30`) and reuses a pure `computeFocusBreakdown` helper for `analytics_get_focus_summary`.
- **Works open or closed:** Reads directly from disk whether the desktop app is open or closed. Note that `myokr_today_plan` (today's manually reordered `Day plan`) lives in browser `localStorage`; in read-only disk mode, `focus_get_day_plan` returns the deterministic ranked list from `today-focus.ts` and notes that manual drag/click overrides live in the running app (live `TodayPlan` sync is unlocked when the local bridge in [RFC 0006](./0006-local-mcp-write-bridge.md) is active).

## 4. Data

- **Automerge CRDT (`AppState`):** Zero schema changes. Zero writes.
- **File path discovery:** Defaults to the OS Tauri AppData path for identifier `com.trongdth.myokr` (`~/Library/Application Support/com.trongdth.myokr/myokr-data.automerge` on macOS, `%APPDATA%\com.trongdth.myokr\myokr-data.automerge` on Windows, `$XDG_DATA_HOME/com.trongdth.myokr/myokr-data.automerge` on Linux with fallback to `$HOME/.local/share/...` when `XDG_DATA_HOME` is unset or non-absolute), overridable via `MYOKR_DATA_PATH` (supporting `~/` expansion) for development and tests.
- **`localStorage`:** Not read or written by the standalone process.
- **Mobile (`mobile/`):** Out of scope.

## 5. Safety

- **Strictly read-only file access:** Open `myokr-data.automerge` with read-only handle flags (`O_RDONLY | O_NONBLOCK` on POSIX to fail fast on FIFOs/pipes, `'r'` on Windows), verifying `stat.isFile()` and size ceiling (`100 MiB`) before reading. Never write, compact, rotate `.bak`, or touch `.corrupt`.
- **OOM-safe chunk decoding (Incident Playbook #3):** Walk Automerge binary chunk framing sequentially (`magic 85 6F 4A 83` + 4-byte checksum + 1-byte type + bounded 7-byte ULEB128 payload length — avoiding false splits if magic bytes appear inside payload text, capping at `100,000` chunks and `10 s` cumulative decode time), batch validated contiguous chunks (`512 KiB` / `512` chunks per `Automerge.loadIncremental` call) to avoid quadratic O(N²) stalls while keeping per-batch OOM bounds, verify `Automerge.getMissingDeps(doc, getHeads(doc)).length === 0`, convert to plain JS via DAG-safe `toPlainValue` under a `16 MiB` decoded heap budget (handling `ImmutableString`, `Counter`, `Uint`/`Int`/`Float64`, `BigInt`, and stripping prototype keys and non-finite/undefined values), canonicalize oversized entity IDs (`> 160` chars) deterministically across primary keys and foreign keys, and `Automerge.free(doc)` in `finally`.
- **Torn-read protection & stat cache:** Check `fh.stat({ bigint: true })` before and after `fh.readFile()`; if a read races with an in-flight desktop save, encounters transient `EBUSY`/`EAGAIN`/`EACCES`/`EPERM`, reads empty bytes, or fails decode, retry up to **2 retries** after **`250 ms`** each (`3` attempts total). If still unreadable, check `.bak` existence (stat-only, never auto-served silently) and return a clean MCP tool error (`isError: true`). Cache decoded normalized state per `(dev, ino, mtimeNs, ctimeNs, size)` frozen in memory to avoid re-decoding WASM across multi-tool turns.
- **Zero credential leakage & `stdout` framing protection:** Never access the OS keychain (`keyring`), Dropbox refresh tokens, or `Settings` credentials. Redirect `console.{log,info,debug,dir,dirxml,table}` and stray `process.stdout.write` calls to `stderr` while binding `StdioServerTransport` exclusively to a dedicated unpatched stdout stream so nothing ever corrupts `stdio` JSON-RPC framing.
- **Output, path privacy & context budgets:** Omit absolute local filesystem `dataPath` from all tool payloads and scrub OS paths from client-facing `LoaderError` messages (logging full paths strictly to `stderr`). Enforce a `200 KiB` total UTF-8 serialized JSON cap per tool response (`isError: true` when exceeded), cap `plan_list_tasks` at `100` items per call (defaulting `cycleScope` to `'all'` when no `cycleId` is supplied, matching Plan UI, with `hasNotes` + `notesPreview`), cap `plan_get_task` (`notesMaxChars` default `16000` / max `32000`, `todos`/`comments` capped at `200`), paginate `plan_list_cycles` & `analytics_list_weekly_reviews`, cap objective/KR/review/title strings (surrogate-safe) and array lengths across all tools, cap `analytics_get_focus_summary` lookback at `90` days (default `30`), and omit unbounded raw `habit.ticks[]` from `focus_list_habits` (clamping ticks dated `> today` consistently in shared `src/lib/okr-pure.ts`).
- **Missing data handling:** If `myokr-data.automerge` does not exist yet (fresh install before first launch), return an empty structured payload with a clear message instead of throwing a stack trace.

## 6. Settled decisions (from `/grilling` & adversarial reviews)

1. **Live `TodayPlan` read parity:** RFC 0005 disk mode remains strictly read-only (`source: "disk_ranked"`). Live `localStorage` `TodayPlan` / `Active Task` parity (`source: "live_bridge"` via `GET /v1/state/focus`) is provided by [RFC 0006](./0006-local-mcp-write-bridge.md) when the local bridge is active, falling back cleanly to `disk_ranked` when closed.
2. **Task `Notes` truncation:** `plan_list_tasks` returns `hasNotes`, `notesLength`, and a 180-character `notesPreview`, while `plan_get_task` returns full `notes` capped by `notesMaxChars` (default `16,000`, max `32,000`).
3. **Default `plan_list_tasks` scope:** When `cycleId` and `cycleScope` are omitted, `plan_list_tasks` defaults to `cycleScope: "all"` (matching Plan UI's unfiltered open/Done views); passing `cycleId` defaults to `"exact_cycle"`, and `"active_and_rolled_over"` remains available explicitly.
3. **Pure-module extraction boundary:** Shared pure modules, normalizers, and types live inside `src/lib/` (re-exported by storage wrappers) and are guarded at compile time by a DOM-free `tsconfig.pure.json` (`"lib": ["ES2020"]`).
4. **Workspace & standalone bundle:** `mcp-server/` runs as an npm workspace bundled by `esbuild` (`@automerge/automerge/slim` + `automerge.wasm.base64`) into `mcp-server/dist/index.mjs`, aligning with [RFC 0007](./0007-mcp-setup-ui-and-packaging.md).

## 7. Build steps

1. **Extract shared pure helpers & normalizers (`src/lib/` + `tsconfig.pure.json`):** Split DOM/Tauri-free types, date helpers, normalizers, `resolveCurrentCycle`, `today-focus-pure.ts`, `okr-pure.ts`, and `review-insights.ts` so `tsc -p tsconfig.pure.json --noEmit` passes with zero DOM/Tauri imports.
2. **Build read-only Automerge loader (`mcp-server/src/`):** Implement OS AppData path resolution, ULEB128 chunk-framing decoder + `getMissingDeps` + `Automerge.free`, atomic file-handle TOCTOU retry (`2 × 250 ms`), stat cache, and deterministic normalization; test against multi-chunk, decoy-magic, and mobile `ImmutableString` fixtures.
3. **Implement MCP `stdio` server, 10 read tools & 3 prompts (`mcp-server/src/`):** Protect `stdout`, register `focus_*`, `plan_*`, and `analytics_*` read tools (`readOnlyHint: true`) plus the 3 built-in prompts with strict calendar-date Zod schemas and response caps.
4. **Add pure-Node unit tests, E2E `stdio` contract tests & adversarial review:** Run `node:test` suites and spawn `mcp-server/dist/index.mjs` via `StdioClientTransport` against seeded Automerge fixtures to verify exact desktop parity; run post-implementation adversarial code reviews and full Playwright regression suite.
