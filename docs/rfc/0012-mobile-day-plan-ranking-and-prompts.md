# RFC 0012: Mobile OPT-A Day Plan Ranking, Prompt Slot & Retention Loop Core

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0010](./0010-mobile-schema-normalizers-and-core-domain.md) and [RFC 0011](./0011-mobile-pace-and-review-insights.md); zero UI redesign)

This RFC ports Desktop's **OPT-A Day plan ranking engine** ([ADR-0021](../adr/0021-plan-day-importance-deadline-scoring.md), [RFC 0001](./0001-pace-aware-day-plan.md)) and the complete **Day plan prompt slot & retention loop** ([RFC 0002](./0002-drift-nudge-and-quick-rescue.md), [RFC 0003](./0003-weekly-review-nudge-and-recovery.md), [RFC 0004](./0004-day-1-to-4-first-win-activation.md)) into pure Dart plus thin `SharedPreferences` adapters.

## 2. Why

Mobile's [today_focus.dart](../../mobile/lib/src/today_focus.dart) still runs an outdated v0 ranking formula and has none of Desktop's daily retention loop:

- **Outdated ranking and budget:** Mobile uses a `240`-minute budget (Desktop is `320` minutes), ignores task `bucket`, `dueDate`, derived `Pace status`, and `completedPomodorosToday`, drops unfinished tasks whose `completed >= estimated` (`remaining = max(0, est - comp)`), and keeps `_skippedIds` only in ephemeral widget state so restarting the app resets the day's plan.
- **No prompt slot or nudges:** Mobile has no pure selectors or device-local state for the Cold-start prompt, Weekly review nudge, `One change` commitment line, Drift nudge with 4-tier KR rescue ladder, First-Win setup rules, or First-move line.

## 3. How it works

Everything stays strictly pure under `mobile/lib/src/domain/` with thin `SharedPreferences` adapters under `mobile/lib/src/storage/`. To avoid any circular dependency with [RFC 0013](./0013-mobile-session-engine-and-audio.md), all selectors take a pure `SessionFocusSnapshot` value object and an explicit `isDayPlanVisible` boolean rather than importing `SessionProvider` or Flutter lifecycle classes.

```mermaid
flowchart TD
  Inputs["Pure inputs:\nAppState slices + CyclePaceSnapshot\n+ SessionFocusSnapshot + isDayPlanVisible"] --> Rank["domain/today_focus_pure.dart\nOPT-A scoreTask() + pace fallback\nrankTasks() + buildTodayList()"]
  Inputs --> Slot["domain/prompt_slot.dart\nPriority arbiter: Cold-start > Review > Drift\n1 prompt/day + drift-only weekly backoff"]
  Slot --> CS["domain/first_win.dart\nCold-start + First-Win + First-move"]
  Slot --> RN["domain/review_nudge.dart\nLast-week status + One change"]
  Slot --> DN["domain/drift_nudge.dart\n+ domain/kr_rescue.dart (4-tier ladder)"]
  Rank --> Store1["storage/today_plan_store.dart\n(myokr_today_plan)"]
  Slot --> Store2["storage/prompt_store.dart\n(4 device-local SharedPreferences keys)"]
```

### Flow & module boundaries

