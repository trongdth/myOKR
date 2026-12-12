# RFC 0001: Pace-Aware Day Plan & Cycle Card

## 1. Status & goal

**Status:** Built (Desktop-only; `mobile/` is out of scope)

This RFC brings derived calendar pace (`Pace marker` and `Pace status` from `src/lib/pace.ts`) into the `Day plan` Current cycle card and `Plan day` task ranking. Solo users get an honest daily view of cycle health right where they work, even before they score a `Weekly review`.

## 2. Why

Right now, calendar pace only lives on the Progress group's `Objectives tab` (`src/components/progress/objectives/ObjectivesProgressTab.tsx`). A solo user who opens `Day plan` every morning rarely switches to Progress until late in the month.

Two bugs in the daily loop make this blind spot worse:

- **Misleading Current cycle card (`src/components/DayPlanBody.tsx`):** The card reads stored `kr.currentValue` directly and flags an objective as at risk whenever `avgPct === 0`. On Day 1 of a fresh cycle, every `0%` objective turns red for no reason. On Day 15, an objective stuck at `15%` with unscored `Confidence` looks healthy because no weekly review has flagged it yet.
- **Unscored KRs stay flat in `Day plan` ranking (`src/lib/today-focus.ts`):** `scoreTask` only reads manual `Confidence` (`KR_IMPACT_WEIGHT`, ADR-0021). When a key result is `not_set` (typical during weeks 1 and 2, or after a skipped review), a task tied to a badly lagging key result scores the same `krImpact = 1` as one that is ahead of pace.

## 3. How it works

Everything stays derived at render and ranking time, matching [ADR-0020](../adr/0020-pace-status-derived.md). No new status field is stored.

```mermaid
flowchart LR
  Slices["Live slices<br/>(useSession + cycles, objectives,<br/>keyResults, habits, reviews)"] --> Helper["src/lib/pace.ts<br/>computeCyclePaceSnapshot()"]
  Helper -->|"objective progress, Pace marker,<br/>derived Pace status"| Card["DayPlanBody.tsx<br/>Current cycle card"]
  Helper -->|"shared single source of truth"| ObjTab["ObjectivesProgressTab.tsx<br/>Objectives tab"]
  Helper -->|"krPaceMap (markerPct > 0 and !closed)"| Rank["src/lib/today-focus.ts<br/>scoreTask() fallback when Confidence is not_set"]
  Rank --> DayPlan["DayPlanBody.tsx<br/>Day plan queue"]
  Rank --> Modal["PlanDayModal.tsx<br/>Plan day preview + Re-rank"]
  Card -->|"requestObjectiveFocus()"| Nav["navigation.ts -> ProgressApp -> ObjectivesProgressTab"]
```

### Flow & module boundaries

1. **Shared pure snapshot (`src/lib/pace.ts`) & shared loader (`src/lib/pace-inputs.ts`):** Add a pure helper `computeCyclePaceSnapshot(cycle, objectives, keyResults, ctx, todayISO)` that reuses `getCycleSpan`, `getCycleElapsedPercent`, `isCycleClosed`, `krValueAsOf`, and `getPaceStatus`, clamping `asOf` to `span.end` on closed cycles.
   - `todayISO` standardizes on local calendar date (`getLocalDateString()`) across `DayPlanBody`, `PlanDayModal`, `ObjectivesProgressTab`, `ProgressApp`, and `ProgressTabStrip`.
   - Normalize ISO `completedAt` / `createdAt` timestamps via `toLocalDateKey()` in `pace.ts` (`krValueAsOf`, `krWeekHasActivity`, `seriesForObjectives`) and `okr-storage.ts` (`getEffectiveCurrentValueAsOf` for `completed_tasks`) so evening/early-morning completions stay on their true local calendar day.
   - For `manual` KRs on live open-cycle reads (`{ liveManual: !closed }`), prefer `kr.currentValue` when `kr.updatedAt` is finite, newer than the latest completed review's `completedAt`, `toLocalDateKey(kr.updatedAt) <= endDate`, and no newer draft review has an entry matching `kr.currentValue` (preventing `reopenReview` from leaking reopened draft values).
   - Returns `markerPct` (`0..100`), `closed`, `rollupPct`, per-objective summaries (`pct`, `paceStatus`, `zero`, `landing`, per-KR `KrPaceSummary[]`), `krPctById`, and `krPaceMap` (`Map<string, PaceStatus>` populated **only when `markerPct > 0 && !closed && kr.targetValue > 0`**).
   - `loadPaceInputs()` in `src/lib/pace-inputs.ts` centralizes the 8-slice Automerge load + `computeCyclePaceSnapshot` derivation for `DayPlanBody` and `PlanDayModal`.
   - Refactor `ObjectivesProgressTab.tsx` (including its diagnostic `callout` via `pickWorst` on `snapshot.objectives`) to consume `computeCyclePaceSnapshot` as the single source of truth.
