# RFC 0002: Calendar-Pace Drift Nudge & 1-Click Rescue

## 1. Status & goal

**Status:** Draft (Desktop-only; `mobile/` is out of scope; depends on [RFC 0001](./0001-pace-aware-day-plan.md))

This RFC adds one calm, dismissible drift nudge on `Day plan` when a key result falls behind calendar pace past the opening week of a cycle. It pairs the nudge with a 1-click rescue action so a solo user can turn a lagging key result into concrete work today without switching screens.

## 2. Why

Even with pace bars visible (RFC 0001), noticing a lagging key result and actually doing something about it are two different steps. In practice, solo users stall on a key result for two reasons:

- **Out of sight, out of action:** A key result slips behind pace mid-month because no open task for it sits in today's `Day plan`, or no task exists for it at all.
- **High friction to fix:** On the `Objectives tab`, the `Diagnostic callout` explains why an objective is behind, but the user still has to jump to `Plan -> Tasks`, create or hunt for a linked task, come back to `Focus -> Day plan`, and re-plan the day. Most users close the app instead.

## 3. How it works

A pure selector inspects the active cycle's pace snapshot from RFC 0001 and picks **at most one** key result that needs attention today. It then chooses the shortest 1-click rescue path for that key result's `completionMode`.

```mermaid
flowchart TD
  Start["DayPlanBody loads active cycle"] --> Gate{"Elapsed >= 25% and<br/>cycle not closed?"}
  Gate -->|No| Hide["Show nothing"]
  Gate -->|Yes| Worst["Pick worst Behind pace or At risk KR<br/>(via pace.ts pickWorst)"]
  Worst --> Found{"Worst KR found<br/>and not snoozed?"}
  Found -->|No| Hide
  Found -->|Yes| Planned{"Open linked task already in<br/>today's Day plan?"}
  Planned -->|Yes| Hide
  Planned -->|No| Mode{"Rescue branch by KR state"}
  Mode -->|"Habit KR, unticked today"| B1["1-click: Log habit today<br/>(toggleHabitTick)"]
  Mode -->|"Has open linked task outside today"| B2["1-click: Add to today<br/>(append to TodayPlan)"]
  Mode -->|"No open linked task (non-habit)"| B3["Inline quick-add: Add starter task<br/>(appendTask + TodayPlan)"]
```

### Flow & module boundaries

1. **Shared Day plan prompt budget (cross-RFC rule):** `DayPlanBody` renders **at most one** top prompt strip at any time, shared across RFC 0002, [RFC 0003](./0003-weekly-review-nudge-and-recovery.md), and [RFC 0004](./0004-day-1-to-4-first-win-activation.md). Priority order:
   1. Day 1–4 cold-start prompt (RFC 0004)
   2. Weekly review due / recovery prompt (RFC 0003)
   3. Calendar-pace drift nudge (this RFC)
2. **Pure drift selector (`src/lib/drift-nudge.ts`):**
   - Takes the `computeCyclePaceSnapshot` output (RFC 0001), open `tasks`, `TodayPlan.taskIds`, `habits`, `todayISO`, and the snooze record.
   - Gate: returns `null` when `cycleClosed` is true or `markerPct < 25` (~first 7 days of a monthly cycle, preventing early noise).
   - Candidate selection: filters active-cycle key results whose `Pace status` is `behind_pace` or `at_risk`, skips any KR that already has an open task inside today's `Day plan` (the user is already acting on it) or a `habit` KR already ticked today, skips snoozed KRs, and ranks the remainder using `pickWorst` (`src/lib/pace.ts`).
   - Returns a typed `DriftNudge` describing the KR title, pace gap in points, and one rescue action (`queue_task`, `create_starter_task`, or `log_habit`).
3. **1-Click Rescue actions (`src/components/today/DriftNudgeStrip.tsx`):**
   - **Queue existing task (`Add to today`):** Inserts the top-ranked open task for that KR into `TodayPlan.taskIds` (and removes it from `skippedIds` if present) without replacing the user's current `NOW task`.
   - **Create starter task (`Add starter task`):** Opens a single-row inline form inside the strip (no modal bounce): task title input, default `1` or `2` pomodoros, `bucket: 'today'`, `category: 'do'`, pre-linked to `kr.id`. Submitting calls a new in-place `appendTask` helper and queues the new task into `TodayPlan`.
   - **Log linked habit (`Log habit today`):** For `completionMode === 'habit'`, ticks today's date via a new in-place `toggleHabitTick` helper so the KR bar updates immediately.
   - **Snooze (`Not today`):** Dismisses the strip for the current KR until tomorrow (or 3 days on repeat snooze).
