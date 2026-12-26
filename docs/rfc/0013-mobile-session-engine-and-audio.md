# RFC 0013: Mobile Always-Mounted Session Engine, Ambient Audio & Native Background

## 1. Status & goal

**Status:** Draft (Depends on [RFC 0009](./0009-mobile-crdt-core-and-sync.md), [RFC 0010](./0010-mobile-schema-normalizers-and-core-domain.md), and [RFC 0012](./0012-mobile-day-plan-ranking-and-prompts.md); zero screen redesign)

This RFC extracts Pomodoro timer runtime state out of `TimerScreen` into an always-mounted `SessionProvider` ([ADR-0013](../adr/0013-session-state-context-provider.md)), fixes missing `history` recording and background timer drift, upgrades ambient sound to the 4-state `AmbientPreset` ([ADR-0015](../adr/0015-ambient-sound-synth-engines.md)), adds local midnight rollover watching, and repairs broken iOS Live Activity and Android 14+ Foreground Service / local notification wiring.

## 2. Why

Today, mobile Pomodoro execution fails in four critical ways:

- **Completed sessions never reach `history` or restore across restarts (`timer_screen.dart`):** Timer state lives privately inside `_TimerScreenState`. Completing a focus session never writes a `SessionRecord` or `DailyRecord` to `history` (leaving Analytics, Weekly Review, and `focus_*` key results at zero), `TimerState` is never persisted to `SharedPreferences`, `autoStartBreaks` and `autoStartFocus` are ignored, settings edits do not refresh idle `timeLeft`, and a backgrounded `Timer.periodic` drifts or stalls completely.
- **iOS Live Activities are broken and crash on expiry:** `PomodoroWidgetLiveActivity.swift` declares a custom `PomodoroTimerAttributes` instead of `live_activities 2.4.9`'s required `LiveActivitiesAppAttributes` (App Group `UserDefaults`), zero `.entitlements` files exist for `group.com.myokr.mobile`, `PomodoroWidgetExtension` targets `IPHONEOS_DEPLOYMENT_TARGET = 26.5` with 4 duplicate `PBXFileSystemSynchronizedRootGroup` entries and template emoji widgets, and `Date()...endDate` throws a Swift fatal crash the instant `Date() > targetEndTime` while suspended. `AppDelegate.swift` also lacks `UNUserNotificationCenter.current().delegate = self`, and `Podfile` is stale.
- **Android 14+ Foreground Service & notifications fail to run or build:** `AndroidManifest.xml` omits `POST_NOTIFICATIONS`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_SPECIAL_USE`, and `<service>` with mandatory `PROPERTY_SPECIAL_USE_FGS_SUBTYPE`; `main.dart` never calls `FlutterForegroundTask.initCommunicationPort()`; `build.gradle.kts` lacks `isCoreLibraryDesugaringEnabled = true` required by `flutter_local_notifications`; and Doze freezes main-isolate notification ticks.
- **Outdated audio controller & focus conflicts (`focus_music.dart`, `main.dart`):** Mobile still uses legacy `focusMusicEnabled` (one Am–F–C–G drone WAV) instead of `ambientPreset` (`none | rain | forest | cafe`), never calls `AudioPlayer.dispose()`, cannot swap presets mid-session, and `AudioSessionConfiguration.music()` pauses external apps while `just_audio` interruptions leave `_playing` desynchronized.

## 3. How it works

`SessionProvider` mounts above `MainLayout` in `main.dart` and coordinates `StorageProvider`, `AmbientAudioService`, `BackgroundTimerManager`, `LocalNotificationService`, and `DayRolloverWatcher`.

```mermaid
flowchart TD
  App["MyApp (WidgetsBindingObserver)"] -->|"resumed / paused / inactive"| SP["SessionProvider (always mounted)\nTimerState + timerEpoch + 3 confirm dialogs"]
  App --> DR["DayRolloverWatcher\n00:00:01 local + resume check"]
  SP -->|"Atomic completePomodoro +\nrecordSessionInHistory"| Store["StorageProvider -> AutomergeStore\n(RFC 0009)"]
  SP -->|"Device-local save/restore"| Prefs["SharedPreferences\n(myokr_timer_state)"]
  SP -->|"Preset + running focus"| Audio["AmbientAudioService\nnone / rain / forest / cafe + chime\nAudioSession interruption sync"]
  SP -->|"Start / pause / end"| BG["BackgroundTimerManager\niOS LiveActivitiesAppAttributes\nAndroid FGS specialUse + LocalNotif"]
  DR -->|"Date changed"| Plan["TodayPlanStore + Day plan refresh"]
