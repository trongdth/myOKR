# RFC 0015: Mobile Focus Group UI (Part 1) — Day Plan & Plan Day Sheet

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0012](./0012-mobile-day-plan-ranking-and-prompts.md), [RFC 0013](./0013-mobile-session-engine-and-audio.md), and [RFC 0014](./0014-mobile-design-system-and-shell.md))

This RFC builds `DayPlanController`, the **Day plan** screen (`Focus -> Day plan`), and the **Plan day** bottom sheet (`PlanDaySheet`), bringing Desktop's full daily retention loop ([RFC 0001](./0001-pace-aware-day-plan.md) through [RFC 0004](./0004-day-1-to-4-first-win-activation.md), [ADR-0021](../adr/0021-plan-day-importance-deadline-scoring.md), [ADR-0022](../adr/0022-day-plan-cycle-is-the-week-s-cycle.md)) to mobile and replacing legacy `TodayScreen`.

## 2. Why

Legacy `mobile/lib/src/screens/today_screen.dart` renders only a flat list of 5 cards with an outdated budget counter and misses every Desktop Day plan capability:

- No shared **Prompt slot** (Cold-start prompt, Weekly review nudge, or Drift nudge with 4-tier one-click rescue) and no quiet **First-move** or **One change** lines.
- No **First-Win setup** card or **CycleEmptyState** (`Copy <Prev>'s goals` / `Set a goal`) when starting fresh or entering a new month; empty plans dead-end instead of keeping panels visible.
- No **Current cycle** card with derived `Pace marker` ticks, 4-state `Pace status` bars, objective deep-links, or live 4-state Weekly review footer.
- No **Plan day** preview-and-commit sheet (`Re-rank`, capacity bar, reorder, overflow).
- Uses wrong semantic color for `delegate` tasks (cyan instead of orange `#f97316`) and mixes `completed` instead of `isCompleted`.

## 3. How it works

`DayPlanController` joins `StorageProvider`, `SessionProvider` (`sessionFocusTaskId`, `activeFocusTaskId`, `addTask`), `DayRolloverWatcher`, and the pure selectors from [RFC 0012](./0012-mobile-day-plan-ranking-and-prompts.md), computing `isDayPlanVisible = activeTabIsDayPlan && appResumed && !walkthroughOpen` so prompt caps are never spent while hidden.

```mermaid
flowchart TD
  Ctrl["DayPlanController\n(StorageProvider + SessionProvider +\nDayRolloverWatcher + RFC 0012 pure selectors)"] --> Slot["Prompt Slot (top, full-width)\nCold-start > Review nudge > Drift nudge\n+ shared RescueStrip & StarterTaskForm"]
  Ctrl --> Quiet["Quiet lines under slot\nFirstMoveLine + OneChangeLine"]
  Ctrl --> NOW["NOW area (always mounted)\nFirstWinSetup OR NowCard OR NothingQueuedCard"]
  Ctrl --> Stats["Today ring + Focus streak cards"]
  Ctrl --> UpNext["Up next list (Eisenhower border,\nreorder + promote-to-NOW)"]
  Ctrl --> Habits["Habits mini-panel (1-tap tick,\nscroll+highlight on Show habit)"]
  Ctrl --> Cycle["Current cycle card (Pace marker bars,\nCycleEmptyState, 4-state Review footer)"]
  Ctrl --> Modal["PlanDaySheet\n(OPT-A preview, Re-rank, capacity bar, Accept)"]
```

### Screen sketch (375px `Focus -> Day plan`)

