# RFC 0019: Mobile Progress Group UI (Part 1) — Focus Analytics & Objectives Pace (R3)

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0010](./0010-mobile-schema-normalizers-and-core-domain.md), [RFC 0011](./0011-mobile-pace-and-review-insights.md), and [RFC 0014](./0014-mobile-design-system-and-shell.md))

This RFC builds **Progress -> Focus analytics** (`FocusAnalyticsTab`) and activates **Progress -> Objectives** (`ObjectivesProgressTab`, [ADR-0020](../adr/0020-pace-status-derived.md)), including full touch-friendly `TrajectoryChart`, `PaceCard`, `DiagnosticCallout`, and deep-link handling from Day plan. Before deleting legacy `analytics_view.dart`, it extracts `parseImportPayload` and backup logic into `data_backup.dart` so no backup functionality is lost prior to [RFC 0021](./0021-mobile-settings-help-and-walkthrough.md).

## 2. Why

Mobile's legacy `analytics_view.dart` misses most of Desktop's Progress analytics, and the R3 Objectives Pace tab does not exist at all:

- **Thin Focus analytics:** Legacy `AnalyticsView` lacks cycle/week scoping and drill-down, lacks `Where your focus went` per-objective breakdown and dormant-objective detection, and lacks `Best time to focus` (2-hour window + 12-bar 24-hour histogram + abandonment insight).
- **Missing Objectives Pace tab (R3):** Mobile users cannot inspect `Pace marker` ticks, 4-state derived `Pace status`, weekly `Trajectory` with gap breaks and dashed projected landing, `Why it is behind` / `Pace check` weekly rate guidance, `Diagnostic callout`, or `Cycle roll-up`, nor can Day plan's Current cycle card deep-link into an objective's trajectory.
- **Hover tooltips fail on touchscreens:** Desktop SVG `<title>` tooltips on `TrajectoryCard` and heatmap/histogram bars do not work on phones and need explicit touch hit-testing.

## 3. How it works

```mermaid
flowchart LR
  Pure["RFC 0010 + RFC 0011 pure math\ncomputeFocusBreakdown()\ncomputeBestFocusWindow()\ncomputeCyclePaceSnapshot()\nseriesForKr() / seriesForObjectives()"] --> FA["FocusAnalyticsTab\nWeek/Cycle picker + 4 KPIs\nWeek<->Day drill-down + 35d Heatmap\nWhere focus went + Best time to focus"]
  Pure --> OP["ObjectivesProgressTab (activated)\nCycle-only picker + ObjectiveList\nDiagnosticCallout + TrajectoryChart\nPaceCard + RollupCard"]
  Nav["NavigationController\nrequestObjectiveFocus()"] -->|"One-shot deep-link\nfrom Day plan"| OP
  Legacy["analytics_view.dart\n(retired here)"] -->|"Extract first"| Backup["storage/data_backup.dart\n(preserved for RFC 0021)"]
```

### Screen sketches (375px `Focus analytics` & `Objectives Pace`)

```text
Progress -> Focus analytics (375px)         Progress -> Objectives (375px)
+------------------------------------+      +------------------------------------+
| [ December · All weeks        v ]  |      | [ December 2026               v ]  |
+------------------------------------+      +------------------------------------+
| Sessions   18 | Focus time  7h 30m |      | Cycle roll-up    38%  (-7 pts)     |
| Streak     5d | All time   142p    |      +------------------------------------+
+------------------------------------+      | v Ship v2 retention  [On pace] 42% |
| Sessions per week (tap bar -> day) |      |   [=========|===========       ]   |
|  W1 ███  W2 ████  W3 ██   W4 ░     |      |   * 20 pomodoros  [On pace]  40%   |
+------------------------------------+      |   * 4 essays      [At risk]  12%   |
| Last 5 weeks (tap cell for date)   |      +------------------------------------+
| [ ][.][o][O][#][.][ ]  (35 cells)  |      | ! Write 4 essays moved 12% in 45%  |
+------------------------------------+      |   of cycle; lands at 27%.          |
| Where your focus went              |      +------------------------------------+
| Ship v2     ██████████   12 (67%)  |      | Trajectory: 4 essays (tap dot)     |
| Unlinked    ████          6 (33%)  |      | 100|          ..--' pace needed    |
+------------------------------------+      |    |     o---' . . . projected     |
| Best time to focus: 08:00-10:00    |      |   0+----W1---W2---W3---W4---end    |
| 92% completed · 12-bar 24h chart   |      +------------------------------------+
+------------------------------------+      | WHY IT IS BEHIND                   |
                                            | Needed: 1/wk · Actual: 0.3/wk      |
                                            +------------------------------------+
```

### Flow & module boundaries

1. **Independent per-tab pickers (never shared across Progress tabs):**
   - `FocusAnalyticsTab` owns a `Week / Cycle overview` `MyOkrSelectSheet`.
   - `ObjectivesProgressTab` owns a `Cycle-only` `MyOkrSelectSheet` (no week dimension).
   - Both tabs keep independent selection state.

