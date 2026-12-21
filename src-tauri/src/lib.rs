use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
#[cfg(target_os = "macos")]
use tauri::menu::{AboutMetadata, Menu, PredefinedMenuItem, Submenu, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID};
use tauri::{
    menu::{MenuBuilder, MenuItemBuilder},
    tray::TrayIconBuilder,
    AppHandle, Emitter, Manager, RunEvent, Runtime, State,
};
use tauri_plugin_notification::NotificationExt;

mod mcp_bridge;
mod mcp_http;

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

const TRAY_SHOW_MENU_ID: &str = "tray-show";
const TRAY_QUIT_MENU_ID: &str = "tray-quit";
const APP_QUIT_MENU_ID: &str = "app-quit";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrayMenuCommand {
    ShowMainWindow,
    RequestQuit,
    Ignored,
}

fn classify_tray_menu_id(id: &str) -> TrayMenuCommand {
    match id {
        TRAY_SHOW_MENU_ID => TrayMenuCommand::ShowMainWindow,
        TRAY_QUIT_MENU_ID | APP_QUIT_MENU_ID => TrayMenuCommand::RequestQuit,
        _ => TrayMenuCommand::Ignored,
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
enum MacSubmenuItem {
    About,
    Services,
    Hide,
    HideOthers,
    CloseWindow,
    Undo,
    Redo,
    Cut,
    Copy,
    Paste,
    SelectAll,
    Fullscreen,
    Minimize,
    Maximize,
    Separator,
    CustomQuit {
        id: &'static str,
        title: String,
        accelerator: &'static str,
    },
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct MacSubmenuSpec {
    id: Option<&'static str>,
    title: String,
    items: Vec<MacSubmenuItem>,
}

/// Declarative macOS menu bar specification modeled after `tauri::menu::Menu::default`,
/// replacing `PredefinedMenuItem::quit` (which sends Cocoa `terminate:` directly and
/// bypasses Tauri menu events / `ExitRequested`) with a custom `"app-quit"` item.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn macos_menu_spec(app_name: &str) -> Vec<MacSubmenuSpec> {
    vec![
        MacSubmenuSpec {
            id: None,
            title: app_name.to_string(),
            items: vec![
                MacSubmenuItem::About,
                MacSubmenuItem::Separator,
                MacSubmenuItem::Services,
                MacSubmenuItem::Separator,
                MacSubmenuItem::Hide,
                MacSubmenuItem::HideOthers,
                MacSubmenuItem::Separator,
                MacSubmenuItem::CustomQuit {
                    id: APP_QUIT_MENU_ID,
                    title: format!("Quit {app_name}"),
                    accelerator: "CmdOrCtrl+Q",
                },
            ],
        },
        MacSubmenuSpec {
            id: None,
            title: "File".to_string(),
            items: vec![MacSubmenuItem::CloseWindow],
        },
        MacSubmenuSpec {
            id: None,
            title: "Edit".to_string(),
            items: vec![
                MacSubmenuItem::Undo,
                MacSubmenuItem::Redo,
                MacSubmenuItem::Separator,
                MacSubmenuItem::Cut,
                MacSubmenuItem::Copy,
                MacSubmenuItem::Paste,
                MacSubmenuItem::SelectAll,
            ],
        },
        MacSubmenuSpec {
            id: None,
            title: "View".to_string(),
            items: vec![MacSubmenuItem::Fullscreen],
        },
        MacSubmenuSpec {
            id: Some("__tauri_window_menu__"),
            title: "Window".to_string(),
            items: vec![
                MacSubmenuItem::Minimize,
                MacSubmenuItem::Maximize,
                MacSubmenuItem::Separator,
                MacSubmenuItem::CloseWindow,
            ],
        },
        MacSubmenuSpec {
            id: Some("__tauri_help_menu__"),
            title: "Help".to_string(),
            items: vec![],
        },
    ]
}

#[cfg(target_os = "macos")]
fn build_macos_app_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let pkg_info = app.package_info();
    let config = app.config();
    let about_metadata = AboutMetadata {
        name: Some(pkg_info.name.clone()),
        version: Some(pkg_info.version.to_string()),
        copyright: config.bundle.copyright.clone(),
        authors: config.bundle.publisher.clone().map(|p| vec![p]),
        ..Default::default()
    };

    let specs = macos_menu_spec(&pkg_info.name);
    let menu = Menu::new(app)?;
    for spec in specs {
        let submenu_id = match spec.id {
            Some("__tauri_window_menu__") => Some(WINDOW_SUBMENU_ID),
            Some("__tauri_help_menu__") => Some(HELP_SUBMENU_ID),
            other => other,
        };
        let submenu = match submenu_id {
            Some(id) => Submenu::with_id(app, id, &spec.title, true)?,
            None => Submenu::new(app, &spec.title, true)?,
        };
        for item in spec.items {
            match item {
                MacSubmenuItem::About => {
                    submenu.append(&PredefinedMenuItem::about(app, None, Some(about_metadata.clone()))?)?;
                }
                MacSubmenuItem::Services => {
                    submenu.append(&PredefinedMenuItem::services(app, None)?)?;
                }
                MacSubmenuItem::Hide => {
                    submenu.append(&PredefinedMenuItem::hide(app, None)?)?;
                }
                MacSubmenuItem::HideOthers => {
                    submenu.append(&PredefinedMenuItem::hide_others(app, None)?)?;
                }
                MacSubmenuItem::CloseWindow => {
                    submenu.append(&PredefinedMenuItem::close_window(app, None)?)?;
                }
                MacSubmenuItem::Undo => {
                    submenu.append(&PredefinedMenuItem::undo(app, None)?)?;
                }
                MacSubmenuItem::Redo => {
                    submenu.append(&PredefinedMenuItem::redo(app, None)?)?;
                }
                MacSubmenuItem::Cut => {
                    submenu.append(&PredefinedMenuItem::cut(app, None)?)?;
                }
                MacSubmenuItem::Copy => {
                    submenu.append(&PredefinedMenuItem::copy(app, None)?)?;
                }
                MacSubmenuItem::Paste => {
                    submenu.append(&PredefinedMenuItem::paste(app, None)?)?;
                }
                MacSubmenuItem::SelectAll => {
                    submenu.append(&PredefinedMenuItem::select_all(app, None)?)?;
                }
                MacSubmenuItem::Fullscreen => {
                    submenu.append(&PredefinedMenuItem::fullscreen(app, None)?)?;
                }
                MacSubmenuItem::Minimize => {
                    submenu.append(&PredefinedMenuItem::minimize(app, None)?)?;
                }
                MacSubmenuItem::Maximize => {
                    submenu.append(&PredefinedMenuItem::maximize(app, None)?)?;
                }
                MacSubmenuItem::Separator => {
                    submenu.append(&PredefinedMenuItem::separator(app)?)?;
                }
                MacSubmenuItem::CustomQuit { id, title, accelerator } => {
                    let quit_item = MenuItemBuilder::with_id(id, title)
                        .accelerator(accelerator)
                        .build(app)?;
                    submenu.append(&quit_item)?;
                }
            }
        }
        menu.append(&submenu)?;
    }
    Ok(menu)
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

fn spawn_quit_watchdog<R: Runtime>(app: AppHandle<R>, quit_state: Arc<QuitState>) {
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(5500));
        if mark_quit_completed(&quit_state) {
            app.exit(0);
        }
    });
}

