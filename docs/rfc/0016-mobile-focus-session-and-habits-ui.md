# RFC 0016: Mobile Focus Group UI (Part 2) — Session & Habits

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0013](./0013-mobile-session-engine-and-audio.md) and [RFC 0014](./0014-mobile-design-system-and-shell.md))

This RFC builds the redesigned **Session** screen (`Focus -> Session`, [ADR-0016](../adr/0016-session-tab-redesign.md), [ADR-0017](../adr/0017-session-reads-day-plan-queue.md)) with `TaskSwitcherSheet`, and the **Habits** screen (`Focus -> Habits`) matching Desktop's `HabitsApp`/`HabitMatrix`/`HabitAnalytics` in a 360px-safe mobile layout. It cleanly retires legacy `timer_screen.dart` and `habits_screen.dart` (safe because [RFC 0014](./0014-mobile-design-system-and-shell.md) already extracted `LegacyTasksBridge` and `AnalyticsView`).

## 2. Why

Legacy `timer_screen.dart` and `habits_screen.dart` lag far behind Desktop:

- **`TimerScreen` layout and UX gaps:** `TimerRing` calls `min(maxWidth, maxHeight)` inside `SingleChildScrollView` where `maxHeight` is infinite (blowing up to full width), has no task switcher, no `Session X of Y` label, no Reset button, no Queue widget, and no `AmbientAudioWidget` preset control.
- **`HabitsScreen` gaps & 360px overflow risk:** Legacy mobile only renders per-habit single-month calendars with no Week/Month stacked habit matrix, no `habit-accent.ts` 4-color accents, no `SuggestedHabits`, and no 30-day `HabitAnalytics` (rate, trend, per-habit bars, weak-day amber insight). Naively porting Desktop's single-row 7-day table would overflow a 360px phone screen.

## 3. How it works

```mermaid
flowchart LR
  SP["SessionProvider (RFC 0013)"] --> ST["SessionTab\nMode pills + 60-tick TimerRing\nActiveTaskCard + 3 Controls + Bottom Bar"]
  TPS["TodayPlanStore (RFC 0012)"] --> TSW["TaskSwitcherSheet\nCurrent / Up next in queue / Today"]
  ST --> TSW
  ST --> QS["SessionQuickSettingsSheet\n(standalone; survives RFC 0021 cleanup)"]
  Store["StorageProvider +\nokr_pure.dart (RFC 0010)"] --> HT["HabitsTab\nWeek/Month 2-row Matrix\nSuggestedHabits + 30d HabitAnalytics"]
```

### Screen sketches (375px `Session` & 2-row `Habits`)

```text
Session tab (375px)                        Habits tab (375px)
+------------------------------------+     +------------------------------------+
| [ Focus ] [Short break] [Long brk] |     | [Week | Month]      [+ New habit]  |
|             .--------.             |     +------------------------------------+
|           /  24:59    \  (60 ticks)|     | * Read 20 mins          5 days [..]|
|          | SESSION 1/4 |           |     | [M][T][W][T][F][S][S] (40x40 cells)|
|           \           /            |     +------------------------------------+
|             '--------'             |     | * Morning run           3 days [..]|
| +--------------------------------+ |     | [M][T][W][T][F][S][S]              |
| | Draft CRDT spec      [Change]  | |     +------------------------------------+
| +--------------------------------+ |     | Suggested: [+ Walk] [+ Journal]    |
|     [Reset] [ > Start ] [Gear]     |     +------------------------------------+
| +----------+----------+----------+ |     | 30-day consistency   74%  +6 pts   |
| | Rain on  | Up next: | 3 today  | |     | Weakest day: Sunday (42%)          |
| | window   | Fix 409  |          | |     +------------------------------------+
+------------------------------------+
```

### Flow & module boundaries

1. **`SessionTab` (`mobile/lib/src/screens/focus/session_tab.dart`, ADR-0016 & ADR-0017):**
   - **Row 1 — Mode pills:** `Focus`, `Short break`, `Long break` segmented control bound to `SessionProvider.switchSession`.
   - **Row 2 — Monumental dial:** `TimerRing` constrained inside a fixed `SizedBox` (up to `280x280`, never unbounded inside scroll views) with 60 perimeter tick marks, tabular `JetBrains Mono` `MM:SS`, and `Session {completedPomodoros} of {estimatedPomodoros}` label (shown only during `focus` when an active task exists).
   - **Row 3 — `ActiveTaskCard`:** Tapping the task title opens `TaskDetailsSheet` (automatically upgraded to P4 `TaskDetailSheet` in [RFC 0017](./0017-mobile-plan-tasks-done-and-search-ui.md)); tapping `Change` opens `TaskSwitcherSheet` (search input + `Current`, `Up next in queue` from reactive `TodayPlan`, and `Today` bucket sections with Eisenhower dots, overdue badges, and session counts).
   - **Row 4 — 3 controls:** Confirm-gated `Reset`, solid cyan `Start` / `Pause` CTA (`SolidPlayPauseIcon`), and Gear button opening a standalone `SessionQuickSettingsSheet` (4 hold-repeat steppers, 2 auto-start toggles, `AmbientPresetPicker` — independent of legacy `settings_sheet.dart` so [RFC 0021](./0021-mobile-settings-help-and-walkthrough.md) can delete `settings_sheet.dart` cleanly).
   - **Bottom 3-slot utility bar:**
     - `AmbientAudioWidget`: shows `"Pick a sound"`, `"Rain on window"`, `"Forest"`, or `"Café"`; taps open `AmbientPresetPickerSheet`.
     - `QueueWidget`: shows the next queued task title and remaining pomos (`estimated - completed`), or `"Pick a task ->"` empty state opening `TaskSwitcherSheet`.
     - `SessionStats`: `"N Sessions today"`.