2. **Honest Current cycle card (`src/components/DayPlanBody.tsx`):**
   - Consume live `tasks`, `history`, `settings` from `useSession()` plus `reviews` (listening to both `myokr-data-synced` and `myokr-reviews-changed`, with sequence-guarded async loads and live `displayed`/`TodayPlan` recomputation when `useSession()` updates tasks or history in-place) so `Current cycle` and `NowCard` stay live on habit ticks and Pomodoro completions without tab switching.
   - Title uses `cycleDisplayName(activeCycle)`, paired with `Pace ${markerPct}%` (when `markerPct > 0`) and `${rollupPct}%`.
   - Render up to 4 interactive objective rows (`<button>` with phrasing `<span>` children and full `aria-label`), plus a `+N more` link when more than 4 objectives exist. Clicking an objective row deep-links via `requestObjectiveFocus(cycleId, objectiveId)` (`src/lib/navigation.ts`) so `Progress -> Objectives` opens with that objective selected and expanded (race-free across StrictMode double-mounts and async cycle/objective loads).
   - Render each bar with a 1px vertical `Pace marker` tick when `markerPct > 0` (using `color-mix(in srgb, var(--text-primary) 36%, transparent)`, clamped inside `[0px, calc(100% - 1px)]`), `0%` bars truly empty/grey, and 4-state semantic tokens matching `Objectives tab`: `--color-success` (`On pace` / `Ahead of pace`), `--color-pace-behind` (`Behind pace`), `--color-risk` (`At risk`), and neutral grey when `pct === 0`.
   - Keep `Confidence` and `Pace status` strictly separate in copy and behavior (never merge or overwrite `kr.confidence`).
3. **Bounded pace fallback in `scoreTask` (`src/lib/today-focus.ts`):**
   - `scoreTask` accepts an optional `paceStatus?: PaceStatus` (`rankTasks` and `buildTodayList` accept `krPaceMap?: ReadonlyMap<string, PaceStatus>`).
   - Normalize missing or invalid `kr.confidence` via `normalizeConfidenceKey()` (and validate `paceStatus` with own-property check) to guard against prototype keys or corrupted strings, keeping ADR-0021's exact weights (`2`, `5`, `8`) whenever `Confidence` is explicitly set.
   - Only when `confKey === 'not_set'` and a valid `paceStatus` is provided from `krPaceMap`, map derived `Pace status` strictly below manual `at_risk` (`5`):
     - `at_risk` -> `4`
     - `behind_pace` -> `2.5`
     - `on_pace` / `ahead_of_pace` -> `1`
   - Keep `confidenceRank = 1` for `not_set` so manual `Confidence` still wins tie-breaks. Expose `paceFallbackStatus: PaceStatus | null` on `ScoreBreakdown` and distinct pace wording (`"KR at pace risk"`, `"KR behind cycle pace"`) in `getWhyReasons`, while keeping `NowCard` and `PlanDayModal` uncluttered.
   - Pass `krPaceMap` from both `DayPlanBody.tsx` and `PlanDayModal.tsx` (stored on `PlanDayData` so `Re-rank` preserves pace scoring). Note that `Day plan` intentionally honors saved `myokr_today_plan` order for same-day stability; fresh pace shifts apply on new days, backlog fill, or `Plan day -> Accept`.

### Screen sketch (Current cycle card)

```text
+------------------------------------------+
| December cycle                       38% |
|                                          |
| Ship desktop retention loop          42% |
| [===========|==============            ] |  <- Pace marker tick at 35%
|                                          |
| Write four technical essays          12% |  <- tinted --color-risk (At risk)
| [===        |                          ] |
+------------------------------------------+
```

## 4. Data

- **Automerge CRDT (`AppState`):** Zero schema changes. Nothing is persisted.
- **`localStorage`:** No new keys. `myokr_today_plan` keeps its exact shape.
- **Mobile (`mobile/`):** Out of scope. Because `AppState` does not change, Dropbox CRDT sync with Flutter remains untouched.

## 5. Safety

