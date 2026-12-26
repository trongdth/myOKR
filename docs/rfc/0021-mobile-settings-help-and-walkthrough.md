# RFC 0021: Mobile Settings, Cloud Sync UX, Help & Onboarding Walkthrough

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0009](./0009-mobile-crdt-core-and-sync.md), [RFC 0013](./0013-mobile-session-engine-and-audio.md), and [RFC 0014](./0014-mobile-design-system-and-shell.md); completes the mobile port)

This RFC builds the dedicated **Settings** screen (`Session defaults`, `Cloud sync`, and optional `Data backup`), activates the AppBar **`?` -> Help & tour** screen (`OKR guide`, `About myOKR`), and adds Desktop's 3-slide first-launch **Walkthrough** modal ([RFC 0004](./0004-day-1-to-4-first-win-activation.md)). It deletes the final legacy screens (`settings_sheet.dart` and `cloud_sync_screen.dart`).

## 2. Why

Three remaining legacy gaps and crash bugs persist in mobile's Settings and Help surfaces:

- **`SettingsSheet` slider assertion crash & outdated toggle (`settings_sheet.dart`):** Legacy sliders enforce bounds (`5–60`, `1–30`, `5–45`) narrower than `normalizeSettings` (`1–120`, `1–60`, `1–120`). Opening Settings with Desktop-synced values like `focusDuration: 90` or `longBreakDuration: 60` crashes Flutter immediately. It also lacks Desktop's live `Daily focus budget` & `Full set cadence` preview and `Reset to defaults`.
- **Cloud Sync UX gaps (`cloud_sync_screen.dart`):** Displays raw ISO `lastSync` timestamps, lacks a `Change key` unlock button after generating an auth URL, lacks the updated BYOK Redirect URI setup step ([RFC 0009](./0009-mobile-crdt-core-and-sync.md)), and wraps itself in a standalone `Scaffold`.
- **Missing Help & Walkthrough:** Mobile has no `OKR guide`, no `About myOKR` (with dynamic app version), and no 3-slide first-launch `Walkthrough` synced via `AppState.walkthroughState`.

## 3. How it works

```mermaid
flowchart TD
  Tab["SettingsTab (Bottom tab 4)\nSub-tabs: Session defaults | Cloud sync\n(+ optional Data backup)"] --> SD["SessionDefaultsTab\n4 hold-repeat steppers + Auto-start switches\nAmbientPresetPicker + Live cadence bar\n+ Reset to defaults (confirm)"]
  Tab --> CS["CloudSyncTab\nBYOK OAuth + Change key + ExpansionTile guide\nFormatted lastSync + Sync now + Overwrite + Disconnect"]
  AppBar["AppBar ? Icon (activated)\n(Never nested inside Settings tabs)"] --> Help["HelpScreen\nOKR guide (3-stage jump + Launch tour)\nAbout myOKR (dynamic version + privacy)"]
  Boot["MainLayout first launch\n(walkthroughState == 'not_seen')"] --> WT["WalkthroughModal (3 slides)\nGet Started -> 'seen' | Relaunch -> Done\nHandoff to Day plan FirstWinSetup"]
  Help -->|"Launch product tour"| WT
```

### Screen sketches (375px `Settings` & `WalkthroughModal`)

```text
Settings -> Session defaults (375px)        WalkthroughModal (375px)
+------------------------------------+      +------------------------------------+
| Session defaults | Cloud sync      |      |         [ Vector Schematic ]       |
+------------------------------------+      |                                    |
| Focus duration      [-] 25 min [+] |      | Connect daily focus to monthly     |
| Short break         [-]  5 min [+] |      | outcomes                           |
| Long break          [-] 15 min [+] |      |                                    |
| Before long break   [-]  4     [+] |      | Plan your cycle, run focused       |
+------------------------------------+      | sessions, review once a week.      |
| Auto-start breaks          [ ON  ] |      |                                    |
| Auto-start focus           [ ON  ] |      |             *  o  o                |
| Ambient sound      [Rain on win v] |      |                                    |
+------------------------------------+      | [ Back ]        [ Next / Get       |
| Daily focus budget: 13 pomos       |      |                     Started ]      |
| [===|.|===|.|===|.|===|---]        |      +------------------------------------+
|             [ Reset to defaults ]  |
+------------------------------------+
```

### Flow & module boundaries