fn trigger_graceful_quit<R, F>(app: &AppHandle<R>, exit_fn: F) -> GracefulQuitOutcome
where
    R: Runtime,
    F: FnOnce(i32),
{
    let quit_state = app.state::<Arc<QuitState>>().inner().clone();
    let main_window = app.get_webview_window("main");
    let outcome = coordinate_graceful_quit(&quit_state, main_window.is_some(), || {
        main_window
            .as_ref()
            .is_some_and(|w| w.emit("app-quit-requested", ()).is_ok())
    });
    match outcome {
        GracefulQuitOutcome::DeferredWithWatchdog => {
            spawn_quit_watchdog(app.clone(), quit_state);
        }
        GracefulQuitOutcome::ExitImmediately => {
            exit_fn(0);
        }
        GracefulQuitOutcome::AlreadyInProgress => {}
    }
    outcome
}

fn handle_tray_menu_event_with<R, F>(app: &AppHandle<R>, event_id: &str, exit_fn: F)
where
    R: Runtime,
    F: FnOnce(i32),
{
    match classify_tray_menu_id(event_id) {
        TrayMenuCommand::ShowMainWindow => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }
        TrayMenuCommand::RequestQuit => {
            trigger_graceful_quit(app, exit_fn);
        }
        TrayMenuCommand::Ignored => {}
    }
}

