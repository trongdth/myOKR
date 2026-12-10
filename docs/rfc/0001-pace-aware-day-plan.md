# RFC 0001: Pace-Aware Day Plan & Cycle Card

## 1. Status & goal

**Status:** Draft (Desktop-only; `mobile/` is out of scope)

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
  Slices["Loaded slices<br/>(cycles, objectives, keyResults,<br/>tasks, history, habits, reviews)"] --> Helper["src/lib/pace.ts<br/>computeCyclePaceSnapshot()"]
  Helper -->|"objective progress, Pace marker,<br/>derived Pace status"| Card["DayPlanBody.tsx<br/>Current cycle card"]
  Helper -->|"Map of keyResultId to PaceStatus"| Rank["src/lib/today-focus.ts<br/>scoreTask() fallback when Confidence is not_set"]
  Rank --> DayPlan["DayPlanBody.tsx<br/>Day plan queue"]
  Rank --> Modal["PlanDayModal.tsx<br/>Plan day preview"]
```

### Flow & module boundaries

1. **Shared pure snapshot (`src/lib/pace.ts`):** Add a pure helper `computeCyclePaceSnapshot(cycle, objectives, keyResults, ctx, todayISO)` that reuses `getCycleSpan`, `getCycleElapsedPercent`, `krValueAsOf`, and `getPaceStatus`. It returns:
   - `markerPct`: single cycle-wide elapsed percentage (`0..100`).
   - `cycleRollupPct`: unweighted mean of the cycle's objectives (`Cycle roll-up`).
   - `objectives`: per-objective `progressPct`, `paceStatus`, and `landing`.
   - `krPaceMap`: `Map<string, PaceStatus>` for every key result in the active cycle (omitted when `markerPct === 0` so Day 1 never penalizes `0%`).
2. **Honest Current cycle card (`src/components/DayPlanBody.tsx`):**
   - Load `reviews` alongside the existing slices in `DayPlanBody.tsx` so `PaceDataContext` matches the `Objectives tab` number for number.
   - Render each objective bar with the vertical `Pace marker` tick (`markerPct`).
   - Color bar fill and percentage from derived `Pace status` using Obsidian Studio semantic tokens (`docs/design-system.md`): `--okr-on-track` for `On pace` / `Ahead of pace`, `--color-pace-behind` for `Behind pace`, `--color-risk` for `At risk`, and neutral grey when `progressPct === 0` (matching ADR-0020's zero-is-grey rule).
   - Keep `Confidence` and `Pace status` strictly separate in copy and behavior (never merge or overwrite `kr.confidence`).
3. **Bounded pace fallback in `scoreTask` (`src/lib/today-focus.ts`):**
   - Accept an optional `krPaceMap?: ReadonlyMap<string, PaceStatus>` in `scoreTask`, `rankTasks`, and `buildTodayList`.
   - When a task's linked key result has an explicit `Confidence` (`on_track`, `at_risk`, `off_track`), keep ADR-0021's exact weights (`2`, `5`, `8`).
   - Only when `kr.confidence === 'not_set'` and `krPaceMap` has an entry for `kr.id`, map derived `Pace status` inside the existing `0..8` `krImpact` band:
     - `at_risk` -> `5`
     - `behind_pace` -> `3`
     - `on_pace` / `ahead_of_pace` -> `1`
   - Pass `krPaceMap` from both `DayPlanBody.tsx` and `PlanDayModal.tsx` so the live queue and `Plan day` preview always agree.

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

- **ADR-0021 non-inversion invariant:** Pace fallback caps `krImpact` at `5` (strictly below the existing `8` ceiling for `off_track`). Therefore `max(delegate) = 39.2 < 42.0 = min(do)` stays mathematically unchanged; a `delegate` task can never outrank a `do` task.
- **ADR-0020 separation invariant:** `Pace status` never writes back to `kr.confidence`. A user's manual weekly `Confidence` always wins when set.
- **No Day-1 false alarms:** When `markerPct === 0` (cycle has not started or Day 1), `krPaceMap` is empty and `0%` bars render neutral grey.
- **Rollover safety (ADR-0012):** Tasks linked to a prior cycle's key result are absent from the active cycle's `krPaceMap`; they fall back cleanly to `kr.confidence` without throwing or dropping subtitles.
- **Design-system compliance:** Use `--color-pace-behind` (never `--color-streak`) for `Behind pace`, `--color-risk` for `At risk`, zero raw hex values, and no new keyboard shortcuts (ADR-0011).
- **Pure-Node test isolation:** `src/lib/pace.ts` keeps zero imports from `okr-storage.ts` / Automerge so pure-Node tests stay fast and isolated.

## 6. Open questions

1. **Elapsed floor for ranking fallback:** Should `krPaceMap` start boosting `not_set` tasks as soon as `markerPct > 0` (once `getPaceStatus` yields `behind_pace` at >5 points behind, around Day 3), or wait until `markerPct >= 15` (~Day 4–5) so early-month ranking stays calm?
2. **`PlanDayModal` explanation line:** Should `PlanDayModal` show a subtle tooltip/subtitle note when a task's boost came from cycle pace fallback (for example, `Behind cycle pace`) rather than manual `Confidence`, or keep the existing `RANKED_BY_NOTE` unchanged?
3. **Prior-cycle rollover KRs in `Current cycle` card:** Should the card remain strictly scoped to the active cycle (matching today's `cycleObjectives` filter), with prior-cycle tasks continuing to rely on `Confidence` alone?

## 7. Build steps

1. **Add `computeCyclePaceSnapshot` in `src/lib/pace.ts`:** Pure helper returning `markerPct`, `cycleRollupPct`, per-objective pace items, and `krPaceMap`; add unit tests pinning Day 1 (`markerPct === 0`), mid-cycle `Behind pace` / `At risk`, and derived modes (`focus_pomodoros`, `completed_tasks`, `habit`).
2. **Add optional `krPaceMap` fallback to `src/lib/today-focus.ts`:** Update `scoreTask`, `rankTasks`, and `buildTodayList`; add unit tests verifying manual `Confidence` overrides pace, `not_set` uses pace fallback, and the `max(delegate) < min(do)` invariant holds.
3. **Wire `DayPlanBody.tsx` Current cycle card:** Load `reviews`, replace raw `kr.currentValue` and `avgPct === 0` risk logic with `computeCyclePaceSnapshot`, draw the `Pace marker` tick in `src/styles/today.css`, and pass `krPaceMap` into `buildTodayList`.
4. **Wire `PlanDayModal.tsx` & update tests:** Load the active cycle slices in `PlanDayModal.tsx` and pass `krPaceMap` into `rankTasks`; run `npx tsc --noEmit`, `npm run build`, and `npx playwright test` (updating Day plan visual/ranking baselines as needed).