2. **`HabitsTab` (`mobile/lib/src/screens/focus/habits_tab.dart`, aligned to Desktop `HabitsApp`/`HabitMatrix`):**
   - Header controls: `Week` / `Month` toggle and inline `+ New habit` primary CTA (`addHabit` in-place).
   - **Current-period stacked matrix (`buildHabitWeekMatrix`):**
     - `Week` renders the current Monday–Sunday week.
     - `Month` stacks the 4–5 Monday–Sunday week blocks of the current month (matching Desktop `HabitMatrix.tsx:16-26, 60-61`, replacing legacy mobile's per-habit single-month calendar).
   - **Stable 4-color accent hashing (`habit_accent.dart`, mirroring `src/components/habits/habit-accent.ts`):** Deterministically assigns green, violet, emerald, or orange per habit ID — explicitly avoiding cyan (primary/focus), amber (streak), and rose (at-risk).
   - **360px-safe 2-row habit card:**
     - Row 1: accent dot + habit name + weekly `ticksInWeek` count in amber (`--color-streak`, matching Desktop's `STREAK` column in `HabitMatrix.tsx:144-146`) + `⋯` menu (`Status` via `MyOkrSelectSheet`, `Delete` via `MyOkrConfirmDialog` warning when linked KRs will convert to `manual` via `deleteHabitAtomic`).
     - Row 2: 7 equal-width `Expanded` square day cells (`Mon`..`Sun`, minimum `40x40pt` tap targets; future days disabled; tapping calls `setHabitTick` in-place).
   - **`SuggestedHabits`:** 4 deduped quick-add chips always visible below the matrix.
   - **`HabitAnalytics`:** 30-day overall consistency percentage, trend pill vs prior 30 days, per-habit completion bars, and amber weak-day insight callout (explicit design-system carve-out).

## 4. Data

- **Automerge CRDT:** Calls `addHabit`, `setHabitTick`, `setHabitStatus`, `deleteHabitAtomic`, and `patchSettingsFields` ([RFC 0009](./0009-mobile-crdt-core-and-sync.md)).
- **Device-local storage:** Reads reactive `TodayPlanStore` ([RFC 0012](./0012-mobile-day-plan-ranking-and-prompts.md)) and `SessionProvider` ([RFC 0013](./0013-mobile-session-engine-and-audio.md)). Zero new keys.

## 5. Safety

- **Zero feature loss on `TimerScreen` removal:** Because [RFC 0014](./0014-mobile-design-system-and-shell.md) already mounted `LegacyTasksBridge` in `Plan -> Tasks` and `AnalyticsView` in `Progress -> Focus analytics`, deleting `timer_screen.dart` drops zero capabilities.
- **No `TimerRing` layout crashes:** Bounded `SizedBox` prevents infinite-height constraints inside scroll views.
- **Atomic habit deletion:** Deleting a habit linked to a KR always converts the KR to `manual` (`unit: "%"` preserving current cycle ticks) in one CRDT transaction.
- **360px layout safety:** 2-row habit cards guarantee zero horizontal overflow on small phones and under large text scaling.

## 6. Open questions

1. **Habits matrix period browsing & inline rename (recommended: Option A — 1:1 Desktop parity):**
   - Desktop's [docs/design-system.md](../design-system.md) explicitly specifies *"The matrix always shows the current period — no in-card navigation"* and omits inline habit renaming.
   - **Option A (Recommended):** Match Desktop 1:1 (current-period Week/Month stacked blocks, no `< >` arrows, no rename).
   - **Option B:** Add `< >` previous-week/month browsing and `Rename` in the `⋯` menu as deliberate mobile-only enhancements (using `updateHabitInPlace` from [RFC 0009](./0009-mobile-crdt-core-and-sync.md)).

## 7. Build steps

1. **Build `SessionTab`, `TaskSwitcherSheet` & `SessionQuickSettingsSheet`:** Implement all 4 rows, bounded 60-tick `TimerRing`, and 3-slot bottom bar; wire into `Focus -> Session`.
2. **Build `habit_accent.dart` & `HabitsTab`:** Implement 2-row Week/Month stacked matrix cards, `SuggestedHabits`, and 30-day `HabitAnalytics`; wire into `Focus -> Habits`.
3. **Retire legacy screens & migrate tests:** Delete `timer_screen.dart` and `habits_screen.dart`; replace `timer_widget_test.dart` and `habits_screen_test.dart` with `session_tab_test.dart` and `habits_tab_test.dart` (tested at 360px/375px) and run `flutter analyze && flutter test`.
