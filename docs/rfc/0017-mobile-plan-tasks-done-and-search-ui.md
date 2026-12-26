# RFC 0017: Mobile Plan Group UI (Part 1) — Tasks, Done, Task Detail (P4) & Global Search

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0010](./0010-mobile-schema-normalizers-and-core-domain.md) and [RFC 0014](./0014-mobile-design-system-and-shell.md))

This RFC builds **Plan -> Tasks** (bucketed Board & List views, week filter, `SERVING` objectives strip, `Completed today` strip), activates **Plan -> Done** (P5), rebuilds **Task detail** (P4 with Markdown **Notes**, sub-tasks, comments, bucket, and due date), and activates the AppBar **Global search** sheet (`CommandKModal` parity). It retires `LegacyTasksBridge` and legacy `task_details_sheet.dart`.

## 2. Why

Mobile currently has only a flat unbucketed task list (temporarily bridged in `LegacyTasksBridge`), no `Done` archive screen, no global search, and a legacy `TaskDetailsSheet` with four concrete defects:

- Missing `bucket` (`Today` / `This week` / `Backlog`), missing `dueDate` picker, plain-text `description` instead of Markdown **Notes**, and no `Complete` / `Reopen` action.
- Still shows and saves `weeklyPomodoroPlan`, which Desktop removed.
- Crashes Flutter's `DropdownButton` whenever a task links to a KR from a past cycle or deleted KR.
- Copies stale `widget.task` on save instead of reading the latest task from `StorageProvider`, risking overwriting concurrent updates.

## 3. How it works

```mermaid
flowchart TD
  Plan["Plan Group Shell (RFC 0014)"] --> Tasks["TasksTab\nWeek filter + SERVING strip + Quick-add\nBoard (Today/Week/Backlog) <-> List + Bulk\n+ Completed today strip (local midnight)"]
  Plan --> Done["DoneTab (sub-tab activated)\nFilters + Summary + Day-grouped 2-line rows"]
  AppBar["AppBar Search Icon (activated)\n(+ Cmd+K on hardware keyboard)"] --> Search["GlobalSearchSheet\nScope chips + Highlighted matches\n+ Trailing Start button"]
  Tasks --> Detail["TaskDetailSheet (P4)\nLive task + 4-cell Meta + PomoEstimate\nMarkdown Notes + Sub-tasks + Comments"]
  Done --> Detail
  Search --> Detail
```

### Screen sketches (375px `Tasks` & `TaskDetailSheet`)

```text
Plan -> Tasks (375px)                       TaskDetailSheet P4 (375px)
+------------------------------------+      +------------------------------------+
| [All weeks v]      [Board | List]  |      | Draft CRDT spec          [> Start] |
| SERVING: Ship v2 42% · Essays 0%!  |      | [Complete]                     [x] |
+------------------------------------+      +------------------------------------+
| [ Add a task...    ] [Do][KR][Add] |      | Priority: Do   | Bucket: Today     |
+------------------------------------+      | Due: Fri 31 Jul| KR: Four essays   |
| [Today 3] [This week 4] [Backlog 7]|      +------------------------------------+
+------------------------------------+      | Pomodoros  [====....]   2 / 4 [v]  |
| [ ] Draft CRDT spec      [Do] [..] |      +------------------------------------+
|     Four essays · 2/4p · Fri 31 Jul|      | Notes                      [Edit]  |
+------------------------------------+      | Rendered GFM markdown, lists, and  |
| > Completed today (2)              |      | code blocks with [Copy] button...  |
+------------------------------------+      +------------------------------------+
                                            | [Sub-tasks 2/5]   [Comments 1]     |
                                            | [v] Fix ObjType::Text read         |
                                            |  ... 1 more · 1 completed          |
                                            +------------------------------------+
                                            | Created 12 Dec         [Delete]    |
                                            +------------------------------------+
```

### Flow & module boundaries

