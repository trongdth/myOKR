# RFC 0011: Mobile Derived Pace Engine & Weekly Review Insights Core

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0010](./0010-mobile-schema-normalizers-and-core-domain.md); zero UI redesign)

This RFC ports Desktop's derived **Pace engine** ([ADR-0020](../adr/0020-pace-status-derived.md), [RFC 0001](./0001-pace-aware-day-plan.md)) and **Weekly review insights & draft lifecycle** ([ADR-0019](../adr/0019-three-step-weekly-review-autosaved-drafts.md)) to pure Dart, along with in-place review draft merging, reopening, and repair orchestration in `StorageProvider`.

## 2. Why

Mobile currently lacks the entire analytical backbone shared by Desktop's Day plan, Objectives progress tab, and 3-step Weekly review:

- **No derived calendar pace:** Mobile has no `Pace marker`, no 4-state `Pace status` (`Ahead of pace`, `On pace`, `Behind pace`, `At risk`), no `Trajectory` series with gap breaks and dashed projections, no `Projected landing`, and no `Why` / `Pace check` weekly rate calculations.
- **No 3-step Weekly review math or draft lifecycle:** Mobile cannot compute `Week at a glance`, `Key results that moved`, consecutive `At-risk streaks`, `Unlinked sessions`, rule-based `Reflect` prompts (`prompts[]`), `One change` commitments, or autosaved `Draft reviews` and `Reopen review`.
- **Broken `repairReviews()` on every app boot (`storage_provider.dart:285, 610`):** Mobile runs `repairReviews()` on every `loadAllData()` with an off-by-one `prevSun` formula (`dt.weekday == monday ? 1 : dt.weekday`) and writes the entire `reviews` list back even when the user never opens Review.

## 3. How it works

All calculations stay 100% pure under `mobile/lib/src/domain/` and derive fresh numbers from normalized document slices without storing any derived status fields.

```mermaid
flowchart LR
  Slices["Normalized AppState slices\n(cycles, objectives, keyResults,\ntasks, history, habits, reviews)"] --> Pace["domain/pace.dart\ncomputeCyclePaceSnapshot()\nseriesForKr() / seriesForObjectives()\ncomputeWhyRows()"]
  Slices --> RevWeeks["domain/review_weeks.dart\nisDraftReview() / findReviewForWeek()\nisFinishedWeek() / commitmentForWeek()"]
  Slices --> RevInsights["domain/review_insights.dart\ncomputeWeekGlance() / computeKrMoves()\ncomputeAtRiskStreaks() / buildReflectPrompts()"]
  Slices --> Repair["domain/review_repair.dart\npure repairReviews()"]
  Pace --> Consumers1["RFC 0012 (Day plan & Nudges)\nRFC 0015 (Day plan UI)\nRFC 0019 (Objectives Pace UI)"]
  RevWeeks --> Consumers2["RFC 0012 (Review nudge & One change)\nRFC 0020 (Weekly review UI)"]
  RevInsights --> Consumers2
  Repair --> Provider["StorageProvider\n(runs on Review mount only,\nwrites in-place via RFC 0009)"]
```

### Flow & module boundaries

1. **Derived Pace engine (`mobile/lib/src/domain/pace.dart`, mirroring `src/lib/pace.ts` L1–721):**
   - `getCycleSpan`, `getCycleElapsedPercent` (local calendar days across exclusive span, 0..100, past pinned at 100%, unstarted at 0%), `isCycleClosed` (`todayISO >= span.end`).
   - `getPaceStatus`: `ahead_of_pace` (`> marker`), `on_pace` (`>= marker - 5`), `behind_pace` (`>= marker - 20`), `at_risk` (`< marker - 20`).
   - `getProjectedLanding`, `projectedEndpoint`, `pickWorst` (skips `landing == null`, picks lowest `landing`, breaks ties by lowest `progressPct`, then list order).
   - `krValueAsOf` with `liveManual` flag: on open cycles, honors a manual KR's stored `currentValue` when `kr.updatedAt` is finite, newer than the latest completed review's `completedAt`, `toLocalDateKey(kr.updatedAt) <= endDate`, and no newer draft review has an entry matching `manualFallback` (preventing `reopenReview` from leaking reopened draft values).
   - `krWeekHasActivity` (gap detection), `seriesForKr` (plotting every point including the live week at `dayOffset = weekIndex * 7`), and `seriesForObjectives` (including only member KRs with `toLocalDateKey(kr.createdAt) <= sunday`, using `krValueAsOf(..., isLiveWeek ? kr.currentValue : 0, liveManual: isLiveWeek)` so past weeks never project manual values backward).
   - `computeWhyRows`: uses fractional `elapsedWeeks = max(elapsedDays / 7, 1)` and `remaining = max(totalWeeks - floor(elapsedDays / 7), 1)`, unrounded objective `pctNow` mean, formatting `needed <= 0` as `'target met'` and `remaining == 1` as `'<N> next week'` (`'pts'` for objectives).
   - `computeCyclePaceSnapshot`: single source of truth returning `span`, `markerPct`, `closed`, `rollupPct`, per-objective summaries (`pct`, `paceStatus`, `zero`, `landing`, `krs[]`), `krPctById`, and `krPaceMap` populated **only when `markerPct > 0 && !closed && kr.targetValue > 0`**.
   - **Preserve both unlinked-session rules:** `countUnlinkedSessionsLastWeek` (in `pace.dart`, for `PaceCard`: any task with a non-empty `keyResultId` counts as linked) vs `countWeekSessions` (in `review_insights.dart`, for Weekly review & Analytics: linked only when `task.keyResultId` belongs to `cycleId`).

