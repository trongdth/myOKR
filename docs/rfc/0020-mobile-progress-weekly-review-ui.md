# RFC 0020: Mobile Progress Group UI (Part 2) — 3-Step Weekly Review & CycleWeekPicker

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0011](./0011-mobile-pace-and-review-insights.md) and [RFC 0014](./0014-mobile-design-system-and-shell.md))

This RFC builds Desktop's **3-step Weekly review** ([ADR-0019](../adr/0019-three-step-weekly-review-autosaved-drafts.md)) on mobile — including the two-level `CycleWeekPickerSheet`, debounced autosaved `Draft reviews`, `LinkSessionsSheet`, `FinishedReviewSummary`, and confirm-gated `Reopen review` — and retires all 5 legacy review and chart files.

## 2. Why

Mobile's legacy review stack (`review_screen.dart`, `review_wizard_screen.dart`, `review_history_widget.dart`, `review_entry_edit_sheet.dart`, `progress_chart_widget.dart`) is incompatible with Desktop's ADR-0019 review design:

- **Legacy `N+2`-step wizard with input state leak:** Old `ReviewWizardScreen` steps through one KR per page without `ValueKey(krId)` on its `TextFormField`s (leaking KR 0's text into KR 1), has no draft autosave, writes only legacy free-text `reflection` (never structured `prompts[]`), and cannot render Desktop's `prompts[]` in history.
- **Wrong week membership & missing workflows:** Uses intersecting month weeks (`getMondaysForCycle`) instead of exclusive cycle weeks, allows reviewing unfinished weeks incorrectly, lacks `Week at a glance`, `LinkSessionsModal`, `At-risk streak` warnings, `One change` commitments, `FinishedReviewSummary`, `Cycle closed` badge, and `Reopen review`.

## 3. How it works

```mermaid
flowchart TD
  Mount["WeeklyReviewTab mounts\n(Runs idempotent repairReviews() once)"] --> Picker["CycleWeekPickerSheet\nCycles newest-first (N of M reviewed)\nExclusive weeks accordion + >6-cycle search"]
  Picker -->|"No finished week"| Empty["Nothing to review yet"]
  Picker -->|"Completed review"| Summary["FinishedReviewSummary\nReviewed badge + Completed timestamp\nReopen review (confirm-gated)\nKey results as scored + Reflection + Pomos"]
  Picker -->|"Unreviewed / Draft\n(finished week only)"| Steps["3-Step Freely Navigable Flow\n+ step N/3 tab badge + This week card\n+ 1s debounced mergeReviewDraftInPlace\n+ dispose() flush"]
  Steps --> S1["1. Week at a glance\n4 stat cards + daily bars + KR moves\n+ Unlinked banner -> LinkSessionsSheet\n+ Last week you committed to"]
  Steps --> S2["2. Score key results\nAll cycle KRs on 1 screen (ValueKey)\nManual input / Derived read-only\nConfidence chips + At-risk streak warning"]
  Steps --> S3["3. Reflect\n<=3 dynamic prompts (incl. One change)\nFinish review -> completedAt + KR sync"]
```

### Screen sketches (375px `Weekly review` — Draft step & Finished summary)

```text
3-Step Draft (375px)                        Finished Review Summary (375px)
+------------------------------------+      +------------------------------------+
| [ Dec 2026 · W2 (7-13 Dec)    v ]  |      | [ Dec 2026 · W1 (30 Nov-6 Dec) v ] |
| [1 Glance] [2 Score*] [3 Reflect]  |      | [v] Reviewed · Sun 6 Dec, 20:14    |
| Saved just now   |  This week: 14p |      |                   [Reopen review]  |
+------------------------------------+      +------------------------------------+
| Ship v2 retention loop             |      | That week: 14p · 5h50 · 4/6 tasks  |
| * Finish 20 pomodoros   +4 this wk |      +------------------------------------+
|   [ 12 ] / 20 (auto)               |      | Key results as scored              |
|   [On track] [At risk] [Off track] |      | Finish 20 pomos        [On track]  |
|   > Linked tasks (3)  · Add note   |      |   12 / 20 · +4 that week           |
+------------------------------------+      | Write 4 essays         [At risk]   |
| * Write 4 essays   ! At risk 2 wks |      |   1 / 4 · +0 that week             |
|   [  1 ] / 4  (manual editable)    |      | [ Show 2 more ]                    |
|   [On track] [At risk] [Off track] |      +------------------------------------+
+------------------------------------+      | Reflection                         |
|           [ Next: Reflect -> ]     |      | One change: Block 9am for writing. |
+------------------------------------+      +------------------------------------+
```

### Flow & module boundaries

1. **`CycleWeekPickerSheet` (`mobile/lib/src/widgets/review/cycle_week_picker_sheet.dart`):**
   - Two-level accordion picker built on `MyOkrSelectSheet` anatomy: cycles sorted newest-first with `"N of M reviewed"` meta, expanding into exclusive cycle weeks (`getExclusiveCycleMondays`).
   - Disables unfinished weeks (`!isFinishedWeek`) and cycles with zero finished weeks; tags rows with `Reviewed`, `Draft`, `Not reviewed`, or `This week`.
   - When `> 6` cycles exist, renders a search bar with token-AND matching on cycle names and dates (matching Desktop `CycleWeekPicker.tsx:47-56`).
   - Default selection opens the most recent finished week (last week), so navigation from Day plan's Review nudge or Current cycle footer lands directly on last week with no extra deep-link state.

2. **Tab lifecycle, repairs & empty state (`mobile/lib/src/screens/progress/weekly_review_tab.dart`):**
   - Runs pure `repairReviews()` -> `applyReviewRepairsInPlace()` once on mount with an in-flight concurrency guard (never during app startup).
   - Displays `Nothing to review yet` empty state when no finished week is available.
   - Publishes `step N/3` badge to the `Weekly review` sub-tab while editing a draft (hidden when viewing a finished summary).
   - Keeps a compact collapsible `This week` / `That week` summary card (sessions, focus time, linked/unlinked progress bar).

3. **3-step freely navigable flow & debounced autosave (`mobile/lib/src/widgets/review/`):**
   - **Autosave:** Debounced (~1s) `mergeReviewDraftInPlace` tracking all 3 dirty sets (`dirtyEntryIds`, `dirtyPromptIds`, `dirtyDerivedEntryIds`) with status text (`Nothing to save yet` / `Saving...` / `Saved just now`). Flushes immediately inside `dispose()` (guaranteed to fire on tab switch because [RFC 0014](./0014-mobile-design-system-and-shell.md) replaced `IndexedStack` with conditional rendering!). If `deletedExternally == true` (draft removed on Desktop while open), displays an explicit notice instead of resurrecting the deleted draft.
   - **Step 1 — `WeekAtAGlance`:** 4 stat cards (Sessions + delta, Focus time + avg/day, KR-linked Tasks done/carried, Habits % + missed weekdays), 7-day sessions bar chart + rule-based insight sentences, `Key results that moved` (top 3 + `othersNoSessions`), `Unlinked sessions` banner opening **`LinkSessionsSheet`** (assigns unlinked week tasks to cycle KRs in-place via `assignTaskKeyResults`, refreshing step 1/2 numbers live), and prior week's `Last week you committed to` line (`commitmentForWeek`).
   - **Step 2 — `ScoreKeyResults`:** Renders every key result in the cycle on one scrollable screen. Every editable numeric input and note field carries an explicit `ValueKey(krId)` so form state never leaks across rows. Derived KRs show read-only computed values; manual KRs allow numeric editing. Each row offers `On track` / `At risk` / `Off track` chips, collapsible `Linked tasks this week`, collapsible `Add note` / `Note`, and a rose `At-risk streak` warning when flagged `>= 2` consecutive completed weeks. Shows `"N of M key results scored"` (unscored KRs do not block finishing).
   - **Step 3 — `ReflectStep`:** Renders up to 3 dynamic prompts from `buildReflectPrompts` (at-risk streak, biggest positive mover, `free` fallback, always ending with `One change for next week?`). Tapping `Finish review` stamps `completedAt` via `saveCompletedReview` and runs `syncKeyResultsFromReviewsInPlace`.

4. **`FinishedReviewSummary` (`mobile/lib/src/widgets/review/finished_review_summary.dart`):**
   - Single-page read-only view for completed reviews (three step names shown as checked non-clickable markers).
   - Header displays `Reviewed` badge, formatted `Completed Sun 26 Apr, 20:14` subtitle, and confirm-gated **`Reopen review`** button (calls `reopenReview`, clearing `completedAt` in place back to a Draft). For unreviewed weeks of a past closed cycle, displays the muted `Cycle closed {date}` badge.
   - Stacked sections: `Key results as scored` (2-line mobile rows, capped at 3 rows with `Show N more` toggle), `Reflection` (renders answered `prompts[]` — never legacy `reflection`), and frozen `Where the pomodoros went` card.

## 4. Data

- **Automerge CRDT:** Uses [RFC 0009](./0009-mobile-crdt-core-and-sync.md) and [RFC 0011](./0011-mobile-pace-and-review-insights.md) in-place review writers (`mergeReviewDraftInPlace`, `saveCompletedReview`, `reopenReview`, `applyReviewRepairsInPlace`, `assignTaskKeyResults`).
- **Device-local storage:** Zero new keys.

## 5. Safety

- **Finished-weeks-only rule:** Unfinished weeks stay disabled in `CycleWeekPickerSheet` so users never score an in-progress week prematurely.
- **No lost edits on tab switch or keyboard dismiss:** Conditional rendering guarantees `dispose()` flushes pending draft autosaves; all step inputs sit inside `SingleChildScrollView` with keyboard insets.
- **Idempotent guarded repair:** `repairReviews()` is guarded against concurrent invocations and writes only when derived values actually changed.
- **Confirm-gated reopen:** `Reopen review` explains clearly in `MyOkrConfirmDialog` that the review will leave charts/streaks until finished again.

## 6. Open questions

- None. All 3-step review rules, autosave semantics, and copy are settled by [ADR-0019](../adr/0019-three-step-weekly-review-autosaved-drafts.md), `CONTEXT.md`, and `docs/design-system.md`.

## 7. Build steps

1. **Build `CycleWeekPickerSheet`:** Implement two-level accordion picker with exclusive weeks, disabled unfinished weeks, tags, and `> 6`-cycle token-AND search, plus `cycle_week_picker_test.dart`.
2. **Build 3-step draft flow & `LinkSessionsSheet`:** Implement `WeekAtAGlance`, `LinkSessionsSheet`, `ScoreKeyResults` (with `ValueKey(krId)`), `ReflectStep`, `ThisWeekSummaryCard`, debounced autosave, `dispose()` flush, and `deletedExternally` banner.
3. **Build `FinishedReviewSummary` & wire `WeeklyReviewTab`:** Implement completed summary, `Reopen review`, `Cycle closed` badge, `Nothing to review yet`, `step N/3` tab badge, and mount-time `repairReviews()`; swap into `Progress -> Weekly review`.
4. **Retire legacy review files & migrate tests:** Delete `review_screen.dart`, `review_wizard_screen.dart`, `review_history_widget.dart`, `review_entry_edit_sheet.dart`, and `progress_chart_widget.dart`; replace `review_screen_test.dart`, `review_history_widget_test.dart`, `review_entry_edit_sheet_test.dart`, and `progress_chart_test.dart` with `weekly_review_tab_test.dart` and `cycle_week_picker_test.dart`; run `flutter analyze && flutter test`.