fn handle_tray_menu_event<R: Runtime>(app: &AppHandle<R>, event_id: &str) {
    handle_tray_menu_event_with(app, event_id, |code| app.exit(code));
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(usize)]
enum MacTerminateReply {
    Cancel = 0,
    Now = 1,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn decide_macos_terminate<R: Runtime>(app: &AppHandle<R>) -> MacTerminateReply {
    let quit_state = app.state::<Arc<QuitState>>().inner().clone();
    if quit_state.completed.load(Ordering::SeqCst) {
        return MacTerminateReply::Now;
    }
    let main_window = app.get_webview_window("main");
    match coordinate_graceful_quit(&quit_state, main_window.is_some(), || {
        main_window
            .as_ref()
            .is_some_and(|w| w.emit("app-quit-requested", ()).is_ok())
    }) {
        GracefulQuitOutcome::DeferredWithWatchdog => {
            spawn_quit_watchdog(app.clone(), quit_state);
            MacTerminateReply::Cancel
        }
        GracefulQuitOutcome::AlreadyInProgress => MacTerminateReply::Cancel,
        GracefulQuitOutcome::ExitImmediately => MacTerminateReply::Now,
    }
}

#[cfg(all(target_os = "macos", not(test)))]
mod macos_terminate_hook {
    use super::{decide_macos_terminate, MacTerminateReply};
    use objc2::ffi;
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{class, msg_send, sel};
    use std::sync::OnceLock;
    use tauri::AppHandle;

    static HOOKED_APP: OnceLock<AppHandle> = OnceLock::new();

    extern "C-unwind" fn application_should_terminate(
        _this: *const AnyObject,
        _cmd: Sel,
        _sender: *mut AnyObject,
    ) -> usize {
        let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let Some(app) = HOOKED_APP.get() else {
                return MacTerminateReply::Now;
            };
            decide_macos_terminate(app)
        }));
        res.unwrap_or(MacTerminateReply::Now) as usize
    }

    pub fn install(app: &AppHandle) {
        let _ = HOOKED_APP.set(app.clone());
        unsafe {
            let ns_app: *mut AnyObject = msg_send![class!(NSApplication), sharedApplication];
            if ns_app.is_null() {
                return;
            }
            let delegate: *mut AnyObject = msg_send![ns_app, delegate];
            if delegate.is_null() {
                return;
            }
            let delegate_cls = ffi::object_getClass(delegate.cast()) as *mut AnyClass;
            if delegate_cls.is_null() {
                return;
            }
            let imp: Imp = std::mem::transmute(
                application_should_terminate
                    as extern "C-unwind" fn(*const AnyObject, Sel, *mut AnyObject) -> usize,
            );
            let added = ffi::class_addMethod(
                delegate_cls,
                sel!(applicationShouldTerminate:),
                imp,
                c"Q@:@".as_ptr(),
            );
            if !added.as_bool() {
                let _ = ffi::class_replaceMethod(
                    delegate_cls,
                    sel!(applicationShouldTerminate:),
                    imp,
                    c"Q@:@".as_ptr(),
                );
            }
            // Refresh NSApplication's cached `_delegateFlags` so AppKit recognizes
            // the newly attached `applicationShouldTerminate:` method.
            let _: () = msg_send![ns_app, setDelegate: std::ptr::null::<AnyObject>()];
            let _: () = msg_send![ns_app, setDelegate: delegate];
        }
    }
}

fn complete_graceful_quit<F: FnOnce(i32)>(quit_state: &QuitState, exit_fn: F) -> bool {
    if mark_quit_completed(quit_state) {
        exit_fn(0);
        true
    } else {
        false
    }
}

