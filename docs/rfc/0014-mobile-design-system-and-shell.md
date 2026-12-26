# RFC 0014: Mobile Obsidian Studio v2 Design System, Navigation Shell & Shared Primitives

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0013](./0013-mobile-session-engine-and-audio.md); first UI RFC, precedes [RFC 0015](./0015-mobile-focus-day-plan-ui.md) through [RFC 0021](./0021-mobile-settings-help-and-walkthrough.md))

This RFC upgrades mobile's visual system to Desktop's **Obsidian Studio v2** ([docs/design-system.md](../design-system.md)), replaces `IndexedStack` with conditional active-tab rendering inside a unified grouped shell with a global floating `SessionWidget`, introduces shared mobile UI primitives, and establishes a **Shell Bridge Mount Table** so zero features break between [RFC 0014](./0014-mobile-design-system-and-shell.md) and [RFC 0021](./0021-mobile-settings-help-and-walkthrough.md).

## 2. Why

Mobile's current presentation layer (`theme.dart`, `main_layout.dart`) blocks clean feature parity in five ways:

- **Stale palette, missing fonts, and WCAG contrast failure (`theme.dart`):** Mobile still uses v0.x colors (`#0A0A0F`, `#06B6D4`, yellow `#EAB308` for At-Risk instead of rose `#f43f5e`), declares `fontFamily: 'Inter'` without bundling any font files, uses deprecated `.withOpacity()` and emoji icons, and renders white text on cyan buttons (~1.8:1 contrast, failing WCAG AA).
- **`IndexedStack` breaks Desktop tab lifecycle (`main_layout.dart:118-121`):** Keeping all tabs permanently mounted offscreen will silently burn `Day plan`'s 2-day Review nudge and 3-day Cold-start budgets when the user opens another tab, prevent `Weekly review` from flushing debounced draft edits on tab switch, and race `Objectives` deep-link consumption.
- **Broken Review entry & monolithic `TimerScreen`:** `_ReviewScreenWrapper` in `main_layout.dart:30-35` passes a placeholder SnackBar instead of opening `ReviewWizardScreen`, and `Tasks` + `Analytics` live trapped inside `TimerScreen` — deleting `TimerScreen` in [RFC 0016](./0016-mobile-focus-session-and-habits-ui.md) without bridging them first would remove Tasks and Analytics from the app.
- **Unsafe native dropdowns:** Flutter's `DropdownButton` throws assertion errors whenever Desktop-synced data holds an out-of-cycle KR ID or deleted habit ID.
- **No global timer bar:** Switching away from the timer hides active session progress and controls.

## 3. How it works

```mermaid
flowchart TD
  App["MyApp (Obsidian Studio v2 ThemeData\nInter + JetBrains Mono + tabularFigures)"] --> Shell["MainLayout (Conditional active-tab rendering\nNO IndexedStack + PageStorageKey)"]
  Shell --> Top["AppBar: Group Title + Sync Dot\n(+ Search in RFC 0017, + ? Help in RFC 0021)"]
  Shell --> Sub["Top Segmented Sub-Tab Strip\n(Focus / Plan / Progress / Settings)"]
  Shell --> Body["Active Tab Body\n(Bridge -> New Screen per RFC 0015-0021)"]
  Shell --> Float["GlobalSessionWidget\n(Docked above bottom bar when running/active,\nhidden on Focus -> Session)"]
  Shell --> Nav["NavigationController\nnavigateTo() + requestObjectiveFocus()\n+ 3 Shell-Level Session Confirm Dialogs"]
```

### Screen sketch (375px shell chrome)

```text
+------------------------------------------+
| myOKR                      [?] [Q] [(*) ]|  <- AppBar (? in 0021, Q in 0017, Sync dot)
+------------------------------------------+
|  Day plan  |  Session (o) |  Habits 2/4  |  <- Sub-tab strip (mirrors FocusTabStrip)
+------------------------------------------+
|                                          |
|           Active Tab Content             |
|        (conditional render only)         |
|                                          |
+------------------------------------------+
| (o) 18:42  Write draft essay   [||]  [>] |  <- GlobalSessionWidget (when active)
+------------------------------------------+
|  [Focus]   [Plan]   [Progress] [Settings]|  <- BottomNavigationBar
+------------------------------------------+
```

### Flow & module boundaries