```text
+------------------------------------------+
| Tuesday, 4 Aug            [* Plan day]   |  <- Day-first H1 + cyan outline button
+------------------------------------------+
| Write four essays               At risk  |  <- Prompt slot (flat hairline card)
| 4 essays to go, 3 weeks left.            |
|          [ Add starter task ] [Not today]|
+------------------------------------------+
| This week's one change: Block 9am.   [x] |  <- OneChangeLine (below slot)
+------------------------------------------+
| NOW                          [At risk]   |  <- NowCard (pill only when KR linked)
| Draft mobile CRDT spec                   |
| Ship v2 -> Write four essays   [==....]  |
| [ > Start focus ]              [ Skip ]  |  <- Single solid primary CTA
+------------------------------------------+
| Today  2/8 pomos | Focus streak   5d     |  <- Compact 2-col stats row
+------------------------------------------+
| Up next                                  |
| | Review normalizer bounds      [^]  2p  |  <- Eisenhower left edge (do/decide/delegate)
| | Fix Dropbox 409 check         [^]  1p  |
+------------------------------------------+
| Habits (2/4)                         [+] |  <- Scroll+highlight target for Show habit
| [v] Read 20 mins                  5d     |
| [ ] Morning run                   2d     |
+------------------------------------------+
| December cycle       Pace 45%       38%  |  <- Current cycle card
| Ship retention loop  [====|======  ] 42% |  <- 1px Pace marker tick; tap -> Objectives
| Write four essays    [==  |        ] 12% |
| Last week is ready to review         [>] |  <- Live 4-state Weekly review footer
+------------------------------------------+
```

### Flow & module boundaries

1. **Focus header (`FocusHeader`):**
   - Day-first date title (`"Tuesday, 4 Aug"`), right-side cyan-outlined `Plan day` button (`Asterisk` icon) shown **only** on `Day plan`, and static `resolveTodayCycle` label.
2. **Prompt slot & quiet lines (`mobile/lib/src/widgets/today/`):**
   - Renders above everything, including an empty plan. Shows at most one prompt per day (`ColdStartStrip`, `ReviewNudgeStrip`, or `DriftNudgeStrip`), sharing `RescueStrip` and inline `StarterTaskForm` (keeping `lockedRescue` pinned while typing).
   - Action or dismissal replaces the strip for 5 seconds with a short confirmation announcement and closes the slot until tomorrow.
   - `FirstMoveLine` (`First progress this cycle: ...`) and `OneChangeLine` (`This week's one change: ...`) sit directly below the slot as quiet hideable text rows, never cards.
3. **Panels stay visible on an empty plan (RFC 0004):**
   - **NOW area:**
     - `FirstWinSetup` (when auto-opened for a user with 0 objectives and 0 tasks who has not skipped, or opened via `Set a goal`): Step 1 defaults to `focus_pomodoros` (target `20`), writes cycle + objective + KR atomically (`create_goal_atomic`); for `habit` mode, creates the habit in Step 1 (`Create goal`), skips Step 2, and scrolls + highlights the new habit row. Step 2 offers `Start focus` or `Save for later` (only `Save for later` while a focus session runs or is paused today).
     - `NowCard`: shows a `Confidence` pill **only** when linked to a KR (`not_set` in neutral grey, `at_risk`/`off_track` in rose, `on_track` in green), KR breadcrumb, up to 8 pomo segments, single solid cyan `Start focus` primary CTA (`SolidPlayPauseIcon`), and ghost `Skip`.
     - `NothingQueuedCard`: inline starter form (`First step for <key result>`, `Add task`, stepping aside when the prompt slot offers a task rescue unless focused/holding text) + `Go to Tasks`.
   - **Stats row:** `Today` circular ring (`X/Y pomos` + sessions left) and `Focus streak` card (amber streak + personal best + 7-day strip).
   - **`Up next` list:** Excludes `delete` tasks; left accent stripe uses exact `EISENHOWER_META` colors (`do #ef4444`, `decide #eab308`, `delegate #f97316`). Reorderable via `ReorderableListView` drag handles + `↑` promote-to-NOW button, plus `+ N more in the backlog` footer.
   - **`Habits` mini-panel:** One-tap daily ticks via `setHabitTick` in-place ([RFC 0009](./0009-mobile-crdt-core-and-sync.md)), streak pill, `+` quick-add, and `GlobalKey` scroll + highlight target when `Show habit` rescue runs.
   - **`Current cycle` card:** Displays `cycleDisplayName`, `Pace N%` (when `markerPct > 0`), `rollupPct%`, up to 4 interactive objective rows with 4-state semantic bars + 1px `Pace marker` tick (tapping calls `requestObjectiveFocus(cycleId, objectiveId)`), `+N more` link, or `CycleEmptyState` (`<Month> has no goals yet.`, `Copy <Prev>'s goals`, `Set a goal`), ending in the live 4-state `Weekly review` footer button (`Last week is ready to review` / `Finish last week's review` / `Last week reviewed` / `Weekly review`).