#[tauri::command]
fn quit_app<R: Runtime>(app: AppHandle<R>, quit_state: State<'_, Arc<QuitState>>) {
    complete_graceful_quit(&quit_state, |code| app.exit(code));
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

fn configure_runtime_event_wiring<R: Runtime>(builder: tauri::Builder<R>) -> tauri::Builder<R> {
    builder
        .enable_macos_default_menu(false)
        .on_menu_event(|app, event| {
            handle_tray_menu_event(app, event.id().as_ref());
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.emit("window-close-requested", ());
            }
        })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = configure_runtime_event_wiring(tauri::Builder::default())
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
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_fs::init());

    #[cfg(target_os = "macos")]
    let builder = builder.menu(build_macos_app_menu);

    let app = builder
        .setup(|app| {
            app.manage(Arc::new(TimerState::default()));
            app.manage(Arc::new(QuitState::default()));
            app.manage(Arc::new(mcp_bridge::McpBridgeState::default()));
            app.manage(Arc::new(mcp_http::McpHttpState::default()));

            #[cfg(all(target_os = "macos", not(test)))]
            macos_terminate_hook::install(app.handle());

            let show_item = MenuItemBuilder::with_id(TRAY_SHOW_MENU_ID, "Show myOKR").build(app)?;
            let quit_item = MenuItemBuilder::with_id(TRAY_QUIT_MENU_ID, "Quit myOKR").build(app)?;
            let tray_menu = MenuBuilder::new(app).items(&[&show_item, &quit_item]).build()?;

            // Build system tray (menu events flow to Builder::on_menu_event globally)
            let _tray = TrayIconBuilder::with_id("main-tray")
                .icon(tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png")).unwrap())
                .icon_as_template(true)
                .tooltip("myOKR — Pomodoro Timer")
                .menu(&tray_menu)
                .show_menu_on_left_click(false)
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
            mcp_bridge::mcp_set_delete_enabled,
            mcp_bridge::mcp_get_runtime_info,
            mcp_http::mcp_http_webview_ready,
            mcp_http::mcp_http_response,
            mcp_http::mcp_http_status,
            mcp_http::mcp_http_start,
            mcp_http::mcp_http_stop,
            mcp_http::mcp_http_set_permissions,
            mcp_http::mcp_http_get_token,
            mcp_http::mcp_http_rotate_token,
            mcp_http::mcp_http_test_connection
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
                mcp_http::shutdown_sync(app_handle);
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
        assert_eq!(classify_tray_menu_id("app-quit"), TrayMenuCommand::RequestQuit);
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

    #[test]
    fn macos_menu_spec_uses_custom_quit_with_cmd_q_and_preserves_standard_shortcuts() {
        let submenus = macos_menu_spec("myOKR");
        let app_submenu = &submenus[0];
        assert_eq!(app_submenu.title, "myOKR");
        assert!(
            app_submenu.items.contains(&MacSubmenuItem::CustomQuit {
                id: APP_QUIT_MENU_ID,
                title: "Quit myOKR".to_string(),
                accelerator: "CmdOrCtrl+Q",
            }),
            "macOS app menu must bind CmdOrCtrl+Q to custom non-predefined app-quit item"
        );
        assert!(submenus.iter().any(|s| s.title == "Edit" && s.items.contains(&MacSubmenuItem::Copy)));
        assert!(submenus.iter().any(|s| s.title == "File" && s.items.contains(&MacSubmenuItem::CloseWindow)));
        assert!(submenus.iter().any(|s| s.title == "View" && s.items.contains(&MacSubmenuItem::Fullscreen)));
        assert!(submenus.iter().any(|s| s.id == Some("__tauri_window_menu__")));
        assert!(submenus.iter().any(|s| s.id == Some("__tauri_help_menu__")));
        assert_eq!(classify_tray_menu_id(APP_QUIT_MENU_ID), TrayMenuCommand::RequestQuit);
    }

    #[test]
    fn menu_quit_tray_quit_and_dock_terminate_emit_real_app_quit_requested_via_mock_runtime() {
        use std::cell::Cell;
        use std::sync::atomic::AtomicUsize;
        use tauri::test::{mock_builder, mock_context, noop_assets};
        use tauri::Listener;

        // 1. Custom app-menu Quit ("app-quit" / Cmd+Q) via MockRuntime + real AppHandle event bus
        let app_menu_case = configure_runtime_event_wiring(mock_builder())
            .manage(Arc::new(QuitState::default()))
            .build(mock_context(noop_assets()))
            .expect("build mock app for app-quit");
        let _main_window = tauri::WebviewWindowBuilder::new(&app_menu_case, "main", Default::default())
            .build()
            .expect("build main mock webview window");

        let quit_emits = Arc::new(AtomicUsize::new(0));
        let quit_emits_listener = Arc::clone(&quit_emits);
        app_menu_case.listen("app-quit-requested", move |_| {
            quit_emits_listener.fetch_add(1, Ordering::SeqCst);
        });

        handle_tray_menu_event(app_menu_case.handle(), APP_QUIT_MENU_ID);
        assert_eq!(quit_emits.load(Ordering::SeqCst), 1);
        assert!(app_menu_case.state::<Arc<QuitState>>().in_progress.load(Ordering::SeqCst));
        // Repeated tray/app quit while waiting does not re-emit or complete prematurely
        handle_tray_menu_event(app_menu_case.handle(), TRAY_QUIT_MENU_ID);
        assert_eq!(quit_emits.load(Ordering::SeqCst), 1);
        assert!(!app_menu_case.state::<Arc<QuitState>>().completed.load(Ordering::SeqCst));

        // 2. Tray Quit ("tray-quit") via MockRuntime + real AppHandle + quit completion seam
        let tray_case = configure_runtime_event_wiring(mock_builder())
            .manage(Arc::new(QuitState::default()))
            .build(mock_context(noop_assets()))
            .expect("build mock app for tray-quit");
        let _tray_window = tauri::WebviewWindowBuilder::new(&tray_case, "main", Default::default())
            .build()
            .expect("build main mock webview window");

        let tray_emits = Arc::new(AtomicUsize::new(0));
        let tray_emits_listener = Arc::clone(&tray_emits);
        tray_case.listen("app-quit-requested", move |_| {
            tray_emits_listener.fetch_add(1, Ordering::SeqCst);
        });

        handle_tray_menu_event(tray_case.handle(), TRAY_QUIT_MENU_ID);
        assert_eq!(tray_emits.load(Ordering::SeqCst), 1);
        let exited = Cell::new(None);
        assert!(complete_graceful_quit(&tray_case.state::<Arc<QuitState>>(), |code| exited.set(Some(code))));
        assert_eq!(exited.get(), Some(0));
        assert!(tray_case.state::<Arc<QuitState>>().completed.load(Ordering::SeqCst));

        // 3. Dock Quit / macOS `applicationShouldTerminate:` coordinator via MockRuntime
        let dock_case = configure_runtime_event_wiring(mock_builder())
            .manage(Arc::new(QuitState::default()))
            .build(mock_context(noop_assets()))
            .expect("build mock app for macOS shouldTerminate");
        let _dock_window = tauri::WebviewWindowBuilder::new(&dock_case, "main", Default::default())
            .build()
            .expect("build main mock webview window");

        let dock_emits = Arc::new(AtomicUsize::new(0));
        let dock_emits_listener = Arc::clone(&dock_emits);
        dock_case.listen("app-quit-requested", move |_| {
            dock_emits_listener.fetch_add(1, Ordering::SeqCst);
        });

        assert_eq!(decide_macos_terminate(dock_case.handle()), MacTerminateReply::Cancel);
        assert_eq!(dock_emits.load(Ordering::SeqCst), 1);
        assert_eq!(decide_macos_terminate(dock_case.handle()), MacTerminateReply::Cancel);
        assert_eq!(dock_emits.load(Ordering::SeqCst), 1);
        assert!(mark_quit_completed(&dock_case.state::<Arc<QuitState>>()));
        assert_eq!(decide_macos_terminate(dock_case.handle()), MacTerminateReply::Now);

        // 4. Headless fallback (no main window) exits immediately without hanging
        let headless_case = configure_runtime_event_wiring(mock_builder())
            .manage(Arc::new(QuitState::default()))
            .build(mock_context(noop_assets()))
            .expect("build headless mock app");
        let headless_exit = Cell::new(None);
        handle_tray_menu_event_with(headless_case.handle(), TRAY_QUIT_MENU_ID, |code| {
            headless_exit.set(Some(code));
        });
        assert_eq!(headless_exit.get(), Some(0));
        assert!(headless_case.state::<Arc<QuitState>>().completed.load(Ordering::SeqCst));
    }
}