1. **Obsidian Studio v2 Theme (`mobile/lib/src/theme.dart` + `assets/fonts/`):**
   - Bundle 4 weights (`400`, `500`, `600`, `700`) of `Inter` and `JetBrains Mono` in `mobile/assets/fonts/` + `pubspec.yaml` along with SIL `OFL.txt` licenses registered via `LicenseRegistry.addLicense` (~0.8–1.2 MB total). Set `FontFeature.tabularFigures()` globally on numeric text styles.
   - Expose typed `AppColors` `ThemeExtension` matching `src/styles/global.css`:
     - Surfaces: `bgPrimary #0b0e14`, `bgSecondary #0f131b`, `bgCard #141923`, `bgTertiary #1a2130`, `bgHover #212a3b`.
     - Hairline borders: `borderSubtle` (6% white), `borderColor` (9%), `borderStrong` (16%).
     - Text ramp: `textPrimary #edf1f7`, `textSecondary #9ca6b8`, `textMuted #7c879b`, `textTertiary #667185`.
     - Semantic accents: `primary`/`focus #22d3ee` with **dark ink `onPrimary #04222a`** (WCAG AA), `objective #a855f7`, `streak #f59e0b` (streaks only), `paceBehind #f5a524`, `success #10b981`, `okrOnTrack #22c55e`, `risk`/`okrAtRisk #f43f5e`, `danger #e87975` with **dark ink `#0b0e14`**, `okrOffTrack #ef4444`. Cyan-to-violet gradient is **logo-only**.
   - Add `flutter_lucide` for all stroke UI icons and a dedicated `SolidPlayPauseIcon` widget (`Icons.play_arrow_rounded` / `Icons.pause_rounded` or filled `CustomPainter`) for the 4 timer CTAs (`Day plan`, `Session`, `GlobalSessionWidget`, `TaskDetailSheet`) because Lucide font packages ship stroke-only glyphs.
   - Enforce Desktop copy rules: sentence case everywhere, zero ALL CAPS eyebrows, zero prose em-dashes, zero raw hexes in new screens, zero `.withOpacity()` calls.

2. **Conditional Active-Tab Navigation Shell & `NavigationController` (`main_layout.dart`, `navigation_controller.dart`):**
   - Replace `IndexedStack` with conditional rendering of only the active tab (matching `src/App.tsx:439-467`), preserving scroll positions with `PageStorageKey` where helpful. `SessionProvider` already lives above `MainLayout` ([RFC 0013](./0013-mobile-session-engine-and-audio.md)), so timers keep running uninterrupted.
   - Persist `myokr_active_section` in `SharedPreferences`.
   - Tapping the AppBar Cloud Sync dot switches to `Settings -> Cloud sync` (no duplicate pushed `CloudSyncScreen`). Help & tour opens via an AppBar `?` button (avoiding nested tab bars inside Settings).
   - Provide race-free `requestObjectiveFocus(cycleId, objectiveId)` (clearing when navigating elsewhere and consumed once on mount; temporarily falls back to `Plan -> Objectives` until [RFC 0019](./0019-mobile-progress-analytics-and-objectives-ui.md) ships `Progress -> Objectives`).
   - Mount `GlobalSessionWidget` (docked above `BottomNavigationBar`, hidden on `Focus -> Session` or when idle with no active task) and the 3 `SessionProvider` confirmation dialogs (`No Task Selected`, `Switch Task?`, `Task Changed`) at shell level.

3. **Shell Bridge Mount Table (zero broken intermediate PRs across RFC 0014–0021):**

   | Group / Slot | Mounted right after RFC 0014 (Bridge) | Replaced in |
   |---|---|---|
   | `Focus -> Day plan` | Legacy `TodayScreen` | [RFC 0015](./0015-mobile-focus-day-plan-ui.md) |
   | `Focus -> Session` | Legacy `TimerScreen` (Timer tab only) | [RFC 0016](./0016-mobile-focus-session-and-habits-ui.md) |
   | `Focus -> Habits` | Legacy `HabitsScreen` | [RFC 0016](./0016-mobile-focus-session-and-habits-ui.md) |
   | `Plan -> Tasks` | `LegacyTasksBridge` (extracted from `TimerScreen._buildTasksTab`) | [RFC 0017](./0017-mobile-plan-tasks-done-and-search-ui.md) |
   | `Plan -> Objectives` | Legacy `OkrScreen` | [RFC 0018](./0018-mobile-plan-objectives-ui.md) |
   | `Plan -> Done` | *Hidden until built* | [RFC 0017](./0017-mobile-plan-tasks-done-and-search-ui.md) |
   | `Progress -> Focus analytics` | Legacy `AnalyticsView` | [RFC 0019](./0019-mobile-progress-analytics-and-objectives-ui.md) |
   | `Progress -> Objectives` | *Hidden until built* | [RFC 0019](./0019-mobile-progress-analytics-and-objectives-ui.md) |
   | `Progress -> Weekly review` | Legacy `ReviewScreen` (**placeholder removed; wizard works**) | [RFC 0020](./0020-mobile-progress-weekly-review-ui.md) |
   | `Settings` | Embedded `CloudSyncScreen` body + `SettingsSheet` launcher | [RFC 0021](./0021-mobile-settings-help-and-walkthrough.md) |
   | AppBar `Search` / `? Help` | *Hidden until built* | [RFC 0017](./0017-mobile-plan-tasks-done-and-search-ui.md) / [0021](./0021-mobile-settings-help-and-walkthrough.md) |

