# RFC 0018: Mobile Plan Group UI (Part 2) — Objectives (P7)

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0010](./0010-mobile-schema-normalizers-and-core-domain.md) and [RFC 0014](./0014-mobile-design-system-and-shell.md))

This RFC rebuilds **Plan -> Objectives** (`ObjectivesTab`) to match Desktop's P7 `OKRApp` design (cycle selector with safe deletion & cloning, objective reward pills, `NewObjectiveSheet` with mode default targets, `StepperSheet`, and safe habit linking), replacing legacy `okr_screen.dart`.

## 2. Why

Legacy `mobile/lib/src/screens/okr_screen.dart` has five gaps and crash risks compared to Desktop P7:

- **Missing P7 UX:** No header **Reward pill** (ghost -> locked `Gift`+`Lock` -> 100% unlocked violet `Trophy`), no `StepperSheet` popover for adjusting manual values or derived targets, no `no tasks serving this KR` rose linkage hint, and no `+ Create new habit...` action inside the habit picker.
- **Missing draft target defaults:** Creating a new KR does not pre-fill `DEFAULT_KR_TARGET` (`manual: 100`, `focus_hours: 10`, `focus_pomodoros: 20`, `completed_tasks: 5`, `habit: 10`) or canonical mode units.
- **Orphaned-habit crash (`okr_screen.dart` `KeyResultFormSheet`):** When a `habit`-mode KR references a deleted habit ID, `DropdownButtonFormField` throws a Flutter assertion crash.
- **Incomplete cycle deletion guards:** Legacy mobile lets users delete cycles that hold `WeeklyReviews` or equal `resolveTodayCycle` (e.g., January during late December's opening exclusive week).
- **Desktop double-click & hover-delete do not translate to touchscreens:** Needs clear touch affordances without colliding with card expand/collapse.

## 3. How it works

```mermaid
flowchart LR
  ObjTab["ObjectivesTab (Plan -> Objectives)\nCalls ensureCyclesExist() ONLY here if 0 cycles"] --> CS["CycleSelectorSheet\nSwitch / Clone / New blank /\nAlways-visible trash (4 canDeleteCycle guards)"]
  ObjTab --> NewObj["NewObjectiveSheet\nName + Reward + 1st KR\n(applies DEFAULT_KR_TARGET on drafts only)"]
  ObjTab --> Card["ObjectiveCard\nChevron collapse + Reward pill (3 states)\n... overflow menu (Edit / Reward / Delete)"]
  Card --> KR["KeyResultRow\nMode picker (preserves existing targetValue!)\nValue badge -> StepperSheet\nConfidence picker + Linked Habit picker"]
```

### Screen sketch (375px `Plan -> Objectives`)

```text
+------------------------------------------+
| [ December 2026  v ]     [+ New object.] |
| Cycle progress                     38%   |
| [=============.........................] |  <- Violet (--color-objective)
| 14 days left · 2 objectives · 5 KRs      |
+------------------------------------------+
| v Ship v2 retention loop   [Trophy 100%] |  <- Unlocked violet reward pill
|   [====================================] |  <- (or dashed ghost / locked Gift)
|   42% · 2 key results              [...] |  <- Explicit menu replaces dbl-click
|                                          |
|   * Finish 20 focus pomodoros      [x]   |  <- Always-visible >=44pt delete
|     Pomodoros v · 3 tasks serving        |
|     [========............] 8/20  [On trk]|  <- Tap 8/20 -> Adjust Target sheet
|                                          |
|   * Daily reading habit            [x]   |
|     Habit Ticks v · Linked: Read 20m [v] |  <- Includes "+ Create new habit..."
|     [============........] 12/20 [At rsk]|
|                                          |
|   [ + Add key result ]                   |
+------------------------------------------+
```

### Flow & module boundaries

1. **Cycle seeding & `CycleSelectorSheet` (`mobile/lib/src/widgets/okr/cycle_selector_sheet.dart`):**
   - Calls `ensureCyclesExist()` (seeding `[currentMonth, nextMonth]`) **only** when `Plan -> Objectives` opens with zero cycles — never on `Day plan`, so `FirstWinSetup` still sees `resolveTodayCycle == null` on brand-new installs.
   - Lists cycles via `MyOkrSelectSheet` anatomy with an **always-visible trailing trash icon** (no hover-reveal on touchscreens) enabled only when all 4 `canDeleteCycle` guards pass (future month, zero objectives, not `resolveTodayCycle`, zero referencing reviews).
   - Footer actions: `+ New blank cycle` (`ensureCycleForMonth`) and `+ Clone this cycle` (`appendClonedCycleAtomic`, preserving `reward` and `habitId`, resetting `currentValue: 0` and `confidence: 'not_set'`).
   - Header displays violet `Cycle progress N%` bar (`--color-objective`), `+ New objective` button, and countdown line (`N days left · X objectives · Y key results`).

2. **`NewObjectiveSheet` (`mobile/lib/src/widgets/okr/new_objective_sheet.dart`):**
   - Captures objective title, optional reward, and first key result (`title`, `completionMode`, `targetValue`, `unit`, optional `habitId`).
   - Applies `DEFAULT_KR_TARGET` and `COMPLETION_MODE_META[mode].unit` automatically when switching mode **on new draft KRs only** (matching Desktop `useKrDraft`).
   - Submits atomically via `createGoalAtomic` ([RFC 0009](./0009-mobile-crdt-core-and-sync.md)).

3. **`ObjectiveCard` (`mobile/lib/src/widgets/okr/objective_card.dart`):**
   - Tap header/chevron to expand/collapse. Uses an explicit `⋯` menu (`Edit title`, `Edit reward`, `Delete` via confirm dialog) instead of Desktop double-click.
   - **3-state Reward pill:** empty dashed ghost (`+ Add reward` -> inline/sheet edit), locked (`Gift` + `Lock` when progress `< 100%`), unlocked (`Trophy` with violet tint when progress `== 100%`).
   - Preserves any existing `description` field on edits without cluttering the P7 card (matching Desktop `ObjectiveCard.tsx`).

4. **`KeyResultRow` (`mobile/lib/src/widgets/okr/key_result_row.dart`):**
   - Mode `MyOkrSelectSheet`: switching mode on an **existing** KR updates `completionMode`, `unit`, and clears `habitId` when leaving `habit` mode, **without overwriting `targetValue`** (matching Desktop `KeyResultRow.tsx:53-61` so user targets are never destroyed).
   - Linkage subtitle: shows task count or rose `"no tasks serving this KR"` for task-driven modes; shows `Linked habit` `MyOkrSelectSheet` for `habit` mode (gracefully displaying a fallback label if `habitId` is orphaned, with footer action `+ Create new habit...` navigating to `Focus -> Habits`).
   - Value badge: for `manual` KRs, tapping opens `MyOkrStepperSheet` to adjust `currentValue` (and target); for derived KRs, locks `currentValue` read-only and opens `MyOkrStepperSheet` to adjust `targetValue` only.
   - Confidence-colored bar + `Confidence` `MyOkrSelectSheet` (`On track` / `At risk` / `Off track` / `Not set`) + always-visible delete button (>=44x44pt) with confirm dialog.

## 4. Data

- **Automerge CRDT:** Uses [RFC 0009](./0009-mobile-crdt-core-and-sync.md) in-place writers (`ensureCyclesExist`, `ensureCycleForMonth`, `appendClonedCycleAtomic`, `deleteCycleInPlace`, `createGoalAtomic`, `appendKeyResult`, `updateObjectiveInPlace`, `deleteObjectiveInPlace`, `updateKeyResultInPlace`, `deleteKeyResultInPlace`).
- **Device-local storage:** Zero new keys.

## 5. Safety

- **Derived KR protection:** UI and `updateKeyResultInPlace` both reject manual `currentValue` edits on non-manual KRs (`DERIVED_KR_READONLY`).
- **Atomic cascade cleanup:** Deleting an objective or KR clears orphaned `task.keyResultId` pointers in the same CRDT transaction.
- **No accidental target loss:** Changing `completionMode` on an existing KR never overwrites `targetValue`.
- **Safe orphan handling:** Missing/deleted `habitId` never crashes the picker.

## 6. Open questions

- None. All P7 interaction rules, reward states, and target preservation rules are settled by Desktop `OKRApp` and `tests/objectives-revamp.spec.ts` / `tests/objective-rewards.spec.ts`.

## 7. Build steps

1. **Build `CycleSelectorSheet` & `NewObjectiveSheet`:** Implement safe 4-guard cycle deletion, cloning, and draft `DEFAULT_KR_TARGET` auto-fill.
2. **Build `ObjectiveCard` & `KeyResultRow`:** Implement 3-state Reward pill, `⋯` touch menu, `StepperSheet` wiring, mode switching without overwriting existing `targetValue`, and orphan-safe Habit picker with `+ Create new habit...`.
3. **Swap into `MainLayout` & migrate tests:** Mount `ObjectivesTab` in `Plan -> Objectives`, delete `okr_screen.dart`, replace `okr_screen_test.dart` with `objectives_tab_test.dart` (covering orphan `habitId`, reward pill states, target preservation on mode switch, and 4 cycle-delete guards), and run `flutter analyze && flutter test`.