1. **`SettingsTab` (`mobile/lib/src/screens/settings/`):**
   - **`SessionDefaultsTab` (`SessionDefaultsApp` parity):**
     - 4 hold-repeat numeric steppers (`Focus duration` 1–120m, `Short break` 1–30m step target / gracefully displays any `normalizeSettings`-valid value up to 60m without crashing, `Long break` 1–60m step target / gracefully displays valid values up to 120m without crashing, `Pomos before long break` 1–10).
     - `Auto-start breaks` & `Auto-start focus` switches, `AmbientPresetPicker` (`None` / `Rain` / `Forest` / `Café`).
     - Live `Daily focus budget` readout + proportional `Full set cadence` visual bar (focus/short-break/long-break segments) + confirm-gated `Reset to defaults`.
   - **`CloudSyncTab` (`SyncApp` parity, embedded without nested `Scaffold`):**
     - Disconnected: BYOK App Key input with `Change key` unlock button, collapsible `ExpansionTile` 5-step Dropbox Console guide (explicitly documenting the `myokr://oauth/dropbox` Redirect URI step from [RFC 0009](./0009-mobile-crdt-core-and-sync.md)), primary connect button.
     - Connected: green status indicator, human-readable formatted `lastSync` timestamp, `Sync now`, conditional `Overwrite cloud data` when `syncError` indicates conflict/corruption, danger confirm-gated `Disconnect`, and concise local-first privacy summary.
   - *(Optional, pending §6 Open Question)* **`DataBackupTab`:** Uses `storage/data_backup.dart` ([RFC 0019](./0019-mobile-progress-analytics-and-objectives-ui.md)) for JSON Export / Import / Clear covering all 9 synced collections (`cycles`, `objectives`, `keyResults`, `reviews`, `habits`, `tasks`, `history`, `settings`, `walkthroughState`) via atomic `replace_all_data_atomic` ([RFC 0009](./0009-mobile-crdt-core-and-sync.md)). `Clear` calls `SessionProvider.clearSessionData()` (preserving customized `focusDuration`, matching `tests/clear-data-resets-timer.spec.ts`), and `Import` immediately refreshes `activeCycle` and resets timer state (`tests/import-refreshes-active-cycle.spec.ts`).
   - *(Explicitly out of scope:* Desktop's `AI & MCP` tab — local MCP server is Desktop-only.)

2. **`HelpScreen` (`mobile/lib/src/screens/help/help_screen.dart`, `HelpApp` parity):**
   - Activates the AppBar `?` (`HelpCircle`) icon button (opens as a clean pushed route so Settings never has nested tab bars).
   - **`OKR guide` tab:** 3-stage loop (`Plan` -> `Focus` -> `Progress`) with quick-jump buttons calling `NavigationController.navigateTo(...)`, concise Effective OKR practices, `Launch product tour` CTA, and `Quick tips`.
   - **`About myOKR` tab:** `MyOkrLogoMark`, dynamic version string read via `package_info_plus` (no hardcoded version), GitHub repository link (`url_launcher`), `Configure cloud sync` deep-link into `Settings -> Cloud sync`, and local-first privacy/architecture summary.

3. **`WalkthroughModal` (`mobile/lib/src/widgets/walkthrough_modal.dart`, RFC 0004 & `Walkthrough.tsx` parity):**
   - 3-slide swipeable `PageView` modal with token-styled vector schematics (`CustomPainter` / SVG using Obsidian Studio colors).
   - Opens automatically on launch only when `walkthroughState == 'not_seen'` (zero 15% random re-show, zero `Don't show again` checkbox).
   - First-launch onboarding finishes with **`Get Started`** (updates UI immediately per Rule 3, then writes `setWalkthroughState('seen')` in-place); relaunch from `Help -> Launch product tour` finishes with **`Done`** and does **not** overwrite existing `'seen'` or `'dismissed'` state.
   - Closing after first launch notifies `DayPlanController` (`isWalkthroughOpen = false`) so focus hands off cleanly into `FirstWinSetup`.

## 4. Data

- **Automerge CRDT (`AppState`):** Writes `settings` (`patchSettingsFields`), `walkthroughState` (`setWalkthroughState`), and (if Data backup is kept) all 9 synced collections atomically via `replace_all_data_atomic`.
- **New dependency in `mobile/pubspec.yaml`:** `package_info_plus` for dynamic version display.
- **Credentials safety:** Dropbox credentials stay strictly in `FlutterSecureStorage` and are never included in JSON Export payloads.

## 5. Safety

- **Zero slider/stepper crashes:** Steppers never assert on any `normalizeSettings`-valid value (`shortBreakDuration` up to `60`, `longBreakDuration` up to `120`).
- **Rule 3 non-blocking Walkthrough dismiss:** Closing `WalkthroughModal` always dismisses UI immediately before awaiting CRDT persistence so broken storage can never trap the user behind the modal.
- **All-or-nothing Import & causal-history-safe Clear:** If Data backup is kept, `parseImportPayload` enforces a payload size cap and validates all 9 collections before committing a single atomic transaction on the existing doc.

## 6. Open questions

1. **JSON Export / Import / Clear (`Data backup` in Settings):**
   - Desktop no longer exposes Export/Import/Clear in its UI (relying on Dropbox sync and local `.automerge` files).
   - **Option A (Recommended):** Keep a fixed `Data backup` section in `Settings` covering all 9 synced collections atomically (`data_backup.dart`), since mobile OS sandboxes make manual filesystem access to `myokr-data.automerge` harder than on Desktop.
   - **Option B:** Drop `data_backup.dart` and Export/Import/Clear completely to match Desktop 1:1.

## 7. Build steps

1. **Add `package_info_plus` & build `SettingsTab`:** Implement `SessionDefaultsTab` (safe steppers + live cadence bar + Reset) and `CloudSyncTab` (BYOK guide with Redirect URI + `Change key` + formatted `lastSync`), plus optional `DataBackupTab`; mount in `MainLayout` and delete legacy `settings_sheet.dart` and `cloud_sync_screen.dart`.
2. **Build `HelpScreen` & `WalkthroughModal`:** Enable AppBar `?` button, implement `OKR guide`, `About myOKR`, and 3-slide `WalkthroughModal` (`Get Started` / `Done` handoff to `FirstWinSetup`).
3. **Migrate tests & run full suite:** Retire `settings_sheet_test.dart` and `cloud_sync_screen_test.dart`; add `settings_tab_test.dart` (specifically testing synced boundary values `focusDuration: 90` and `longBreakDuration: 60`), `help_screen_test.dart`, and `walkthrough_modal_test.dart`; run `flutter analyze && flutter test`.