4. **Shared Mobile Primitives (`mobile/lib/src/widgets/shared/`):**
   - `MyOkrSelectSheet` ([ADR-0018](../adr/0018-custom-select-component.md) mobile counterpart): bottom sheet picker that never crashes on orphaned IDs, supporting icons, trailing counts, disabled items, always-visible trailing delete icons (for touchscreens), optional Clear, and footer actions.
   - `MyOkrDatePickerSheet`: Monday-start 6x7 calendar sheet (`YYYY-MM-DD`, `"Fri 31 Jul"` display, Clear button).
   - `MyOkrConfirmDialog` (danger `#e87975` with `#0b0e14` text vs primary `#22d3ee` with `#04222a` text), `MyOkrStepperSheet` & `PomoEstimateSheet` (1–20 hold-repeat), `AmbientPresetPickerSheet`, `MyOkrEmptyState`, `MyOkrLoadingState`, `MyOkrLogoMark`.
   - `MyOkrMarkdownView`: built on `flutter_markdown_plus` + `markdown` (`md.ExtensionSet.gitHubWeb`), with custom `MarkdownElementBuilder` for fenced code block Copy buttons, read-only task checkboxes, protocol-stripped autolinks truncated cleanly in the middle past 60 chars, and a strict URL scheme allowlist (`http`, `https`, `mailto` only) before invoking `launchUrl`.
   - *(Note: `CycleWeekPickerSheet` is Weekly-review-only and lives in [RFC 0020](./0020-mobile-progress-weekly-review-ui.md) to keep `RFC 0014` free of `RFC 0011` dependencies.)*

## 4. Data

- **Automerge CRDT (`AppState`):** Zero schema changes.
- **Device-local `SharedPreferences`:** Adds `myokr_active_section` (matching Desktop `App.tsx`).
- **New dependencies in `mobile/pubspec.yaml`:** `flutter_lucide`, `flutter_markdown_plus`, `markdown`, plus bundled `Inter` & `JetBrains Mono` `.ttf` assets.

## 5. Safety

- **WCAG AA contrast:** Dark ink (`#04222a` on cyan, `#0b0e14` on danger salmon) enforced globally in `ThemeData`.
- **Touchscreen ergonomics:** Minimum 44x44pt tap targets; zero hover-only affordances; all text-entry sheets use `isScrollControlled: true` + `MediaQuery.viewInsetsOf(context).bottom` padding.
- **Markdown link & render safety:** Strict `http`/`https`/`mailto` scheme allowlist blocks `javascript:`, `file:`, and `tel:` intent abuse; bounded scrolling prevents layout jank on 32,000-char notes.
- **Zero orphaned-ID crashes:** `MyOkrSelectSheet` displays a clean fallback label rather than throwing Flutter `DropdownButton` assertions.
- **Zero dead chrome:** Unbuilt tabs (`Done`, `Objectives Progress`) and AppBar icons (`Search`, `? Help`) stay hidden until the RFC that implements them.

## 6. Open questions

1. **Bottom navigation layout (recommended: Option A — 4 grouped tabs):**
   - **Option A (Recommended):** 4 bottom tabs (`Focus`, `Plan`, `Progress`, `Settings`) with Desktop-matching top segmented sub-tabs inside each group, plus AppBar `Search`, `?` Help, and Sync dot. Cleanly accommodates `Done`, `Progress -> Objectives`, and `Settings` without overcrowding the bottom bar.
   - **Option B:** Keep 5 flat bottom tabs (`Today`, `OKRs`, `Pomodoro`, `Review`, `Habits`) and push `Done`, `Progress -> Objectives`, and `Settings` into drawers or AppBar menus.

## 7. Build steps

1. **Bundle fonts & upgrade `theme.dart`:** Vendor `Inter` and `JetBrains Mono` (4 weights + `OFL.txt`), add `flutter_lucide`, `flutter_markdown_plus`, and `markdown`, implement Obsidian Studio v2 `ThemeData` + `AppColors` + `SolidPlayPauseIcon`, and remove `.withOpacity()`.
2. **Build Shared Primitives:** Implement `MyOkrSelectSheet`, `MyOkrDatePickerSheet`, `MyOkrConfirmDialog`, `MyOkrStepperSheet`, `PomoEstimateSheet`, `AmbientPresetPickerSheet`, `MyOkrMarkdownView`, `MyOkrEmptyState`, `MyOkrLoadingState`, and `MyOkrLogoMark` with 375px widget tests.
3. **Build Shell & Bridge Mounts:** Extract `LegacyTasksBridge` from `TimerScreen`, strip nested `Scaffold` from `CloudSyncScreen`, remove `_ReviewScreenWrapper` placeholder, implement `NavigationController`, `GlobalSessionWidget`, and conditional-render `MainLayout` following the Bridge Mount Table.
4. **Migrate affected existing tests:** Update `main_layout_test.dart`, `theme_test.dart`, and `widgets_test.dart` and verify `flutter analyze && flutter test` pass 100%.
