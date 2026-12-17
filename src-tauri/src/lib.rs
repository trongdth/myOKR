use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, RunEvent, State,
};
use tauri_plugin_notification::NotificationExt;

mod mcp_bridge;

#[derive(Default)]
pub struct QuitState {
    in_progress: AtomicBool,
    completed: AtomicBool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum QuitAction {
    AlreadyInProgress,
    EmitAndWaitWithTimeout,
    ExitImmediately,
}

fn begin_graceful_quit(state: &QuitState, has_main_window: bool) -> QuitAction {
    if state.in_progress.swap(true, Ordering::SeqCst) {
        return QuitAction::AlreadyInProgress;
    }
    if has_main_window {
        QuitAction::EmitAndWaitWithTimeout
    } else {
        QuitAction::ExitImmediately
    }
}

fn mark_quit_completed(state: &QuitState) -> bool {
    !state.completed.swap(true, Ordering::SeqCst)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrayMenuCommand {
    ShowMainWindow,
    RequestQuit,
    Ignored,
}

fn classify_tray_menu_id(id: &str) -> TrayMenuCommand {
    match id {
        "tray-show" => TrayMenuCommand::ShowMainWindow,
        "tray-quit" => TrayMenuCommand::RequestQuit,
        _ => TrayMenuCommand::Ignored,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GracefulQuitOutcome {
    DeferredWithWatchdog,
    ExitImmediately,
    AlreadyInProgress,
}

fn coordinate_graceful_quit<E>(
    state: &QuitState,
    has_main_window: bool,
    emit_quit: E,
) -> GracefulQuitOutcome
where
    E: FnOnce() -> bool,
{
    match begin_graceful_quit(state, has_main_window) {
        QuitAction::AlreadyInProgress => GracefulQuitOutcome::AlreadyInProgress,
        QuitAction::ExitImmediately => {
            if mark_quit_completed(state) {
                GracefulQuitOutcome::ExitImmediately
            } else {
                GracefulQuitOutcome::AlreadyInProgress
            }
        }
        QuitAction::EmitAndWaitWithTimeout => {
            if emit_quit() {
                GracefulQuitOutcome::DeferredWithWatchdog
            } else if mark_quit_completed(state) {
                GracefulQuitOutcome::ExitImmediately
            } else {
                GracefulQuitOutcome::AlreadyInProgress
            }
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ExitRequestedDecision {
    AllowExit,
    PreventAndDefer { spawn_watchdog: bool },
}

fn decide_exit_requested<E>(
    state: &QuitState,
    exit_code: Option<i32>,
    has_main_window: bool,
    emit_quit: E,
) -> ExitRequestedDecision
where
    E: FnOnce() -> bool,
{
    if exit_code.is_some() || state.completed.load(Ordering::SeqCst) {
        return ExitRequestedDecision::AllowExit;
    }
    match coordinate_graceful_quit(state, has_main_window, emit_quit) {
        GracefulQuitOutcome::DeferredWithWatchdog => {
            ExitRequestedDecision::PreventAndDefer { spawn_watchdog: true }
        }
        GracefulQuitOutcome::AlreadyInProgress => {
            ExitRequestedDecision::PreventAndDefer { spawn_watchdog: false }
        }
        GracefulQuitOutcome::ExitImmediately => ExitRequestedDecision::AllowExit,
    }
}

fn spawn_quit_watchdog(app: AppHandle, quit_state: Arc<QuitState>) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(5500));
        if mark_quit_completed(&quit_state) {
            app.exit(0);
        }
    });
}

fn handle_tray_menu_event(app: &AppHandle, event_id: &str) {
    match classify_tray_menu_id(event_id) {
        TrayMenuCommand::ShowMainWindow => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        TrayMenuCommand::RequestQuit => {
            let quit_state = app.state::<Arc<QuitState>>().inner().clone();
            let main_window = app.get_webview_window("main");
            match coordinate_graceful_quit(&quit_state, main_window.is_some(), || {
                main_window
                    .as_ref()
                    .is_some_and(|w| w.emit("app-quit-requested", ()).is_ok())
            }) {
                GracefulQuitOutcome::DeferredWithWatchdog => {
                    spawn_quit_watchdog(app.clone(), quit_state);
                }
                GracefulQuitOutcome::ExitImmediately => {
                    app.exit(0);
                }
                GracefulQuitOutcome::AlreadyInProgress => {}
            }
        }
        TrayMenuCommand::Ignored => {}
    }
}

#[tauri::command]
fn quit_app(app: AppHandle, quit_state: State<'_, Arc<QuitState>>) {
    if mark_quit_completed(&quit_state) {
        app.exit(0);
    }
}

#[derive(Default)]
struct TimerData {
    end_timestamp_secs: u64,
    paused_secs: u32,
    is_running: bool,
    session_type: String,
}

/// All mutable timer state lives behind a single lock so that reads are atomic
/// (no torn state visible to a concurrent `get_timer_state`) and no handler ever
/// holds nested locks. `generation` is bumped on every start/reset; the background
/// loop captures its generation and exits when it no longer matches, so a stale
/// loop can never keep ticking — or fire a duplicate completion — after a pause
/// or restart.
#[derive(Default)]
pub struct TimerState {
    data: Mutex<TimerData>,
    generation: Mutex<u64>,
}

impl TimerState {
    /// Seeds a run of `secs` seconds and returns its generation. The spawned
    /// background loop captures the generation and exits when it no longer
    /// matches, so a stale loop can never keep ticking — or fire a duplicate
    /// completion — after a pause, reset, or restart.
    fn start(&self, secs: u32, session_type: String) -> u64 {
        let my_generation = {
            let mut gen = self.generation.lock().unwrap();
            *gen += 1;
            *gen
        };
        let now = get_current_time_secs();
        let mut data = self.data.lock().unwrap();
        data.end_timestamp_secs = now + secs as u64;
        data.paused_secs = secs;
        data.session_type = session_type;
        data.is_running = true;
        my_generation
    }

    /// Freezes the run, keeping the remaining seconds for a later resume.
    fn pause(&self) {
        let mut data = self.data.lock().unwrap();
        if data.is_running {
            data.is_running = false;
            let now = get_current_time_secs();
            data.paused_secs = if data.end_timestamp_secs > now {
                (data.end_timestamp_secs - now) as u32
            } else {
                0
            };
        }
    }

    /// Marks the run completed: stopped AND reporting 0 remaining. Returns
    /// false without mutating when a newer start has superseded
    /// `my_generation` — the caller's loop must then exit without completing.
    fn complete(&self, my_generation: u64) -> bool {
        let current_gen = *self.generation.lock().unwrap();
        let mut data = self.data.lock().unwrap();
        if current_gen != my_generation {
            return false;
        }
        data.is_running = false;
        // A completed timer must report 0 remaining: the frontend's
        // window-focus sync detects a missed `timer-complete` event via
        // `!running && secs == 0` and processes the completion itself.
        // Leaving `paused_secs` at its stale start value (the full duration)
        // made that check never match, so a completion missed by a suspended
        // webview froze the clock at 00:01 until a manual pause/start
        // recovered it.
        data.paused_secs = 0;
        true
    }

    /// Atomic single-lock read backing `get_timer_state`.
    fn snapshot(&self) -> (u32, bool, String) {
        let data = self.data.lock().unwrap();
        let is_running = data.is_running;
        let session_type = data.session_type.clone();

        let remaining_secs = if is_running {
            let now = get_current_time_secs();
            if data.end_timestamp_secs > now {
                (data.end_timestamp_secs - now) as u32
            } else {
                0
            }
        } else {
            data.paused_secs
        };

        (remaining_secs, is_running, session_type)
    }
}

fn get_current_time_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Update the tray title (native text).
#[tauri::command]
fn update_tray_title(app: tauri::AppHandle, title: String, tooltip: String) {
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_title(Some(&title));
        let _ = tray.set_tooltip(Some(&tooltip));
    }
}

/// Reset tray to default state (usually called on unmount).
#[tauri::command]
fn reset_tray(app: tauri::AppHandle) {
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_title(None::<&str>);
        let _ = tray.set_tooltip(Some("myOKR — Pomodoro Timer"));
    }
}

/// Hide the main window safely (called after pending writes are flushed)
#[tauri::command]
fn hide_window(window: tauri::Window) {
    let _ = window.hide();
}

const ALLOWED_KEYCHAIN_KEYS: &[&str] = &["dropbox_client_id", "dropbox_refresh_token"];

fn is_allowed_keychain_key(key: &str) -> bool {
    ALLOWED_KEYCHAIN_KEYS.contains(&key)
}

/// Reads a credential from the OS keychain (service "myokr"). Returns None
/// when absent, disallowed, or the keychain is unavailable (ticket 28).
#[tauri::command]
fn secure_get(key: String) -> Option<String> {
    if !is_allowed_keychain_key(&key) {
        return None;
    }
    keyring::Entry::new("myokr", &key)
        .ok()?
        .get_password()
        .ok()
}

/// Stores a credential in the OS keychain (ticket 28).
#[tauri::command]
fn secure_set(key: String, value: String) -> Result<(), String> {
    if !is_allowed_keychain_key(&key) {
        return Err(format!("Unsupported keychain key: {key}"));
    }
    let entry = keyring::Entry::new("myokr", &key).map_err(|e| e.to_string())?;
    entry.set_password(&value).map_err(|e| e.to_string())
}

/// Removes a credential from the OS keychain (ticket 28).
#[tauri::command]
fn secure_delete(key: String) -> Result<(), String> {
    if !is_allowed_keychain_key(&key) {
        return Err(format!("Unsupported keychain key: {key}"));
    }
    match keyring::Entry::new("myokr", &key) {
        Ok(entry) => match entry.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(e) => Err(e.to_string()),
        },
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn start_timer(state: State<'_, Arc<TimerState>>, app: AppHandle, secs: u32, session_type: String) {
    let is_focus = session_type == "focus";
    let display_label = if is_focus { "Focus" } else { "Break" };

    let my_generation = state.start(secs, session_type);

    let state_clone = Arc::clone(&state);
    let app_clone = app.clone();

    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;

            // Re-check that we are still the active loop: is_running may have been
            // cleared by pause/reset, or a newer start may have bumped the generation.
            let end_time = {
                let current_gen = *state_clone.generation.lock().unwrap();
                let data = state_clone.data.lock().unwrap();
                if !data.is_running || current_gen != my_generation {
                    break;
                }
                data.end_timestamp_secs
            };

            let now = get_current_time_secs();

            if now >= end_time {
                // Completed! Mark done only if a newer start hasn't superseded us
                // between the read above and now.
                if !state_clone.complete(my_generation) {
                    break;
                }

                // Reset tray title
                if let Some(tray) = app_clone.tray_by_id("main-tray") {
                    let _ = tray.set_title(None::<&str>);
                    let _ = tray.set_tooltip(Some("myOKR — Pomodoro Timer"));
                }

                let title = if is_focus { "🍅 Pomodoro Complete!" } else { "☕ Break Complete!" };
                let body = if is_focus { "Great work! Time for a break." } else { "Time to focus!" };

                // Trigger notification safely (WITHOUT holding locks, catching errors)
                let _ = app_clone.notification()
                    .builder()
                    .title(title)
                    .body(body)
                    .show();

                let _ = app_clone.emit("timer-complete", ());
                break;
            } else {
                let remaining = (end_time - now) as u32;

                let timer_text = format!("{:02}:{:02}", remaining / 60, remaining % 60);

                // Update tray directly
                if let Some(tray) = app_clone.tray_by_id("main-tray") {
                    let _ = tray.set_title(Some(&timer_text));
                    let _ = tray.set_tooltip(Some(&format!("{} — {}", timer_text, display_label)));
                }

                // Emit tick to frontend
                let _ = app_clone.emit("timer-tick", remaining);
            }
        }
    });
}