2. **`FocusAnalyticsTab` (`mobile/lib/src/screens/progress/focus_analytics_tab.dart`, `Analytics.tsx` parity):**
   - **4 KPI cards (`Sessions`, `Focus time` + goal progress bar, `Streak`, `All time` since earliest record):** dynamically adapt across Cycle overview (`all`), single Week drill-down, and Daily fallback, displaying delta pills vs previous cycle / previous week / 6-day average.
   - **Interactive bar chart:** `Sessions per week` (tapping any started week bar drills down into that week; unstarted slots render dashed; weekly goal dashed reference line) <-> `Sessions per day` (`<- Cycle overview` back button, daily goal reference line).
   - **5-week (35-day) heatmap:** 5 intensity levels using `--color-focus` opacity ramp; tapping any cell displays a dismissible callout with exact date and session count.
   - **`Where your focus went`:** Horizontal bars per objective + `Unlinked work` row (`computeFocusBreakdown`), plus a dormant-objective banner whenever an objective has `>= 2 weeks` without sessions.
   - **`Best time to focus`:** Winning 2-hour window, completion rate, insight sentence (`computeBestFocusWindow`), and interactive 12-bar 24-hour histogram (`computeFocusWindowBuckets`, tap bar to inspect window counts).

3. **`ObjectivesProgressTab` (`mobile/lib/src/screens/progress/objectives_progress_tab.dart`, R3 parity — ADR-0020):**
   - Activates the `Progress -> Objectives` sub-tab in `MainLayout` and wires full one-shot consumption of `NavigationController.consumePendingObjectiveFocus()` (expanding and selecting the target objective from Day plan's Current cycle card).
   - **`ObjectiveList`:** Accordion list (one objective expanded at a time), 1px `Pace marker` vertical tick on every objective and KR bar, 4-state derived `Pace status` pills (`Ahead of pace`, `On pace`, `Behind pace`, `At risk`), `0%` bars strictly neutral grey, defaulting selection to the worst-off KR (`pickWorst`) when no deep-link is pending.
   - **`DiagnosticCallout`:** Single amber callout directly beneath the objectives list naming the worst objective (lowest `Projected landing`) with its moved/landing figures, or the shorter `"has not moved in N% of the cycle"` form when `0%`. Hidden when all objectives are `On pace` or better, or when the cycle has no data.
   - **`TrajectoryChart` (`CustomPainter`):** Plots selected KR or rolled-up Objective weekly percent-of-target across the full exclusive cycle span (`W1..Wn` + `end`), dashed `pace needed` diagonal, broken line across zero-activity weeks (no interpolation across gaps), live dot for the current unfinished week, and dashed cyan projection to cycle close on open cycles (dropped on closed cycles). Supports **>=24px hit-test radius** tap-to-inspect callout pills showing exact week, value, and percent.
   - **`PaceCard`:** Right/stacked card showing `needed per week`, amber `actual average`, `to finish on target`, and last-week unlinked-sessions note (`countUnlinkedSessionsLastWeek`). Eyebrow switches strictly with `Pace status`: **`Why it is behind`** for `Behind pace` / `At risk`, **`Pace check`** for `On pace` / `Ahead of pace`. Hidden on closed cycles.
   - **`RollupCard`:** Cycle unweighted mean progress bar with `Pace marker` tick and signed gap in points.

4. **Backup preservation before retiring `analytics_view.dart`:**
   - Extract `parseImportPayload` and full 9-collection JSON Export/Import/Clear helpers into `mobile/lib/src/storage/data_backup.dart` (tested independently in `data_backup_test.dart`) before deleting `analytics_view.dart`, ready for [RFC 0021](./0021-mobile-settings-help-and-walkthrough.md).

## 4. Data

- **Automerge CRDT (`AppState`):** Read-only. Zero schema changes and zero writes.
- **Device-local storage:** Zero new keys.

## 5. Safety

- **Repaint performance budget:** `TrajectoryChart`'s `CustomPainter` implements tight `shouldRepaint` equality checks on series points, marker percent, and selected tooltip index so scrolling does not trigger redundant repaints.
- **Touch accessibility:** Every chart point, heatmap cell, and histogram bar uses >=24px hit-testing (with >=44pt row targets in `ObjectiveList`) and clear dismissible tap callouts (zero hover-only info).
- **ADR-0020 honesty:** `0%` bars render neutral grey; `PaceCard` never displays `"Why it is behind"` for an entity that is On pace or Ahead of pace.

## 6. Open questions

- None. All Progress analytics formulas, Trajectory gap/projection rules, and copy are settled by [ADR-0020](../adr/0020-pace-status-derived.md), [docs/design-system.md](../design-system.md), and `CONTEXT.md`.

## 7. Build steps

1. **Extract `storage/data_backup.dart`:** Move `parseImportPayload` and complete 9-collection backup helpers out of `analytics_view.dart` and add `data_backup_test.dart`.
2. **Build `FocusAnalyticsTab`:** Implement independent week/cycle picker, adaptive 4 KPI cards, interactive week/day bar drill-down, 35-day tap-to-inspect heatmap, `Where your focus went` + dormant banner, and `Best time to focus` + 12-bar histogram.
3. **Build `ObjectivesProgressTab` (R3):** Implement `ObjectiveList`, `DiagnosticCallout`, `TrajectoryChart` (`CustomPainter` + >=24px touch tooltips), `PaceCard`, `RollupCard`, and one-shot `requestObjectiveFocus` consumption; enable `Progress -> Objectives` sub-tab in `MainLayout`.
4. **Retire `analytics_view.dart` & migrate tests:** Delete `analytics_view.dart`, replace `analytics_view_test.dart` with `focus_analytics_tab_test.dart` and `objectives_progress_tab_test.dart`, and run `flutter analyze && flutter test`.