4. **`PlanDaySheet` (`mobile/lib/src/widgets/focus/plan_day_sheet.dart`):**
   - Full-height modal sheet (`isScrollControlled: true`) snapshotting OPT-A ranking from `loadPaceInputs()` on open.
   - Displays capacity progress bar (`committed / budget`, rose when over), `"Tasks changed. Re-rank to refresh."` banner if background sync updates tasks while open, `Re-rank` button (shuffles ties, flashes `"No changes"` if order unchanged), `ReorderableListView` + row `⋯` menu (`Pin to top`, `Move to overflow`), `Capacity reached` divider + overflow rows with `Add anyway`, and `Accept · N tasks, M pomodoros` writing `TodayPlan`.

## 4. Data

- **Automerge CRDT:** Calls [RFC 0009](./0009-mobile-crdt-core-and-sync.md) in-place writers (`appendTask`, `assignTaskKeyResults`, `createGoalAtomic`, `copyGoalsToMonthAtomic`, `setHabitTick`).
- **Device-local storage:** Uses `TodayPlanStore` and `PromptStore` from [RFC 0012](./0012-mobile-day-plan-ranking-and-prompts.md). Zero new keys.

## 5. Safety

- **Persistence Rule 3:** `Skip`, `Not today`, `Not this week`, `Not this cycle`, and `Hide` update UI immediately before persisting; `FirstWinSetup` Step 2 opens only after Step 1 confirms storage so the starter task links to a persisted KR.
- **Single primary CTA rule:** `Start focus` (or `FirstWinSetup`'s active step button) is the sole solid cyan CTA on Day plan; all prompt strips use ghost buttons only.
- **Honesty invariants:** `0%` bars render neutral grey (ADR-0020); `Show habit` never writes a tick; `Add to today` states when it exceeds today's budget; `habitTicksCountFrom` warns on month-end days when ticks count from the 1st.
- **Stale midnight protection:** Prompt and First-Win handlers re-check local `dateISO` before writing and reload on `DayRolloverWatcher`.

## 6. Open questions

- None. All Day plan copy, prompt precedence, and rescue rules are fixed by [RFC 0001](./0001-pace-aware-day-plan.md)–[RFC 0004](./0004-day-1-to-4-first-win-activation.md) and [docs/design-system.md](../design-system.md).

## 7. Build steps

1. **Build `DayPlanController`:** Connect `StorageProvider`, `SessionProvider`, `DayRolloverWatcher`, and [RFC 0012](./0012-mobile-day-plan-ranking-and-prompts.md) selectors with explicit `isDayPlanVisible` gating and unit tests.
2. **Build Day plan widgets & `DayPlanTab`:** Implement `RescueStrip`, `StarterTaskForm`, `FirstWinSetup`, `NowCard`, `NothingQueuedCard`, `UpNextList`, `HabitsMiniPanel`, `CycleCard`, `CycleEmptyState`, `FirstMoveLine`, and `OneChangeLine`.
3. **Build `PlanDaySheet` & swap into `MainLayout`:** Mount `DayPlanTab` in `Focus -> Day plan`, remove legacy `today_screen.dart`, and wire deep-link handoff to `NavigationController`.
4. **Migrate tests:** Replace `today_screen_test.dart` with `day_plan_tab_test.dart` and `plan_day_sheet_test.dart` (375px viewport, keyboard insets, prompt visibility, rescue actions) and run `flutter analyze && flutter test`.