2. **Weekly review weeks & insights (`domain/review_weeks.dart`, `domain/review_insights.dart`, `domain/review_repair.dart`):**
   - `review_weeks.dart`: `isDraftReview` (`completedAt == null`), `findReviewForWeek` (completed wins over draft), `weekEndOf`, `isFinishedWeek` (`weekEnd < todayISO`), `weekReviewState`, `commitmentForWeek` (calendar-adjacent prior week's completed `one_change` answer only).
   - `review_insights.dart`:
     - `computeWeekGlance`: sessions + prior-week delta, focus minutes + elapsed-day average, cycle-scoped KR-linked task cohort (`tasksDone`/`tasksCarried`, using `toLocalDateKey(completedAt)`), elapsed-day habits percentage (clamped `<= 100%`) + missed weekdays, and rule-based peak-day / missed-habit insight sentences.
     - `computeKrMoves`: as-of start (`weekStart - 1 day`) to `weekEnd` deltas, top 3 + `othersNoSessions`.
     - `computeAtRiskStreaks`: consecutive **completed** reviews immediately before `weekStart` flagged `at_risk`/`off_track`, reported only when `streak >= 2`.
     - `countWeekSessions`, `cycleHasDerivedKrs`, and `buildReflectPrompts` (at most 3 prompts: longest at-risk streak -> biggest positive mover -> `free` fallback -> always `One change for next week?`).
   - `review_repair.dart`: pure `repairReviews()` using `previousSunday = addDaysStr(weekStartDate, -1)`, validating dates via `parseIsoDateParts`, skipping drafts and manual KRs, and returning only changed reviews.

3. **Storage & provider orchestration (`StorageProvider` + `pace_inputs.dart`):**
   - `loadPaceInputs()`: centralizes loading the 8 slices + `resolveTodayCycle` + `computeCyclePaceSnapshot` (shared by Day plan and `PlanDaySheet`).
   - Expose review lifecycle methods backed by [RFC 0009](./0009-mobile-crdt-core-and-sync.md) in-place transactions:
     - `mergeReviewDraftInPlace` accepting all 3 dirty sets (`dirtyEntryIds`, `dirtyPromptIds`, `dirtyDerivedEntryIds`) plus `requireExisting: true` (returning `deletedExternally: true` when another device deleted the draft so autosave never resurrects it).
     - `saveCompletedReview` (stamps `completedAt`, runs `syncKeyResultsFromReviewsInPlace`).
     - `reopenReview` (clears `completedAt` in place).
     - `deleteReviewDraftInPlace`, `applyReviewRepairsInPlace` (removed from `loadAllData()`, called only when Weekly review mounts), and `assignTaskKeyResults`.

## 4. Data

- **Automerge CRDT (`AppState`):** Zero new fields. A `Draft review` is a `WeeklyReview` with `completedAt` omitted.
- **Device-local storage:** No new keys.

## 5. Safety

- **ADR-0020 separation invariant:** `Pace status` is strictly derived and never writes to `kr.confidence`. `krPaceMap` stays empty on Day 1 (`markerPct == 0`), on closed cycles, and for KRs with `targetValue <= 0`.
- **ADR-0019 draft isolation:** Draft reviews never feed `Trajectory`, `At-risk streaks`, `One change`, or `syncKeyResultsFromReviewsInPlace`, and `reopenReview` never leaks reopened draft values into `liveManual`.
- **Concurrent-edit safety:** `mergeReviewDraftInPlace` preserves non-dirty entries/prompts modified by Desktop or MCP and refuses to recreate an externally deleted draft.
- **Idempotent repairs:** `repairReviews()` never runs on app startup and only writes when at least one derived entry actually differs.

## 6. Open questions

- None. All arithmetic and edge-case rules are pinned by [ADR-0019](../adr/0019-three-step-weekly-review-autosaved-drafts.md), [ADR-0020](../adr/0020-pace-status-derived.md), [RFC 0001](./0001-pace-aware-day-plan.md), and Desktop's `pace.ts` / `review-insights.ts` test suites.

## 7. Build steps

1. **Port `domain/pace.dart`:** Implement span, marker, status, landing, `krValueAsOf` (`liveManual` + reopen guard), `seriesForKr`, `seriesForObjectives`, `computeWhyRows`, `countUnlinkedSessionsLastWeek`, `pickWorst`, and `computeCyclePaceSnapshot` with fixed-date unit tests matching Desktop's `tests/pace-snapshot.spec.ts`.
2. **Port `domain/review_weeks.dart`, `domain/review_insights.dart`, and `domain/review_repair.dart`:** Implement all week-status, glance, mover, streak, unlinked-session, prompt, and repair helpers with fixed-date unit tests matching `tests/review-calculations.spec.ts`, `tests/review-insights.spec.ts`, and `tests/review-weeks-unification.spec.ts`.
3. **Wire provider orchestration & `loadPaceInputs()`:** Connect `mergeReviewDraftInPlace`, `saveCompletedReview`, `reopenReview`, `deleteReviewDraftInPlace`, `applyReviewRepairsInPlace`, and `assignTaskKeyResults` to `StorageProvider`; remove the unconditional `repairReviews()` call from `loadAllData()`.
4. **Verify tests:** Run `cd mobile && flutter analyze && flutter test` and verify zero pure-domain import violations.