```

### Flow & module boundaries

1. **Always-mounted `SessionProvider` (`mobile/lib/src/providers/session_provider.dart`):**
   - Exposes `sessionType`, `timeLeft`, `isRunning`, `completedPomos`, `activeTaskId`, `activeTask`, `activeFocusTaskId` (`isRunning && sessionType == focus`, for `displayedPomoCount`), `sessionFocusTaskId` (`(isRunning || pausedStartedToday) && sessionType == focus`, for RFC 0002/0004 `actedOnToday` and `sessionBusy`), `lastFocusTaskId`, `sessionStartedAt`, `targetEndEpochMs`, `progress`, `totalSeconds`, and `pulse`.
   - Persists and restores device-local `TimerState` in `SharedPreferences` (`myokr_timer_state`, [ADR-0002](../adr/0002-timerstate-device-local.md)) on every start, pause, reset, switch, and completion. Updates idle `timeLeft` whenever `settings` durations change.
   - **Exact 3-dialog state machine (matching `src/components/session/SessionProvider.tsx`):**
     - **`No Task Selected`:** triggers on manual focus Start with no active task **and** on break completion when `autoStartFocus && activeTask == null`.
     - **`Switch Task?`:** pauses running focus when switching to another task; **Cancel must call `startTimer()` to resume the previous task**. Clearing `activeTaskId = null` during running focus pauses immediately with no dialog.
     - **`Task Changed`:** triggers on break completion when `autoStartFocus && activeTaskId != null && lastFocusTaskId != null && activeTaskId != lastFocusTaskId && prevTask != null && !prevTask.isCompleted`.
   - **Single-phase sleep reconciliation & completion guards:**
     - Maintain a monotonic `timerEpoch` counter (discarding stale async callbacks) and re-arm `completionHandled = false` synchronously inside `beginRun()`.
     - Track wall-clock `targetEndEpochMs` and `sessionStartedAt`. On foreground resume or 1s watchdog overrun (`nowMs >= targetEndEpochMs`), close out **only the single running phase** using honest `resolveSessionEndedAt(targetEndEpochMs, nowMs, 30_000)` (never generating phantom multi-phase cycles during sleep).
     - On focus completion: atomically call `completePomodoroForTask` (increment `completedPomodoros`, auto-complete with `isCompleted: true` and `completedAt` when reaching estimate) and `recordSessionInHistory` (`SessionRecord` + `DailyRecord` totals) via [RFC 0009](./0009-mobile-crdt-core-and-sync.md).
     - On foreground completion: play in-app chime + light haptic and **cancel** the scheduled local notification to prevent double alerts. On late background reconciliation (`nowMs - targetEndEpochMs > 30_000`), skip replaying the chime loudly hours later.
     - Honor `autoStartBreaks` and `autoStartFocus` (default `true`), advancing `focus -> shortBreak / longBreak (every pomosBeforeLongBreak) -> focus`.
   - **Sync-invalidation & reset:** When Dropbox sync deletes or completes `activeTaskId`, or when `clearSessionData()` / `importSessionData()` runs, clear `activeTaskId`, pause running focus, clear `sessionStartedAt`/`targetEndEpochMs`, stop ambient audio, end Live Activity / FGS, and cancel pending completion notifications.

2. **`DayRolloverWatcher` (`mobile/lib/src/services/day_rollover_watcher.dart`):**
   - Schedules a one-shot timer for `00:00:01` local time and re-checks `getLocalDateString()` on every `AppLifecycleState.resumed`. Notifies listeners whenever the local calendar date changes so `TodayPlan`, `Completed today`, prompts, and pace snapshots refresh cleanly.

3. **`AmbientAudioService` (`mobile/lib/src/services/ambient_audio_service.dart`, ADR-0015):**
   - Replaces boolean `FocusMusicController` with `AmbientPreset` (`none | rain | forest | cafe`), supporting live mid-session preset switching (`_currentPreset` tracking), playing only while `isRunning && sessionType == focus && preset != none`, plus a short completion chime and haptics.
   - Subscribes to `AudioSession.instance.interruptionEventStream` and `becomingNoisyEventStream` so incoming calls or unplugged headphones update internal playing state accurately instead of desyncing.
   - Calls `_player.dispose()` cleanly on teardown.
   - Uses gapless loop assets (`.ogg` Opus on Android / `.caf` PCM on iOS, or live synthesis — see §6; explicitly avoids `.m4a` AAC whose encoder priming frames cause audible clicks under `LoopMode.one`).

4. **Native iOS & Android background repairs:**
   - **iOS (`mobile/ios/`):**
     - Rewrite `PomodoroWidgetLiveActivity.swift` to declare `LiveActivitiesAppAttributes` (`ContentState { var appGroupId: String }`), read prefixed keys from `UserDefaults(suiteName: "group.com.myokr.mobile")`, and clamp the timer interval (`let now = Date(); let end = max(now, endDate)`) or show a `"Done"` state when expired so it never crashes.
     - Create `Runner.entitlements` and `PomodoroWidgetExtension.entitlements` with `com.apple.security.application-groups: [group.com.myokr.mobile]`, wire `CODE_SIGN_ENTITLEMENTS` on both targets, lower `PomodoroWidgetExtension` `IPHONEOS_DEPLOYMENT_TARGET` from `26.5` to `16.2`, remove the 3 duplicate `PBXFileSystemSynchronizedRootGroup` entries and template emoji `PomodoroWidget` / unguarded `PomodoroWidgetControl`.
     - Assign `UNUserNotificationCenter.current().delegate = self` in `AppDelegate.swift` and update `Podfile` (`platform :ios, '14.0'`).
     - Include `targetEndEpochMs` in `needsLiveActivityUpdate`, use `createOrUpdateActivity(..., removeWhenAppIsKilled: true, staleIn: ...)`, and call `endAllActivities()` on cold start when idle.
   - **Android (`mobile/android/`):**
     - Add `POST_NOTIFICATIONS`, `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_SPECIAL_USE`, and `<service android:name="com.pravera.flutter_foreground_task.service.ForegroundService" android:foregroundServiceType="specialUse" android:exported="false" android:stopWithTask="true">` with mandatory `<property android:name="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE" android:value="Pomodoro focus session countdown timer" />` to `AndroidManifest.xml`.
     - Enable `isCoreLibraryDesugaringEnabled = true` and `coreLibraryDesugaring("com.android.tools:desugar_jdk_libs:2.1.4")` in `android/app/build.gradle.kts` for `flutter_local_notifications`.
     - Call `FlutterForegroundTask.initCommunicationPort()` in `main.dart`, request `POST_NOTIFICATIONS` on first timer start (degrading gracefully if denied), check `canScheduleExactNotifications()` with `inexactAllowWhileIdle` fallback, and use a chronometer or foreground `TaskHandler` reading `targetEndEpochMs` so Doze never freezes the notification countdown.

## 4. Data

- **Automerge CRDT (`AppState`):** Writes `history` (`DailyRecord`/`SessionRecord`) and `tasks` (`completedPomodoros`, `isCompleted`, `completedAt`) through [RFC 0009](./0009-mobile-crdt-core-and-sync.md) in-place transactions.
- **Device-local storage:** Reuses `myokr_timer_state` in `SharedPreferences` ([ADR-0002](../adr/0002-timerstate-device-local.md)).
- **New dependency:** `flutter_local_notifications` in `mobile/pubspec.yaml`.

## 5. Safety

- **No duplicate session logging:** `completionHandled` (keyed by `sessionStartedAt` + `timerEpoch`) prevents double writes if a watchdog tick races `AppLifecycleState.resumed`.
- **Graceful permission & plugin degradation:** Denied notification permissions, unavailable Live Activities, audio focus interruptions, or failed foreground service starts log a debug warning and never crash or stop the in-app timer.
- **Zero double-chime:** Foreground completion cancels the OS-scheduled completion notification; late background recovery skips replaying the in-app chime.
- **No `completed` field regressions:** `SessionProvider` writes exclusively `isCompleted` and `completedAt`.

## 6. Open questions

1. **Ambient sound generation strategy (recommended: Option A — offline procedural gapless loops):**
   - **Option A (Recommended):** Generate 3 royalty-free procedural loops (`rain`, `forest`, `cafe`) via a deterministic Python synth script modeled on Desktop's `src/lib/focus-music.ts` engines (extending `mobile/tools/synth_focus_loop.py`), exported as gapless `.ogg` (Opus) / `.caf` (PCM) and played via `just_audio` + `audio_session`. Uses minimal battery and works cleanly with iOS `UIBackgroundModes: audio`.
   - **Option B:** Live real-time PCM synthesis in Rust/Dart streamed to an audio buffer (matches Desktop's continuous randomness, higher CPU/battery and iOS audio complexity).
2. **Audio focus policy (recommended: `mixWithOthers` / ambient ducking):**
   - Should ambient presets mix quietly with the user's own music/podcast apps (`mixWithOthers`), or claim exclusive playback focus?

## 7. Build steps

1. **Build `SessionProvider` & `DayRolloverWatcher`:** Implement full timer state persistence, 3-dialog state machine, sync invalidation, single-phase sleep reconciliation, atomic `history` + task completion writes, and `clearSessionData`/`importSessionData` with `fake_async` unit tests.
2. **Build `AmbientAudioService`:** Implement 4-state `AmbientPreset` playback, mid-session switching, completion chime + haptics, `AudioSession` interruption/becomingNoisy sync, and `dispose()` with fake-player unit tests.
3. **Repair iOS & Android native background layers:** Fix `PomodoroWidgetLiveActivity.swift`, `.entitlements`, `project.pbxproj`, `AppDelegate.swift`, `Podfile`, `AndroidManifest.xml`, `build.gradle.kts`, `flutter_local_notifications`, and `BackgroundTimerManager`.
4. **Mount in `main.dart` & bridge legacy UI:** Wire `SessionProvider` above `MainLayout` and temporarily connect legacy `TimerScreen` and `SettingsSheet` to `SessionProvider` and `ambientPreset` so the app stays green before [RFC 0014](./0014-mobile-design-system-and-shell.md).
5. **Migrate affected existing tests:** Update `focus_music_test.dart`, `background_timer_manager_test.dart`, `main_app_lifecycle_test.dart`, `timer_widget_test.dart`, and `settings_sheet_test.dart` so `flutter analyze && flutter test` pass 100%.
