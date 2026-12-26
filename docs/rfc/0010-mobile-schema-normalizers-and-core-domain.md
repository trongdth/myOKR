# RFC 0010: Mobile Canonical Schema, Typed Models, Normalizers & Core Domain

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0009](./0009-mobile-crdt-core-and-sync.md); zero UI redesign)

This RFC creates a pure Dart domain package (`mobile/lib/src/domain/`) with typed immutable models that matches Desktop's canonical schema, defensive normalizers, exclusive cycle calendar math, and core OKR/Habit/Task/Analytics calculations 1-for-1. It also runs a one-time in-place CRDT migration to heal legacy mobile tasks stuck with `completed: true` and `isCompleted: false`.

## 2. Why

Mobile's domain and normalizer layer diverged from Desktop after August 2026 in four ways that cause subtle cross-device bugs:

- **Schema and normalizer drift:** Mobile `normalizeSettings` still reads `focusMusicEnabled` (dropping Desktop's `ambientPreset`, [ADR-0015](../adr/0015-ambient-sound-synth-engines.md)) and defaults `autoStartFocus` to `false` (Desktop is `true`). `normalizeTask` still carries removed `weeklyPomodoroPlan`, leaves `todos`/`comments` unnormalized, allows negative counts, and skips real calendar validation on `dueDate`. `normalizeReview` omits structured `prompts[]` ([ADR-0019](../adr/0019-three-step-weekly-review-autosaved-drafts.md)), `normalizeHabit` accepts impossible dates like `2026-02-30`, `loadHistory` does not merge duplicate dates, and `walkthroughState` is unmodeled.
- **Live `completed` vs `isCompleted` split-brain:** Legacy mobile UI (`timer_screen.dart`, `today_screen.dart`, `analytics_view.dart`) reads and writes `task['completed']`, while `normalizeTask` sets `isCompleted: false`. Existing mobile docs therefore store **both** `isCompleted: false` and `completed: true` — Desktop ignores `completed`, so mobile-finished tasks appear open on Desktop and fail to count in `completed_tasks` key results.
- **Timezone and cycle-week bugs:** `review_utils.dart` computes `getCurrentWeekStart()` in UTC instead of local time and uses legacy intersecting month weeks (`getMondaysForCycle`) instead of exclusive weeks (`cycle-windows.ts`). `getEffectiveCurrentValueAsOf` compares UTC `completedAt.substring(0, 10)` against local `endDate`, `getEffectiveCurrentValue` counts future habit ticks, and mobile lacks twin-cycle tie-breaking (`pickMonthCycle`) and today's-week cycle resolution (`resolveTodayCycle`, [ADR-0022](../adr/0022-day-plan-cycle-is-the-week-s-cycle.md)).
- **Missing pure calculations:** Mobile has no pure Dart equivalents of `buildHabitWeekMatrix`, `buildHabitAnalytics`, `isTaskInCycle` ([ADR-0012](../adr/0012-presentational-cycle-rollover.md)), `computeTaskImportance`, `computeFocusBreakdown` (including dormant objectives), or `computeBestFocusWindow` / `computeFocusWindowBuckets`.

## 3. How it works

All pure types, normalizers, date math, and domain calculations live under `mobile/lib/src/domain/` with zero Flutter, I/O, `SharedPreferences`, or Rust FFI imports (mirroring Desktop's `tsconfig.pure.json`).

```mermaid
flowchart LR
  Raw["AutomergeStore.readAllState()\n(JSON Map)"] --> Norm["domain/normalizers.dart\nTyped immutable models"]
  Norm --> Cal["domain/date_utils.dart\ndomain/cycle_windows.dart\ndomain/month_cycle.dart"]
  Norm --> Pure["domain/okr_pure.dart\ndomain/best_focus_window.dart"]
  Cal --> Pure
  Pure --> Provider["StorageProvider\nTyped getters + thin Map adapters\nfor legacy screens until RFC 0015-0021"]
```

### Flow & module boundaries

1. **Typed immutable models + legacy `Map` adapter (`domain/domain_types.dart`):**
   - Define immutable Dart classes (`OkRCycle`, `Objective`, `KeyResult`, `WeeklyReview`, `ReviewEntry`, `ReviewPrompt`, `Habit`, `PomodoroSettings`, `PomodoroTask`, `TodoItem`, `TaskComment`, `DailyRecord`, `SessionRecord`, `TimerState`, `AppState`) and enums (`AmbientPreset`, `SessionType`, `EisenhowerCategory`, `TaskBucket`, `Confidence`, `CompletionMode`, `HabitStatus`, `ReviewPromptType`, `WalkthroughState`), each with `fromMap`/`toMap` and `copyWith`.
   - Export canonical constants matching `src/lib/domain-types.ts` and `src/lib/mcp-write-validation.ts`: `DEFAULT_SETTINGS` (`autoStartFocus: true`, `ambientPreset: 'none'`), `DEFAULT_KR_TARGET`, `COMPLETION_MODE_META`, `COMPLETION_MODE_HELPER`, `EISENHOWER_PRIORITY_ORDER`, `TASK_BUCKETS`, and `WRITE_CAPS` (title 300, notes 32,000, estimate 0..20, target max 100,000).
   - `StorageProvider` exposes typed collections for new code while keeping thin `List<Map<String, dynamic>>` compatibility getters so untouched legacy screens keep compiling until [RFC 0015](./0015-mobile-focus-day-plan-ui.md)–[RFC 0021](./0021-mobile-settings-help-and-walkthrough.md) replace them.

2. **Canonical normalizers (`domain/normalizers.dart`):**
   - Match `src/lib/normalizers.ts` bounds and defaults exactly:
     - `normalizeSettings`: `focusDuration` `1..120` (default 25), `shortBreakDuration` `1..60` (default 5), `longBreakDuration` `1..120` (default 15), `pomosBeforeLongBreak` `1..10` (default 4), `autoStartBreaks` (`true`), `autoStartFocus` (`true`), `ambientPreset` (`'none'`).
     - `normalizeTask`: clamps `estimatedPomodoros`/`completedPomodoros >= 0`, validates `dueDate` via strict calendar parsing, drops `weeklyPomodoroPlan`, recursively normalizes `TodoItem` and `TaskComment`, canonicalizes IDs.
     - `normalizeDailyRecord` + `aggregateHistoryByDate`: drops invalid dates, clamps counts `>= 0`, merges duplicate `YYYY-MM-DD` records cleanly. Note: Desktop never increments `DailyRecord.tasksCompleted` on task completion; preserve stored values without inventing a mobile-only increment rule.
     - `normalizeCycle` (default name `'Untitled Cycle'`, fallback ID `missing-cycle-{i}`), `normalizeObjective`, `normalizeKeyResult` (clamps `targetValue >= 0`, `currentValue >= 0`), `normalizeReview` (validates `weekStartDate`/`weekEndDate`, clamps `pomodoroStats >= 0`, normalizes `prompts[]` and optional `completedAt`, keeps `ReviewEntry` values unbounded like Desktop), `normalizeHabit` (strict valid calendar ticks, deduped + sorted, drops `order`), `normalizeWalkthroughState`, `normalizeAppState`, `canonicalizeId`.

3. **Mandatory one-time CRDT write-back migration for `completed: true`:**
   - A read-only fallback cannot heal tasks that already carry both `isCompleted: false` and `completed: true`, and Desktop never reads `completed`.
   - On startup load, if any task in the doc has `completed == true && isCompleted != true` (or a stray `completed` key), run one in-place migration via `RFC 0009`: set `isCompleted = true`, backfill `completedAt` (from `updatedAt` or current ISO timestamp) if absent, and delete the legacy `completed` key.
   - In the same PR, mechanically update the 5 legacy UI lines in `today_screen.dart:84`, `timer_screen.dart:382,389,391,514,540`, and `analytics_view.dart:249` to read and write `isCompleted` + `completedAt` so task completion stays unbroken through [RFC 0014](./0014-mobile-design-system-and-shell.md).

4. **DST-safe calendar, exclusive weeks & cycle resolution (`domain/date_utils.dart`, `cycle_windows.dart`, `month_cycle.dart`):**
   - **Strict UTC day arithmetic:** All calendar-day additions and differences use `DateTime.utc(y, m, d)` so 23-hour spring-forward DST days never truncate `difference().inDays` to 0. `parseIsoDateParts` validates round-trip `dt.year == y && dt.month == m && dt.day == d` so `2026-02-30` is rejected instead of rolling over to March 2.
   - Port `getLocalDateString`, `toLocalDateKey` (converting ISO timestamps to local `YYYY-MM-DD`), `getDaysUntilDue`, local `getCurrentWeekStart`, `getExclusiveCycleMondays`, `getCycleClosedDate`, `getExclusiveCycleForDate`, `pickMonthCycle` (has goals -> oldest `createdAt` -> lowest `id`), `todayCycleMonth`, `resolveTodayCycle` ([ADR-0022](../adr/0022-day-plan-cycle-is-the-week-s-cycle.md)), `resolveCurrentCycle`, `generateDefaultCycles`, and `canDeleteCycle` (checking all 4 guards: future month, zero objectives, not `resolveTodayCycle`, and zero referencing reviews).

5. **Pure OKR, Habit, Task & Analytics math (`domain/okr_pure.dart`, `domain/best_focus_window.dart`):**
   - Port `getEffectiveCurrentValue` (filtering habit ticks `<= todayISO`), `getEffectiveCurrentValueAsOf` (using `toLocalDateKey(completedAt)`), `computeObjectiveProgress`, `computeOverallProgress`, `cycleDisplayName`, `cloneGoals` (preserving `reward` and `habitId`), `isTaskInCycle` ([ADR-0012](../adr/0012-presentational-cycle-rollover.md)), `buildKrCycleMap`, `applyPomodoroCompletion`, `resolveSessionEndedAt`, `displayedPomoCount`, `reorderTodoItems`, `computeTaskImportance`, `computeFocusStreak`, and `computeWeekTaskPomos`.
   - Port full Habit helpers: `computeHabitStreaks(ticks, upToDate?)`, `buildHabitWeekMatrix` (7-day Mon–Sun matrix with `completed`/`pending`/`future` and `ticksInWeek`), and `buildHabitAnalytics` (rolling 30-day rate, trend vs prior 30 days, `createdAt` floor, per-habit rates, weakest weekday).
   - Port `computeFocusBreakdown` (scanning `lastSessionByObj` across all history `<= todayISO`, `dormantObjective` >= 14 days inactive sorted by highest weeks, `objectiveBreakdown` sorted by `count DESC, order ASC`) and `computeBestFocusWindow` / `computeFocusWindowBuckets` (30-day default lookback clamped 1..90, >= 5 total timestamped sessions, >= 3 starts per 2-hour window, >= 1.5x post-16:00 abandonment insight, 12 buckets).

## 4. Data

- **Automerge CRDT (`AppState`):** Zero new fields beyond Desktop `src/lib/domain-types.ts`. One-time in-place cleanup removes legacy mobile `completed` task keys after promoting `completed: true` to `isCompleted: true`.
- **Device-local storage:** No new keys. Retains ADR-0002's one-time `doc.timerState -> SharedPreferences` migration.

## 5. Safety

- **Automated pure-Dart isolation check:** A unit test scans `mobile/lib/src/domain/**/*.dart` and fails if any file imports `package:flutter/`, `dart:io`, `shared_preferences`, `flutter_secure_storage`, or `src/rust/`.
- **Hostile-input resilience:** Every normalizer handles wrong types, `NaN`, `Infinity`, negative numbers, invalid calendar dates, and oversized IDs without throwing.
- **No silent task-completion breakage:** Patching the 5 legacy UI lines in the same PR guarantees users checking off tasks on mobile never lose checkmarks during the Tier 2–4 transition.
- **Golden parity vectors:** Pin fixed-date test vectors ported directly from Desktop's pure-Node test suites (`tests/month-cycle.spec.ts`, `tests/cycle-windows.spec.ts`, `tests/best-focus-window.spec.ts`, `tests/habit-tracker-data.spec.ts`).

## 6. Open questions

- None. All schema bounds, normalizer rules, cycle-week rules, and legacy `completed` write-back migration requirements are settled by `CONTEXT.md`, [ADR-0001](../adr/0001-normalization-in-dart.md), [ADR-0012](../adr/0012-presentational-cycle-rollover.md), [ADR-0015](../adr/0015-ambient-sound-synth-engines.md), and [ADR-0022](../adr/0022-day-plan-cycle-is-the-week-s-cycle.md).

## 7. Build steps

1. **Create pure Dart foundation:** Add `domain/domain_types.dart`, `domain/date_utils.dart`, `domain/cycle_windows.dart`, `domain/month_cycle.dart`, plus the pure-import isolation test and DST/leap-day/twin-cycle unit tests.
2. **Upgrade normalizers & legacy `completed` migration:** Implement `domain/normalizers.dart` (re-exporting/replacing `okr_normalizer.dart` and `pomodoro_normalizer.dart`), add the one-time in-place CRDT migration for `completed -> isCompleted`, and add unit tests.
3. **Port OKR, Habit & Analytics pure math:** Implement `domain/okr_pure.dart` and `domain/best_focus_window.dart` with Desktop golden test vectors; deprecate/remove overlapping UTC/intersect helpers in `utils/review_utils.dart` and `utils/habit_utils.dart`.
4. **Wire into `StorageProvider` & patch legacy UI lines:** Expose typed models alongside legacy `Map` adapters on `StorageProvider`, and update the 5 `completed` lines in `today_screen.dart`, `timer_screen.dart`, and `analytics_view.dart` to use `isCompleted` + `completedAt`.
5. **Migrate affected existing tests:** Update `okr_normalizer_test.dart`, `pomodoro_normalizer_test.dart`, `habit_utils_test.dart`, `review_utils_test.dart`, `today_screen_test.dart`, `timer_widget_test.dart`, `analytics_view_test.dart`, and `settings_sheet_test.dart` so `flutter analyze && flutter test` pass 100%.