- **ADR-0021 non-inversion invariant:** Pace fallback caps `krImpact` at `4` (strictly below manual `at_risk = 5` and `off_track = 8`). Therefore `max(delegate) = 39.2 < 42.0 = min(do)` stays mathematically unchanged; a `delegate` task can never outrank a `do` task.
- **ADR-0020 separation invariant:** `Pace status` never writes back to `kr.confidence`. A user's manual weekly `Confidence` always wins when set (`off_track 8 > manual at_risk 5 > pace at_risk 4 > pace behind 2.5 > manual on_track 2 > on pace / not_set 1 > no_kr 0`).
- **No Day-1 or closed-cycle false alarms:** `krPaceMap` is empty when `markerPct === 0` (Day 1), when `closed === true` (the 1–6 trailing calendar days after a cycle's final exclusive Sunday), or for KRs with `targetValue <= 0`. `0%` bars render neutral grey.
- **Rollover safety (ADR-0012):** Tasks linked to a prior cycle's key result are absent from the active cycle's `krPaceMap`; they fall back cleanly to `kr.confidence` without throwing or dropping subtitles.
- **Deep-link safety:** `navigation.ts` clears `pendingObjectiveFocus` whenever navigating to any section other than `objectives-progress`, and `ObjectivesProgressTab` consumes it once after async cycle/objective loads settle so deleted targets or StrictMode double-mounts never hijack future visits.
- **Design-system compliance:** Use `--color-success` (`On pace`/`Ahead of pace`), `--color-pace-behind` (never `--color-streak`), `--color-risk` (`At risk`), `color-mix()` for the pace tick (zero raw hex/RGB), minimum `--text-sm` above the fold, and no new keyboard shortcuts (ADR-0011).
- **Pure-Node test isolation:** `src/lib/pace.ts` keeps zero imports from `okr-storage.ts` / Automerge so pure-Node tests stay fast and isolated.

## 6. Open questions

- **Settled decisions (recorded in [ADR-0020](../adr/0020-pace-status-derived.md), [ADR-0021](../adr/0021-plan-day-importance-deadline-scoring.md), and `CONTEXT.md`):**
  1. `todayISO` standardized on local calendar date (`getLocalDateString()`), with `toLocalDateKey()` normalizing ISO timestamps across `pace.ts` and `okr-storage.ts`.
  2. Live manual KR precedence (`liveManual: !closed`) requires a newer finite `kr.updatedAt` on/before `endDate` and no matching newer draft review (`reopenReview` safety).
  3. Bounded `not_set` pace fallback (`4 / 2.5 / 1`) activates only when `markerPct > 0 && !closed && kr.targetValue > 0`, leaving `confidenceRank = 1` and preserving ADR-0021 `max(delegate) < min(do)`.
  4. Shared `computeCyclePaceSnapshot` + `loadPaceInputs()` act as single source of truth across `DayPlanBody`, `PlanDayModal`, and `ObjectivesProgressTab`.
  5. Race-free `requestObjectiveFocus(cycleId, objectiveId)` clears whenever navigating outside `objectives-progress` and consumes once post-load.

## 7. Build steps

1. **Harden `src/lib/pace.ts`, `src/lib/okr-storage.ts`, `src/lib/pace-inputs.ts`, and `ObjectivesProgressTab.tsx`:** Added `toLocalDateKey`, live manual KR `updatedAt` + `reopenReview` guard, `computeCyclePaceSnapshot` (clamping `asOf` to `span.end`), and `loadPaceInputs()`; standardized `todayISO` to `getLocalDateString()` across `ProgressApp`, `ProgressTabStrip`, and `ObjectivesProgressTab`.
2. **Add bounded `krPaceMap` fallback to `src/lib/today-focus.ts`:** Updated `scoreTask`, `rankTasks`, `buildTodayList`, `ScoreBreakdown`, and `getWhyReasons` with `normalizeConfidenceKey` and prototype-safe `paceStatus` checks.
3. **Wire race-free deep-link in `src/lib/navigation.ts`, `App.tsx`, `ProgressApp.tsx`, and `ObjectivesProgressTab.tsx`:** Added `requestObjectiveFocus` with cycle-match gating and one-shot consumption.
4. **Wire `DayPlanBody.tsx`, `today.css`, and `PlanDayModal.tsx`:** Connected live `useSession()` + `reviews` + live Pomodoro/habit updates, rendered 4-state `Current cycle` card with `Pace marker` and deep-links, wired `krPaceMap` in both `DayPlanBody` and `PlanDayModal`, added unit & E2E tests, and regenerated darwin + linux visual baselines.