4. **Copy & visual tone (`docs/design-system.md`):**
   - Flat hairline surface (`--bg-card` + `--border-subtle`), left accent rule tinted `--color-pace-behind` (`Behind pace`) or `--color-risk` (`At risk`). Never use `--color-streak`, neon glow, or card-in-card nesting.
   - Sentence case, zero prose em-dashes in UI copy. Example: `Write four essays is 22 pts behind cycle pace. Add a 2-pomo starter task for today?`

### Screen sketch

```text
+------------------------------------------------------------------------+
| | Write four essays is 22 pts behind cycle pace.                       |
| |                                [ Add to today ]   [ Not today ]      |
+------------------------------------------------------------------------+
  ^ 3px accent edge (--color-pace-behind or --color-risk)
```

## 4. Data

- **Automerge CRDT (`AppState`):** Zero new fields.
  - Rescue mutations (`appendTask` in `src/lib/pomodoro-storage.ts`, `toggleHabitTick` in `src/lib/habit-storage.ts`) write to existing `d.tasks` and `d.habits` arrays using **in-place CRDT updates** inside `updateAutomergeDoc`.
- **`localStorage`:** One new device-local key, wrapped in `try/catch`:
  - `myokr_drift_nudge_dismissed`: JSON map keyed by `${cycleId}:${keyResultId}` -> `{ snoozeUntil: 'YYYY-MM-DD', snoozeCount: number }`. Expired entries from closed cycles are pruned on read.
- **Mobile (`mobile/`):** Out of scope. Existing Automerge `tasks` and `habits` shapes stay identical, so Dropbox sync works unchanged.

## 5. Safety

- **Persistence Rule 11 (in-place mutations only):** `appendTask(task)` pushes one sanitized `PomodoroTask` inside `updateAutomergeDoc` (`d.tasks.push(sanitizeForAutomerge(task))`) and `toggleHabitTick(habitId, dateISO)` mutates only `d.habits[idx].ticks` in place. Never call `saveTasks` or `saveHabits` with a stale React array snapshot, which would wipe tasks created while a focus timer is running.
- **Persistence Rule 3 & Rule 7:** Close or collapse the inline rescue UI immediately on user click, persist with `.catch(console.error)`, and pass all created objects through `sanitizeForAutomerge` so no `undefined` enters the doc.
- **Notification & fatigue budget:** At most 1 drift strip on `Day plan`, suppressed during the first 25% of the cycle, suppressed whenever the user already queued work for that KR today, and snoozable in one click (1 day first snooze, 3 days second snooze, rest of week on third).
- **Daily capacity honesty:** When `Add to today` adds a task that pushes today's planned slices above the daily Pomodoro budget, append it at the end of `UP NEXT` (never hijacking `NOW task`) and let the existing capacity/budget readout reflect the addition honestly.
- **Manual KR edge case:** A `manual` KR with no linked tasks still offers `Add starter task` (so work gets tracked) plus a secondary link to `Progress -> Objectives` if the user only needs to update its manual value.

## 6. Open questions

1. **Elapsed threshold:** Is `markerPct >= 25` (~Day 7–8 of a monthly cycle) the right activation point, or should `0%` KRs trigger slightly earlier (for example `markerPct >= 20`, ~Day 6) while non-zero lagging KRs wait for `25%`?
2. **Snooze duration:** Should `Not today` always snooze until tomorrow (simple and predictable), or escalate (1 day -> 3 days -> 7 days) when the user dismisses the same KR repeatedly?
3. **Inline task defaults:** For `Add starter task`, should the default estimate be `1` pomodoro (lowest psychological barrier) or `2` pomodoros (typical work block), with a 1-click toggle between `1` and `2`?

## 7. Build steps

1. **Add in-place storage helpers (`src/lib/pomodoro-storage.ts`, `src/lib/habit-storage.ts`):** Implement `appendTask` and `toggleHabitTick` obeying Persistence Rules 1, 7, and 11; add regression tests proving concurrent doc edits are never overwritten.
2. **Add pure selector & snooze helper (`src/lib/drift-nudge.ts`):** Implement `selectDriftNudge` and `localStorage` snooze read/write/prune helpers; add pure-Node unit tests covering the 25% gate, already-planned suppression, snooze expiry, and all 3 rescue branches.
3. **Build `DriftNudgeStrip` component (`src/components/today/DriftNudgeStrip.tsx`, `src/styles/today.css`):** Implement the flat strip, inline starter-task input, and semantic token styling per `docs/design-system.md`.
4. **Integrate into `DayPlanBody.tsx` via the shared single-prompt slot:** Wire `Add to today`, `Add starter task`, `Log habit today`, and `Not today`, firing `myokr-data-synced` after persistence; add Playwright end-to-end tests covering all 3 rescue flows and snooze persistence across reloads.