1. **`TasksTab` (`mobile/lib/src/screens/plan/tasks_tab.dart`, `TasksView` parity):**
   - **Cycle week filter:** `MyOkrSelectSheet` for `{Cycle} · All weeks` or `Week 1..N` (matching `PlanTabStrip.tsx` / `TasksView.tsx:107-130`, filtering by `dueDate` with `createdAt` fallback).
   - **`SERVING` objectives strip:** Horizontal scrollable chips showing active cycle objectives with progress bars, `0% · no tasks` warning, and `Open Objectives ->` link.
   - **Persistent quick-add row:** Title input, Priority `MyOkrSelectSheet`, KR `MyOkrSelectSheet`, and `Add` button (creates into `backlog` via `appendTask`).
   - **`Board` view (mobile-ergonomic):** Segmented pills (`Today`, `This week`, `Backlog`) with counts, sorted by `computeTaskImportance`. Each `TaskCard` shows a tick-to-complete checkbox (`isCompleted` + `completedAt`), title, `⋯` move menu (`Today` / `This week` / `Backlog` / `Mark done`), `displayedPomoCount` (`min(completed + (focusRunning ? 1 : 0), estimated)`), Eisenhower badge, KR chip/picker, and due chip (rose when overdue).
   - **`List` view (replaces 8-col HTML table):** `Group by` (`bucket` / `keyResult` / `priority`), `Sort` (`priority` / `due` / `pomos`), compact multi-line mobile cards with inline metadata chips, and checkbox multi-select with a sticky bulk action bar (`Move to Today / This week / Backlog`, `Priority: Do / Decide` via `applyTasksDiffInPlace`).
   - **`Completed today` strip:** Collapsible strip at the bottom of `Tasks`, keyed by **local midnight** (`DayRolloverWatcher` + `toLocalDateKey`, avoiding Desktop's UTC midnight quirk), sorted ascending by completion time (newest last), dimmed surface with 45% green left stripe, `HH:MM`, tapping card body opens `TaskDetailSheet`, checkbox opens confirm-gated `Reopen task`.

2. **`DoneTab` (`mobile/lib/src/screens/plan/done_tab.dart`, `DoneView` P5 parity):**
   - Activates the `Plan -> Done` sub-tab in `MainLayout` (with in-cycle count badge).
   - Filters: `This week` toggle chip, Key Result `MyOkrSelectSheet` & Priority `MyOkrSelectSheet` with trailing result counts.
   - Summary line: `N pomodoros spent · X.X average per task`.
   - Day-grouped sections (`Today`, `Yesterday`, formatted dates) rendering **2-line mobile rows** (leading green rounded-square checkbox opening non-danger `Reopen task` `MyOkrConfirmDialog` + title + `HH:MM`; second line = KR + `X/Y pomos`).

3. **`TaskDetailSheet` (`mobile/lib/src/widgets/plan/task_detail_sheet.dart`, P4 parity):**
   - Always reads the live task by `taskId` from `StorageProvider` (never stale `widget.task`), auto-closes cleanly if deleted externally via sync, and removes `weeklyPomodoroPlan` completely.
   - **Pinned header:** Tap-to-edit title, green `Completed` pill when done, solid cyan `Start` (`SolidPlayPauseIcon`), ghost `Complete`/`Reopen`, close `×`.
   - **4-cell metadata bar:** `Priority`, `Bucket`, `MyOkrDatePickerSheet` Due, and `Key result` `MyOkrSelectSheet` (safe across past-cycle and deleted KRs).
   - **Pomodoros band:** Progress bar + tappable count opening `PomoEstimateSheet` (`1..20` hold-repeat).
   - **Full-width Notes:** Read-only rendered GFM Markdown via `MyOkrMarkdownView`; tapping or pressing `Edit` swaps to raw Markdown editor (`isScrollControlled: true` + keyboard inset padding) with explicit `Cancel` / `Save`, silent flush on dismiss/app background, and an external-update conflict notice via `expectedUpdatedAt` ([RFC 0009](./0009-mobile-crdt-core-and-sync.md)).
   - **Sub-tasks & Comments tabs:**
     - Sub-tasks: progress bar, 4-row collapse (`SUBTASKS_VISIBLE = 4`, `"N more · M completed"`), `ReorderableListView` drag reorder, inline edit, confirm-gated delete (`todoOps`).
     - Comments: add row, inline edit, confirm-gated delete (`commentOps`).
   - **Pinned footer:** `Created {date} · updated {rel} · {n} pomodoros logged` + red confirm-gated `Delete task` (warns explicitly when `TASK_HAS_HISTORY`).

4. **`GlobalSearchSheet` (`mobile/lib/src/widgets/plan/global_search_sheet.dart`, `CommandKModal` parity):**
   - Activates the AppBar Search button in `MainLayout` (and binds `Cmd+K`/`Ctrl+K` for external keyboards).
   - Session-persisted scope chips (`Everything`, `Open`, `Completed`, `Sub-tasks`, `Notes`), highlighted match spans, ±60-char Notes snippets, 3 groups (`Open`, `Completed`, `Inside tasks`).
   - **Touchscreen action mapping:** Tapping a row opens `TaskDetailSheet`; every open task row renders an explicit trailing `Start` button (never hover-only); inline complete checkbox & confirm-gated Reopen.

## 4. Data

- **Automerge CRDT:** Uses [RFC 0009](./0009-mobile-crdt-core-and-sync.md) granular in-place writers (`appendTask`, `updateTaskInPlace` with `todoOps`/`commentOps`/`expectedUpdatedAt`, `applyTasksDiffInPlace`, `toggleTasksCompletionInPlace`, `deleteTaskInPlace`).
- **Device-local storage:** Keeps last search scope in memory for the current session. Zero new persisted keys.

## 5. Safety

- **Input & search budgets:** Enforces `WRITE_CAPS` (`title <= 300`, `notes <= 32,000`, `estimatedPomodoros 0..20`); debounces `GlobalSearchSheet` input (150 ms) and caps rendered rows per group so 1,000+ tasks stay smooth.
- **History & delete guards:** Deleting a task with logged sessions warns clearly in `MyOkrConfirmDialog`; reopening a done task always asks for confirmation.
- **Zero stale-overwrite or orphan-KR crashes:** Live lookup by `taskId` and `MyOkrSelectSheet` eliminate both legacy `TaskDetailsSheet` bugs.

## 6. Open questions

1. **Legacy `EisenhowerMatrixScreen` (`mobile/lib/src/screens/eisenhower_matrix_screen.dart`):**
   - Desktop no longer mounts a standalone 2x2 Eisenhower matrix modal (unmounted legacy `PrioritizeModal.tsx`).
   - **Option A (Recommended):** Keep `EisenhowerMatrixScreen` as an optional quick-triage button/sheet inside `TasksTab` (re-themed in Obsidian Studio v2) since tap-to-assign works well on touchscreens.
   - **Option B:** Retire `eisenhower_matrix_screen.dart` and `eisenhower_matrix_test.dart` to match Desktop 1:1.

## 7. Build steps

1. **Build `TaskDetailSheet` (P4) & `GlobalSearchSheet`:** Implement live task binding, Markdown Notes with conflict notice, 4-row sub-task collapse, comment edit/delete, and debounced scoped search; enable AppBar Search icon in `MainLayout`.
2. **Build `TasksTab` & `DoneTab`:** Implement week filter, `SERVING` strip, Board/List + bulk multi-select, local-midnight `Completed today` strip, and `DoneTab`; enable `Plan -> Done` sub-tab.
3. **Retire legacy views & migrate tests:** Delete `LegacyTasksBridge` and `task_details_sheet.dart` (and `eisenhower_matrix_screen.dart` if Option B is chosen); replace `task_details_sheet_test.dart` and add `tasks_tab_test.dart`, `done_tab_test.dart`, and `global_search_sheet_test.dart`; run `flutter analyze && flutter test`.