#[tauri::command]
fn pause_timer(state: State<'_, Arc<TimerState>>) {
    state.pause();
}

#[tauri::command]
fn reset_timer_state(state: State<'_, Arc<TimerState>>, app: AppHandle) {
    // Bump generation first so any in-flight loop exits before it can observe the
    // zeroed end_timestamp and spuriously fire a completion.
    {
        let mut gen = state.generation.lock().unwrap();
        *gen += 1;
    }
    {
        let mut data = state.data.lock().unwrap();
        data.is_running = false;
        data.end_timestamp_secs = 0;
        data.paused_secs = 0;
    }
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_title(None::<&str>);
        let _ = tray.set_tooltip(Some("myOKR — Pomodoro Timer"));
    }
}

#[tauri::command]
fn get_timer_state(state: State<'_, Arc<TimerState>>) -> (u32, bool, String) {
    // Single lock acquisition → callers never observe a mix of old/new field values.
    state.snapshot()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_store::Builder::new().build())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .setup(|app| {
            app.manage(Arc::new(TimerState::default()));
            app.manage(Arc::new(QuitState::default()));
            app.manage(Arc::new(mcp_bridge::McpBridgeState::default()));

            let show_item = MenuItemBuilder::with_id("tray-show", "Show myOKR").build(app)?;
            let quit_item = MenuItemBuilder::with_id("tray-quit", "Quit myOKR").build(app)?;
            let tray_menu = MenuBuilder::new(app).items(&[&show_item, &quit_item]).build()?;

            // Build system tray
            let _tray = TrayIconBuilder::with_id("main-tray")
                .icon(tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png")).unwrap())
                .icon_as_template(true)
                .tooltip("myOKR — Pomodoro Timer")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| {
                    handle_tray_menu_event(app, event.id().as_ref());
                })
                .on_tray_icon_event(|tray, event| {
                    if let tauri::tray::TrayIconEvent::Click {
                        button: tauri::tray::MouseButton::Left,
                        button_state: tauri::tray::MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.unminimize();
                            let _ = window.set_focus();
                        }
                    }
                })
                .build(app)?;

            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.emit("window-close-requested", ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            update_tray_title,
            reset_tray,
            start_timer,
            pause_timer,
            reset_timer_state,
            get_timer_state,
            hide_window,
            quit_app,
            secure_get,
            secure_set,
            secure_delete,
            mcp_bridge::mcp_webview_ready,
            mcp_bridge::mcp_write_response,
            mcp_bridge::mcp_read_response,
            mcp_bridge::mcp_bridge_start,
            mcp_bridge::mcp_bridge_stop,
            mcp_bridge::mcp_bridge_status,
            mcp_bridge::mcp_rotate_token,
            mcp_bridge::mcp_set_delete_enabled
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application");

    app.run(|app_handle, event| {
        match event {
            RunEvent::ExitRequested { code, api, .. } => {
                let quit_state = app_handle.state::<Arc<QuitState>>().inner().clone();
                let main_window = app_handle.get_webview_window("main");
                if let ExitRequestedDecision::PreventAndDefer { spawn_watchdog } =
                    decide_exit_requested(&quit_state, code, main_window.is_some(), || {
                        main_window
                            .as_ref()
                            .is_some_and(|w| w.emit("app-quit-requested", ()).is_ok())
                    })
                {
                    api.prevent_exit();
                    if spawn_watchdog {
                        spawn_quit_watchdog(app_handle.clone(), quit_state);
                    }
                }
            }
            RunEvent::Exit => {
                mcp_bridge::shutdown_sync(app_handle);
            }
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secure_keychain_commands_enforce_dropbox_allowlist() {
        assert!(is_allowed_keychain_key("dropbox_client_id"));
        assert!(is_allowed_keychain_key("dropbox_refresh_token"));
        assert!(!is_allowed_keychain_key("mcp_bridge_token"));
        assert!(!is_allowed_keychain_key("arbitrary_secret"));
        assert!(secure_get("mcp_bridge_token".into()).is_none());
        assert!(secure_set("mcp_bridge_token".into(), "x".into()).is_err());
        assert!(secure_delete("mcp_bridge_token".into()).is_err());
    }

    // The frontend's window-focus sync detects a missed `timer-complete`
    // event via `!running && secs == 0` and processes the completion itself,
    // so a completed timer must report zero remaining — never the stale
    // duration it started with (the frozen-at-00:01 bug this pins).
    #[test]
    fn completed_timer_reports_zero_remaining() {
        let state = TimerState::default();
        let gen = state.start(300, "shortBreak".to_string());
        assert!(state.complete(gen));
        assert_eq!(state.snapshot(), (0, false, "shortBreak".to_string()));
    }

    // Pausing keeps the remaining seconds for a later resume — it must not
    // report 0 while time is genuinely left. (start stamps end = now + secs;
    // a second boundary can pass between start and pause, so accept secs..=1s
    // of drift.)
    #[test]
    fn paused_timer_reports_remaining_secs() {
        let state = TimerState::default();
        state.start(3600, "focus".to_string());
        state.pause();
        let (secs, running, session_type) = state.snapshot();
        assert_eq!(running, false);
        assert_eq!(session_type, "focus");
        assert!((3599..=3600).contains(&secs), "paused secs {secs}");
    }

    // A loop superseded by a newer start must not complete (or zero) the
    // newer timer's state — the generation guard.
    #[test]
    fn stale_loop_cannot_complete_a_newer_timer() {
        let state = TimerState::default();
        let stale = state.start(300, "focus".to_string());
        let fresh = state.start(1500, "focus".to_string());
        assert!(!state.complete(stale));
        assert_eq!(state.snapshot().1, true);
        assert!(state.complete(fresh));
        assert_eq!(state.snapshot(), (0, false, "focus".to_string()));
    }

    #[test]
    fn tray_quit_waits_for_webview_flush_when_main_window_present_and_dedupes() {
        let state = QuitState::default();
        assert_eq!(begin_graceful_quit(&state, true), QuitAction::EmitAndWaitWithTimeout);
        // Repeated tray quit click while flush is in progress does not double-trigger.
        assert_eq!(begin_graceful_quit(&state, true), QuitAction::AlreadyInProgress);
        assert!(mark_quit_completed(&state));
        // Watchdog firing after quit_app already completed must not call exit a second time.
        assert!(!mark_quit_completed(&state));

        let headless = QuitState::default();
        assert_eq!(begin_graceful_quit(&headless, false), QuitAction::ExitImmediately);
    }

    #[test]
    fn tray_menu_and_cmd_q_exit_requested_coordinate_graceful_flush() {
        assert_eq!(classify_tray_menu_id("tray-show"), TrayMenuCommand::ShowMainWindow);
        assert_eq!(classify_tray_menu_id("tray-quit"), TrayMenuCommand::RequestQuit);
        assert_eq!(classify_tray_menu_id("other"), TrayMenuCommand::Ignored);

        // 1. User-initiated Cmd+Q / app-menu Quit (code = None) with active window prevents exit,
        // emits app-quit-requested once, and requests watchdog.
        let state = QuitState::default();
        let mut emitted_count = 0;
        assert_eq!(
            decide_exit_requested(&state, None, true, || {
                emitted_count += 1;
                true
            }),
            ExitRequestedDecision::PreventAndDefer { spawn_watchdog: true }
        );
        assert_eq!(emitted_count, 1);

        // 2. Repeated Cmd+Q or tray-quit while flush is in flight keeps exit prevented without re-emitting.
        assert_eq!(
            decide_exit_requested(&state, None, true, || {
                emitted_count += 1;
                true
            }),
            ExitRequestedDecision::PreventAndDefer { spawn_watchdog: false }
        );
        assert_eq!(
            coordinate_graceful_quit(&state, true, || {
                emitted_count += 1;
                true
            }),
            GracefulQuitOutcome::AlreadyInProgress
        );
        assert_eq!(emitted_count, 1);

        // 3. Once quit_app marks completed and calls app.exit(0) (code = Some(0)), exit is allowed.
        assert!(mark_quit_completed(&state));
        assert_eq!(
            decide_exit_requested(&state, Some(0), true, || true),
            ExitRequestedDecision::AllowExit
        );

        // 4. Tray-quit route delegates to coordinate_graceful_quit -> DeferredWithWatchdog,
        // and fallback when window emit fails exits immediately without hanging.
        let tray_state = QuitState::default();
        assert_eq!(
            coordinate_graceful_quit(&tray_state, true, || true),
            GracefulQuitOutcome::DeferredWithWatchdog
        );
        let failed_emit_state = QuitState::default();
        assert_eq!(
            decide_exit_requested(&failed_emit_state, None, true, || false),
            ExitRequestedDecision::AllowExit
        );
        let no_window_state = QuitState::default();
        assert_eq!(
            decide_exit_requested(&no_window_state, None, false, || true),
            ExitRequestedDecision::AllowExit
        );
    }
}