1. **OPT-A ranking & `TodayPlan` (`domain/today_focus_pure.dart`, `storage/today_plan_store.dart`):**
   - Port `src/lib/today-focus-pure.ts` verbatim:
     - `DAILY_FOCUS_MINUTES = 320`, `getDailyPomodoroBudget`, `getMaxTaskBudgetShare`, `getEffectiveTaskShare`, `getCompletedPomodorosToday`, `remainingPomodoros` (`0` if completed, else `max(1, estimate - completed)`), `todaysSlice`.
     - `scoreTask`: Eisenhower (`do: 42`, `decide: 28`, `delegate: 8`, `delete: 0`) + `krImpact` (`off_track: 8`, `at_risk: 5`, `on_track: 2`, `not_set: 1`, `no_kr: 0`, with bounded `Pace status` fallback `at_risk: 4`, `behind_pace: 2.5`, `on_pace/ahead_of_pace: 1` when `confidence == 'not_set'`) + `bucketBoost` (`today: 10`, `this_week: 5`, `backlog: 0`) + `deadlineLift` (`1.15 * E * urgency` with lead-time shift `<= 2d`, 3d overdue peak, 14d decay, `0.25x` stale overdue backlog damping) + `finishProximity` (`1.5 + 2.5 * ratio`).
     - `getWhyReasons`, `DueSummary`, `rankTasks` (`shuffleTies` for Re-rank), `splitByCapacity`, `buildTodayList` (honors saved `TodayPlan.taskIds` + dynamic top-up up to `MAX_CARDS = 5` + `overflowCount`), plus Day plan queue helpers `mergeShownOrder`, `withTaskFirst(planned, taskId, afterNow)`, and `overBudget`.
   - `TodayPlanStore` persists `myokr_today_plan` (`{ date, taskIds, skippedIds }`) in `SharedPreferences` with local-date self-expiration and in-memory fallback (Rule 8).

2. **Shared prompt slot arbiter (`domain/prompt_slot.dart`):**
   - Priority order `[cold-start, weekly-review, drift]`.
   - One prompt per local day, pinned once shown; any rescue, dismissal, or handled-elsewhere event closes the slot until tomorrow without handing over to a lower-priority prompt.
   - Drift-only weekly backoff: 3 consecutive drift dismissals back off only the drift nudge to once a week (other prompts keep their own caps).
   - Pure transaction helpers for UI callers ([RFC 0015](./0015-mobile-focus-day-plan-ui.md)): `claimSlotDay`, `lockedRescue` (keeps an open starter form pinned during background syncs), and `giveSlotBack` (restores slot state if a save fails before reaching the doc).

3. **Shared 4-tier KR rescue ladder (`domain/kr_rescue.dart`):**
   - `rolledOverTaskGroups`, `actedOnToday` (using `SessionFocusSnapshot` so only a running focus session or a focus session paused **today** counts — never yesterday's stale pause or a break), `rescueFor` (`show_habit` -> `add_to_today` -> `move_to_cycle` with focus-history safety guard -> `starter_task`), and `newStarterTask` (`1` pomo, `do`, `today`, linked).

4. **Drift nudge, Review nudge & First-Win selectors (`domain/drift_nudge.dart`, `review_nudge.dart`, `first_win.dart`):**
   - **`drift_nudge.dart` (RFC 0002):** gate `markerPct >= 25`, open cycle, >= 7 days since the 1st of the cycle month, KR age >= 7 days, >= 1 whole unit behind, excludes `manual` / deleted-habit / recent `on_track` (<= 14d) / snoozed / acted-on-today; habit lapse (no tick yesterday or 2 days ago) judged against countable-days marker; exhausted Pomodoro budget restricts to habits only; final 7 days drop 0% KRs and rank smallest remaining gap first; 1 -> 3 -> 7 day per-KR snooze ladder pruned only on write.
   - **`review_nudge.dart` (RFC 0003):** targets last week only when its cycle had a KR created on or before Monday; states `reviewed`, `not_eligible`, `draft`, `due`; `backlog` wording when the week before was missed too (never a count); max 2 shown days per week; `Not this week`; `activeOneChange` & `hideOneChange`.
   - **`first_win.dart` (RFC 0004):** `isAutoTracked` (ignores manual), 7-day cold-start window anchored at `max(1st of month, earliest tracked KR createdAt)`, max 3 shown days per cycle, `Not this cycle`, `coldStartHint`, `rescueTaskGoesFirst`, `shouldAutoOpenSetup` (0 objectives, 0 tasks, `!setupDone`), `starterTargetKr`, `copySourceCycle`, `habitTicksCountFrom` (month-end edge notice), `stepFirstMove` (data-derived once-per-cycle line requiring a prior zero sighting, retracted if reverted to zero same day, silently consuming prior-day progress), `hideFirstMove`, `formatFirstMove`.

5. **Device-local prompt store (`storage/prompt_store.dart`):**
   - Tolerant per-field parsers and wrapped `SharedPreferences` adapters (with in-memory fallback, Rule 8) for all 4 keys.
   - **Visibility gate contract:** `recordShown` (slot pin + review 2-day cap + cold-start 3-day cap) and `stepFirstMove` (`zeroSeen` + `firstMove`) may mutate stored state **only** when `isDayPlanVisible == true`. This prevents hidden tabs or an open Walkthrough modal from silently burning prompt budgets.

## 4. Data

- **Automerge CRDT (`AppState`):** Zero schema changes and zero CRDT writes.
- **Device-local `SharedPreferences` keys (exact Desktop parity, Rule 8):**
  - `myokr_today_plan`: `{ date, taskIds, skippedIds }`
  - `myokr_day_plan_prompt`: `{ v: 1, date, promptId, krId, outcome, dismissStreak, weeklyUntil }`
  - `myokr_drift_nudge_dismissed`: `{ v: 1, entries: { "<cycleId>:<krId>": { snoozeUntil, count } } }`
  - `myokr_review_nudge_state`: `{ v: 1, weekStart, shownOn, shownVariant, dismissed, oneChangeHiddenWeek }`
  - `myokr_first_win_state`: `{ v: 1, setupDone, handledOn, coldStart, zeroSeen, firstMove }`

## 5. Safety

- **ADR-0021 non-inversion invariant:** `max(delegate) = 39.2 < 42.0 = min(do)` stays mathematically enforced (pace fallback caps `krImpact` at `4`, strictly below manual `at_risk = 5` and `off_track = 8`).
- **Fatigue budgets:** One prompt per day; drift-only weekly backoff; 1/3/7d per-KR snooze; 2-day weekly review cap; 3-day cold-start cap; `isDayPlanVisible` gate prevents invisible cap burn.
- **Midnight stale guard:** Every nudge carries `dateISO`; UI handlers re-check it before writing.
- **Zero circular dependencies:** `DayPlanController` (which joins these pure selectors with `SessionProvider` and `DayRolloverWatcher`) lives in [RFC 0015](./0015-mobile-focus-day-plan-ui.md), keeping `RFC 0012` strictly below `RFC 0013`.

## 6. Open questions

- None. All ranking weights, rescue tiers, snooze ladders, and prompt priorities are settled by [ADR-0021](../adr/0021-plan-day-importance-deadline-scoring.md) and [RFC 0001](./0001-pace-aware-day-plan.md)–[RFC 0004](./0004-day-1-to-4-first-win-activation.md).

## 7. Build steps

1. **Port OPT-A ranking & `TodayPlanStore`:** Implement `domain/today_focus_pure.dart` and `storage/today_plan_store.dart` (keeping a thin temporary compatibility adapter for legacy `TodayScreen` until [RFC 0015](./0015-mobile-focus-day-plan-ui.md)), with unit tests pinning the non-inversion invariant and capacity math (`tests/plan-day-scoring.spec.ts`, `tests/pace-aware-day-plan.spec.ts`).
2. **Port prompt slot & KR rescue:** Implement `domain/prompt_slot.dart` and `domain/kr_rescue.dart` with fixed-date unit tests.
3. **Port Drift, Review & First-Win selectors + `PromptStore`:** Implement `domain/drift_nudge.dart`, `domain/review_nudge.dart`, `domain/first_win.dart`, and `storage/prompt_store.dart` with golden test vectors matching `tests/drift-nudge.spec.ts`, `tests/review-nudge.spec.ts`, `tests/first-win.spec.ts`, and a test proving `isDayPlanVisible == false` never mutates `shownOn`, `zeroSeen`, or `firstMove`.
4. **Migrate legacy test:** Rewrite `mobile/test/today_focus_test.dart` for the 320-minute OPT-A engine and `buildTodayList`, and run `flutter analyze && flutter test`.
