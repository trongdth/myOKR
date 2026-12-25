use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::Write;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use http::{HeaderMap, Method, Request, Response, StatusCode};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::Incoming;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper_util::rt::{TokioIo, TokioTimer};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, State};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{oneshot, Semaphore};

const MAX_BODY_BYTES: usize = 262_144; // 256 KB
// A test may be stalled by a busy machine, which must not look like a slow client.
pub(crate) const HEADER_READ_TIMEOUT_MS: u64 = if cfg!(test) { 10_000 } else { 500 };
pub(crate) const BODY_READ_TIMEOUT_MS: u64 = if cfg!(test) { 10_000 } else { 1_000 };
/// Ends every answer that leaves the outcome of a request open.
pub(crate) const CHECK_BEFORE_RETRY: &str =
    "If this was a write, check myOKR to verify whether it applied before retrying.";
const WEBVIEW_TIMEOUT_MS: u64 = 15_000;
const WEBVIEW_DEADLINE_MS: u64 = 12_000;
const MAX_CONCURRENT_CONNS: usize = 32;
const RATE_WINDOW_SECS: u64 = 60;
const MAX_WRITES_PER_MIN: usize = 30;
const MAX_CREATES_PER_MIN: usize = 10;
const AUTOMERGE_FILENAME: &str = "myokr-data.automerge";

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeEnvelope {
    pub request_id: String,
    pub deadline_epoch_ms: u64,
    pub kind: String,
    pub op: String,
    pub params: Value,
    pub idempotency_key: Option<String>,
    pub delete_enabled: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeWebResult {
    pub request_id: String,
    pub ok: bool,
    pub status: Option<u16>,
    pub data: Option<Value>,
    pub error: Option<String>,
    pub code: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeStatusDto {
    pub running: bool,
    pub port: Option<u16>,
    pub delete_enabled: bool,
    pub last_request_epoch_ms: u64,
    pub bridge_path: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpLaunchSpec {
    pub command: String,
    pub args: Vec<String>,
    pub env: HashMap<String, String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRuntimeInfoDto {
    pub platform: String,
    pub available: bool,
    pub unavailable_reason: Option<String>,
    pub server_path: String,
    pub data_path: String,
    pub default_http_port: u16,
    pub launch: Option<McpLaunchSpec>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DiscoveryFile {
    version: u32,
    port: u16,
    pid: u32,
    instance_id: String,
    token: String,
    delete_enabled: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteRequestBody {
    op: String,
    #[serde(default)]
    params: Value,
    idempotency_key: Option<String>,
}

struct PendingRequest {
    tx: oneshot::Sender<BridgeWebResult>,
    created_at: Instant,
}

struct RateLimiter {
    writes: VecDeque<Instant>,
    creates: VecDeque<Instant>,
}

impl RateLimiter {
    fn new() -> Self {
        Self {
            writes: VecDeque::new(),
            creates: VecDeque::new(),
        }
    }

    fn check_and_record(&mut self, is_create: bool, now: Instant) -> Result<u64, u64> {
        let cutoff = now.checked_sub(Duration::from_secs(RATE_WINDOW_SECS)).unwrap_or(now);
        while matches!(self.writes.front(), Some(&t) if t < cutoff) {
            self.writes.pop_front();
        }
        while matches!(self.creates.front(), Some(&t) if t < cutoff) {
            self.creates.pop_front();
        }

        if self.writes.len() >= MAX_WRITES_PER_MIN {
            let wait = self
                .writes
                .front()
                .map(|t| RATE_WINDOW_SECS.saturating_sub(now.duration_since(*t).as_secs()).max(1))
                .unwrap_or(1);
            return Err(wait);
        }

        if is_create && self.creates.len() >= MAX_CREATES_PER_MIN {
            let wait = self
                .creates
                .front()
                .map(|t| RATE_WINDOW_SECS.saturating_sub(now.duration_since(*t).as_secs()).max(1))
                .unwrap_or(1);
            return Err(wait);
        }

        self.writes.push_back(now);
        if is_create {
            self.creates.push_back(now);
        }
        Ok(0)
    }
}

#[cfg(target_os = "macos")]
pub(crate) mod app_nap {
    use objc2::rc::Retained;
    use objc2::runtime::ProtocolObject;
    use objc2_foundation::{ns_string, NSActivityOptions, NSObjectProtocol, NSProcessInfo};
    use std::sync::mpsc;

    pub struct Controller {
        tx: mpsc::Sender<bool>,
    }

    impl Controller {
        pub fn new() -> Self {
            let (tx, rx) = mpsc::channel::<bool>();
            let _ = std::thread::Builder::new()
                .name("myokr-app-nap".into())
                .spawn(move || {
                    let mut activity: Option<Retained<ProtocolObject<dyn NSObjectProtocol>>> = None;
                    while let Ok(enable) = rx.recv() {
                        let process_info = NSProcessInfo::processInfo();
                        if enable {
                            if activity.is_none() {
                                activity = Some(process_info.beginActivityWithOptions_reason(
                                    NSActivityOptions::UserInitiatedAllowingIdleSystemSleep,
                                    ns_string!("myOKR Local MCP Bridge"),
                                ));
                            }
                        } else if let Some(act) = activity.take() {
                            unsafe {
                                process_info.endActivity(&act);
                            }
                        }
                    }
                    if let Some(act) = activity.take() {
                        let process_info = NSProcessInfo::processInfo();
                        unsafe {
                            process_info.endActivity(&act);
                        }
                    }
                });
            Self { tx }
        }

        pub fn set_active(&self, active: bool) {
            let _ = self.tx.send(active);
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub(crate) mod app_nap {
    pub struct Controller;

    impl Controller {
        pub fn new() -> Self {
            Self
        }

        pub fn set_active(&self, _active: bool) {}
    }
}

#[derive(Clone)]
struct BridgeRuntimeConfig {
    port: u16,
    instance_id: String,
    shared: Arc<Mutex<MutableAuthState>>,
    pending: Arc<Mutex<HashMap<String, PendingRequest>>>,
    channel: Arc<Mutex<Option<Channel<BridgeEnvelope>>>>,
    rate_limiter: Arc<Mutex<RateLimiter>>,
    last_request_ms: Arc<AtomicU64>,
    webview_timeout: Duration,
    header_read_timeout: Duration,
}

struct MutableAuthState {
    token_hex: String,
    token_bytes: [u8; 32],
    delete_enabled: bool,
    active: bool,
}

struct RunningBridge {
    port: u16,
    instance_id: String,
    bridge_path: PathBuf,
    lock_path: PathBuf,
    _lock_file: File,
    shutdown_tx: Option<oneshot::Sender<()>>,
    auth: Arc<Mutex<MutableAuthState>>,
}

struct BridgeInner {
    channel: Arc<Mutex<Option<Channel<BridgeEnvelope>>>>,
    pending: Arc<Mutex<HashMap<String, PendingRequest>>>,
    running: Option<RunningBridge>,
    last_request_ms: Arc<AtomicU64>,
    last_bridge_path: Option<PathBuf>,
    app_nap: app_nap::Controller,
}

pub struct McpBridgeState {
    inner: Mutex<BridgeInner>,
}

impl Default for McpBridgeState {
    fn default() -> Self {
        Self {
            inner: Mutex::new(BridgeInner {
                channel: Arc::new(Mutex::new(None)),
                pending: Arc::new(Mutex::new(HashMap::new())),
                running: None,
                last_request_ms: Arc::new(AtomicU64::new(0)),
                last_bridge_path: None,
                app_nap: app_nap::Controller::new(),
            }),
        }
    }
}

pub(crate) fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub(crate) fn random_bytes<const N: usize>() -> Result<[u8; N], String> {
    let mut buf = [0u8; N];
    getrandom::fill(&mut buf).map_err(|e| format!("CSPRNG error: {e}"))?;
    Ok(buf)
}

pub(crate) fn bytes_to_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{:02x}", b);
    }
    out
}

pub(crate) fn hmac_sha256(key: &[u8], msg: &[u8]) -> [u8; 32] {
    const BLOCK_SIZE: usize = 64;
    let mut key_block = [0u8; BLOCK_SIZE];
    if key.len() > BLOCK_SIZE {
        let digest = Sha256::digest(key);
        key_block[..32].copy_from_slice(&digest);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }

    let mut ipad = [0x36u8; BLOCK_SIZE];
    let mut opad = [0x5cu8; BLOCK_SIZE];
    for i in 0..BLOCK_SIZE {
        ipad[i] ^= key_block[i];
        opad[i] ^= key_block[i];
    }

    let mut inner = Sha256::new();
    inner.update(ipad);
    inner.update(msg);
    let inner_hash = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(opad);
    outer.update(inner_hash);
    let result = outer.finalize();

    let mut out = [0u8; 32];
    out.copy_from_slice(&result);
    out
}

pub(crate) fn constant_time_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= std::hint::black_box(a[i] ^ b[i]);
    }
    diff == 0
}

fn verify_bearer(headers: &HeaderMap, expected_token_hex: &str) -> bool {
    let mut auth_values = headers.get_all(http::header::AUTHORIZATION).iter();
    let Some(first) = auth_values.next() else {
        return false;
    };
    if auth_values.next().is_some() {
        return false;
    }
    let Ok(raw) = first.to_str() else {
        return false;
    };
    if raw.len() <= 7 || !raw[..7].eq_ignore_ascii_case("bearer ") {
        return false;
    }
    let presented = raw[7..].trim();
    if presented.len() != expected_token_hex.len() {
        return false;
    }
    let digest_a: [u8; 32] = Sha256::digest(presented.as_bytes()).into();
    let digest_b: [u8; 32] = Sha256::digest(expected_token_hex.as_bytes()).into();
    constant_time_eq_32(&digest_a, &digest_b)
}

fn has_forbidden_browser_headers(headers: &HeaderMap) -> bool {
    for (name, _) in headers.iter() {
        let lower = name.as_str();
        if lower == "origin" || lower == "referer" || lower.starts_with("sec-fetch-") {
            return true;
        }
    }
    false
}

fn has_valid_host(headers: &HeaderMap, port: u16) -> bool {
    let expected = format!("127.0.0.1:{port}");
    let mut all = headers.get_all(http::header::HOST).iter();
    let Some(first) = all.next() else {
        return false;
    };
    if all.next().is_some() {
        return false;
    }
    first.to_str().map(|s| s == expected).unwrap_or(false)
}

pub(crate) fn has_framing_smuggling_headers(headers: &HeaderMap) -> bool {
    if headers.contains_key(http::header::TRANSFER_ENCODING) {
        return true;
    }
    headers.get_all(http::header::CONTENT_LENGTH).iter().count() > 1
}

fn is_valid_hex_nonce(nonce: &str) -> bool {
    (16..=128).contains(&nonce.len()) && nonce.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(crate) fn extract_nonce_from_query(query: Option<&str>) -> Option<String> {
    let q = query?;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "nonce" && is_valid_hex_nonce(v) {
                return Some(v.to_string());
            }
        }
    }
    None
}

/// Where `myokr-mcp-stdio` looks unless MYOKR_MCP_HTTP_PATH tells it otherwise.
pub(crate) const RELEASE_RUNTIME_DIR: &str = "com.trongdth.myokr.bridge";

pub(crate) fn resolve_bridge_path(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(override_raw) = std::env::var_os("MYOKR_BRIDGE_PATH") {
        let trimmed = override_raw.to_string_lossy().trim().to_string();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if candidate.extension().and_then(|e| e.to_str()) == Some("json") {
                return Ok(candidate);
            }
            return Ok(candidate.join("mcp-bridge.json"));
        }
    }

    let dir_name = if cfg!(debug_assertions) {
        "com.trongdth.myokr.dev.bridge"
    } else {
        RELEASE_RUNTIME_DIR
    };
    Ok(runtime_root(app)?.join(dir_name).join("mcp-bridge.json"))
}

/// The folder that holds each build's runtime directory.
fn runtime_root(app: &AppHandle) -> Result<PathBuf, String> {
    let app_local_data = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    Ok(app_local_data.parent().unwrap_or(&app_local_data).to_path_buf())
}

fn lock_path_for(bridge_path: &Path) -> PathBuf {
    let mut name = bridge_path
        .file_stem()
        .map(|s| s.to_os_string())
        .unwrap_or_else(|| "mcp-bridge".into());
    name.push(".lock");
    bridge_path.with_file_name(name)
}

pub(crate) fn is_bridge_delete_enabled(state: &McpBridgeState) -> bool {
    let inner = state.inner.lock().unwrap();
    inner
        .running
        .as_ref()
        .map(|r| r.auth.lock().unwrap().delete_enabled)
        .unwrap_or(false)
}

pub(crate) fn sidecar_path_for(current_exe: &Path) -> PathBuf {
    let exe_dir = current_exe.parent().unwrap_or_else(|| Path::new(""));
    let base_dir = if exe_dir.ends_with("deps") {
        exe_dir.parent().unwrap_or(exe_dir)
    } else {
        exe_dir
    };
    let filename = if cfg!(windows) {
        "myokr-mcp-stdio.exe"
    } else {
        "myokr-mcp-stdio"
    };
    base_dir.join(filename)
}

pub(crate) fn is_runnable_file(path: &Path) -> bool {
    let Ok(metadata) = fs::metadata(path) else {
        return false;
    };
    if !metadata.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if metadata.permissions().mode() & 0o111 == 0 {
            return false;
        }
    }
    true
}

pub(crate) fn runtime_info_for(
    current_exe: &Path,
    data_dir: &Path,
    http_discovery: &Path,
    proxy_default: &Path,
) -> McpRuntimeInfoDto {
    let server_path = sidecar_path_for(current_exe);
    let server_path_string = server_path.to_string_lossy().into_owned();
    let data_path_string = data_dir.join(AUTOMERGE_FILENAME).to_string_lossy().into_owned();

    if !is_runnable_file(&server_path) {
        return McpRuntimeInfoDto {
            platform: std::env::consts::OS.into(),
            available: false,
            unavailable_reason: Some("server_missing".into()),
            server_path: server_path_string,
            data_path: data_path_string,
            default_http_port: crate::mcp_http::DEFAULT_MCP_HTTP_PORT,
            launch: None,
        };
    }

    // A dev build, or one started with its own path, publishes itself elsewhere.
    let mut env = HashMap::new();
    if http_discovery != proxy_default {
        env.insert("MYOKR_MCP_HTTP_PATH".into(), http_discovery.to_string_lossy().into_owned());
    }

    McpRuntimeInfoDto {
        platform: std::env::consts::OS.into(),
        available: true,
        unavailable_reason: None,
        server_path: server_path_string.clone(),
        data_path: data_path_string,
        default_http_port: crate::mcp_http::DEFAULT_MCP_HTTP_PORT,
        launch: Some(McpLaunchSpec {
            command: server_path_string,
            args: Vec::new(),
            env,
        }),
    }
}

#[tauri::command]
pub fn mcp_get_runtime_info(app: AppHandle) -> Result<McpRuntimeInfoDto, String> {
    let data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("Failed to resolve myOKR app data directory: {e}"))?;
    let current_exe = std::env::current_exe()
        .map_err(|e| format!("Failed to resolve the myOKR executable path: {e}"))?;
    let http_discovery = crate::mcp_http::resolve_http_discovery_path(&app)?;
    // Clients start the proxy without XDG_DATA_HOME, so on Linux it looks under the home
    // folder even when this app keeps its data elsewhere.
    let proxy_root = if cfg!(target_os = "linux") {
        app.path().home_dir().map_err(|e| e.to_string())?.join(".local/share")
    } else {
        runtime_root(&app)?
    };
    let proxy_default = proxy_root
        .join(RELEASE_RUNTIME_DIR)
        .join(crate::mcp_http::HTTP_DISCOVERY_FILENAME);
    Ok(runtime_info_for(&current_exe, &data_dir, &http_discovery, &proxy_default))
}

fn ensure_private_dir(dir: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if let Ok(meta) = fs::symlink_metadata(dir) {
            if meta.file_type().is_symlink() {
                return Err("Refusing symlinked bridge runtime directory".into());
            }
            if !meta.is_dir() {
                return Err("Bridge runtime path parent is not a directory".into());
            }
        } else {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)
                .map_err(|e| format!("Failed to create bridge runtime dir: {e}"))?;
        }
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Failed to secure bridge runtime dir: {e}"))?;
    }
    #[cfg(not(unix))]
    {
        fs::create_dir_all(dir).map_err(|e| format!("Failed to create bridge runtime dir: {e}"))?;
    }
    Ok(())
}

fn acquire_exclusive_lock(lock_path: &Path) -> Result<File, String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        use std::os::unix::io::AsRawFd;
        if let Ok(meta) = fs::symlink_metadata(lock_path) {
            if meta.file_type().is_symlink() {
                return Err("Refusing symlinked bridge lockfile".into());
            }
        }
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .custom_flags(libc::O_NOFOLLOW)
            .mode(0o600)
            .open(lock_path)
            .map_err(|e| format!("Failed to open bridge lockfile: {e}"))?;
        let _ = fs::set_permissions(lock_path, fs::Permissions::from_mode(0o600));
        let rc = unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) };
        if rc != 0 {
            return Err("Another myOKR MCP bridge instance already holds the runtime lock.".into());
        }
        Ok(file)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .share_mode(0)
            .open(lock_path)
            .map_err(|e| format!("Failed to lock bridge runtime lockfile: {e}"))
    }
}

pub(crate) fn write_private_json_atomic(path: &Path, bytes: &[u8], tmp_prefix: &str) -> Result<(), String> {
    let dir = path
        .parent()
        .ok_or_else(|| "Invalid runtime file path".to_string())?;
    ensure_private_dir(dir)?;

    let seq = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_name = format!("{tmp_prefix}.{}.{}", std::process::id(), seq);
    let tmp_path = dir.join(tmp_name);

    #[cfg(unix)]
    {
        use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .custom_flags(libc::O_NOFOLLOW)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temp runtime file: {e}"))?;
        f.write_all(bytes)
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("Failed to write temp runtime file: {e}"))?;
        let _ = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600));
    }
    #[cfg(not(unix))]
    {
        let mut f = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("Failed to create temp runtime file: {e}"))?;
        f.write_all(bytes)
            .and_then(|_| f.sync_all())
            .map_err(|e| format!("Failed to write temp runtime file: {e}"))?;
    }

    if let Err(e) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Failed to install runtime file: {e}"));
    }
    Ok(())
}

fn write_discovery_atomic(path: &Path, payload: &DiscoveryFile) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(payload).map_err(|e| e.to_string())?;
    write_private_json_atomic(path, &bytes, ".mcp-bridge.json.tmp")
}

fn cleanup_discovery_if_owned(bridge_path: &Path, lock_path: &Path, expected_instance_id: &str) {
    let expected_pid = std::process::id();
    if let Ok(raw) = fs::read(bridge_path) {
        if let Ok(parsed) = serde_json::from_slice::<DiscoveryFile>(&raw) {
            if parsed.pid == expected_pid && parsed.instance_id == expected_instance_id {
                let _ = fs::remove_file(bridge_path);
            }
        }
    }
    let _ = fs::remove_file(lock_path);
}

fn json_response(status: StatusCode, body: Value) -> Response<Full<Bytes>> {
    let serialized = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(http::header::CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::from(serialized)))
        .unwrap()
}

fn rate_limited_response(retry_after_secs: u64) -> Response<Full<Bytes>> {
    let serialized = serde_json::to_vec(&json!({
        "error": "Rate limit exceeded. Slow down write requests.",
        "code": "RATE_LIMITED",
        "retryAfterSeconds": retry_after_secs,
    }))
    .unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(StatusCode::TOO_MANY_REQUESTS)
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(http::header::RETRY_AFTER, retry_after_secs.to_string())
        .header(http::header::CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::from(serialized)))
        .unwrap()
}

fn is_create_op(op: &str) -> bool {
    op.contains("_create_") || op == "plan_clone_cycle"
}

fn has_non_empty_array(val: Option<&Value>) -> bool {
    val.and_then(|v| v.as_array()).is_some_and(|a| !a.is_empty())
}

pub(crate) fn requires_delete_permission(op: &str, params: &Value) -> bool {
    if op.contains("_delete_") {
        return true;
    }
    if op == "plan_update_task" {
        return has_non_empty_array(params.get("todoOps").and_then(|t| t.get("removeIds")))
            || has_non_empty_array(params.get("commentOps").and_then(|c| c.get("removeIds")));
    }
    if op == "focus_update_day_plan" {
        let is_reset = params.get("reset").and_then(|v| v.as_bool()) == Some(true)
            || params.get("action").and_then(|v| v.as_str()) == Some("reset_auto");
        let is_set_plan = params
            .get("action")
            .and_then(|v| v.as_str())
            .map(|a| a == "set_plan")
            .unwrap_or(true);
        let is_empty_task_ids = params
            .get("taskIds")
            .and_then(|v| v.as_array())
            .map(|a| a.is_empty())
            .unwrap_or(false);
        return is_reset || (is_set_plan && is_empty_task_ids);
    }
    false
}

fn stopped_response() -> Response<Full<Bytes>> {
    json_response(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({ "error": "Local MCP bridge is not running.", "code": "BRIDGE_STOPPED" }),
    )
}

/// Whether deletes are on for this caller at this moment, or why it is turned away.
fn admit(cfg: &BridgeRuntimeConfig, headers: &HeaderMap) -> Result<bool, Response<Full<Bytes>>> {
    let auth = cfg.shared.lock().unwrap();
    if !auth.active {
        return Err(stopped_response());
    }
    if !verify_bearer(headers, &auth.token_hex) {
        return Err(json_response(
            StatusCode::UNAUTHORIZED,
            json!({ "error": "Invalid or missing bearer token.", "code": "UNAUTHORIZED" }),
        ));
    }
    Ok(auth.delete_enabled)
}

async fn handle_http_request<B>(
    req: Request<B>,
    cfg: BridgeRuntimeConfig,
) -> Response<Full<Bytes>>
where
    B: hyper::body::Body<Data = Bytes> + Send + 'static,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    if !cfg.shared.lock().unwrap().active {
        return stopped_response();
    }

    let headers = req.headers();
    if has_forbidden_browser_headers(headers) {
        return json_response(
            StatusCode::FORBIDDEN,
            json!({ "error": "Browser cross-origin headers are forbidden.", "code": "FORBIDDEN_ORIGIN" }),
        );
    }
    if has_framing_smuggling_headers(headers) {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Unsupported framing header.", "code": "BAD_FRAMING" }),
        );
    }
    if !has_valid_host(headers, cfg.port) {
        return json_response(
            StatusCode::FORBIDDEN,
            json!({ "error": "Invalid Host header.", "code": "INVALID_HOST" }),
        );
    }

    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let query = req.uri().query().map(|s| s.to_string());

    if method == Method::GET && path == "/v1/hello" {
        let Some(nonce) = extract_nonce_from_query(query.as_deref()) else {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "error": "Missing or invalid hex nonce (16..128 hex chars).", "code": "INVALID_NONCE" }),
            );
        };
        let (token_bytes, delete_enabled) = {
            let guard = cfg.shared.lock().unwrap();
            (guard.token_bytes, guard.delete_enabled)
        };
        let msg = format!("myokr-hello:{}:{nonce}", cfg.instance_id);
        let mac = hmac_sha256(&token_bytes, msg.as_bytes());
        return json_response(
            StatusCode::OK,
            json!({
                "version": 1,
                "instanceId": cfg.instance_id,
                "pid": std::process::id(),
                "deleteEnabled": delete_enabled,
                "hmac": bytes_to_hex(&mac),
            }),
        );
    }

    if method == Method::GET && path == "/v1/state/focus" {
        if let Err(refusal) = admit(&cfg, headers) {
            return refusal;
        }
        return forward_to_webview(cfg, "read".into(), "focus_get_day_plan".into(), json!({}), None).await;
    }

    if method == Method::POST && path == "/v1/write" {
        let content_type_ok = headers
            .get(http::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.split(';').next().unwrap_or("").trim().eq_ignore_ascii_case("application/json"))
            .unwrap_or(false);
        if !content_type_ok {
            return json_response(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                json!({ "error": "Content-Type must be application/json.", "code": "UNSUPPORTED_MEDIA_TYPE" }),
            );
        }

        let (caller, body) = req.into_parts();
        if let Err(refusal) = admit(&cfg, &caller.headers) {
            return refusal;
        }

        let limited = Limited::new(body, MAX_BODY_BYTES);
        let collected = tokio::time::timeout(
            Duration::from_millis(BODY_READ_TIMEOUT_MS),
            limited.collect(),
        )
        .await;

        let body_bytes = match collected {
            Err(_) => {
                return json_response(
                    StatusCode::REQUEST_TIMEOUT,
                    json!({ "error": "Timed out reading request body.", "code": "BODY_TIMEOUT" }),
                );
            }
            Ok(Err(_)) => {
                return json_response(
                    StatusCode::PAYLOAD_TOO_LARGE,
                    json!({ "error": "Request body exceeds 256 KB limit.", "code": "PAYLOAD_TOO_LARGE" }),
                );
            }
            Ok(Ok(frame)) => frame.to_bytes(),
        };
        // The user may have changed Settings while the body was on its way.
        let delete_enabled = match admit(&cfg, &caller.headers) {
            Ok(delete_enabled) => delete_enabled,
            Err(refusal) => return refusal,
        };

        let parsed: WriteRequestBody = match serde_json::from_slice::<WriteRequestBody>(&body_bytes) {
            Ok(p) if !p.op.trim().is_empty() => p,
            _ => {
                return json_response(
                    StatusCode::BAD_REQUEST,
                    json!({ "error": "Invalid JSON write payload.", "code": "INVALID_JSON" }),
                );
            }
        };

        if let Err(wait_secs) = cfg
            .rate_limiter
            .lock()
            .unwrap()
            .check_and_record(is_create_op(&parsed.op), Instant::now())
        {
            return rate_limited_response(wait_secs);
        }

        if requires_delete_permission(&parsed.op, &parsed.params) && !delete_enabled {
            return json_response(
                StatusCode::FORBIDDEN,
                json!({
                    "error": "AI delete operations are disabled in myOKR Settings (Allow AI to delete items is off).",
                    "code": "DELETE_DISABLED",
                }),
            );
        }

        return forward_to_webview(
            cfg,
            "write".into(),
            parsed.op,
            parsed.params,
            parsed.idempotency_key,
        )
        .await;
    }

    if path == "/v1/write" || path == "/v1/hello" || path == "/v1/state/focus" {
        return json_response(
            StatusCode::METHOD_NOT_ALLOWED,
            json!({ "error": "Method not allowed.", "code": "METHOD_NOT_ALLOWED" }),
        );
    }

    json_response(
        StatusCode::NOT_FOUND,
        json!({ "error": "Not found.", "code": "NOT_FOUND" }),
    )
}

async fn forward_to_webview(
    cfg: BridgeRuntimeConfig,
    kind: String,
    op: String,
    params: Value,
    idempotency_key: Option<String>,
) -> Response<Full<Bytes>> {
    let delete_enabled = cfg.shared.lock().unwrap().delete_enabled;
    let channel = {
        let guard = cfg.channel.lock().unwrap();
        guard.clone()
    };
    let Some(channel) = channel else {
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({
                "error": "myOKR WebView bridge handler is still initializing. Retry shortly.",
                "code": "WEBVIEW_NOT_READY",
            }),
        );
    };

    let Ok(req_rand) = random_bytes::<16>() else {
        return json_response(
            StatusCode::INTERNAL_SERVER_ERROR,
            json!({ "error": "Failed to generate requestId.", "code": "INTERNAL_ERROR" }),
        );
    };
    let request_id = bytes_to_hex(&req_rand);
    let now_ms = now_epoch_ms();
    cfg.last_request_ms.store(now_ms, Ordering::Relaxed);
    let deadline_epoch_ms = now_ms + WEBVIEW_DEADLINE_MS;

    let (tx, rx) = oneshot::channel::<BridgeWebResult>();
    {
        let mut pending = cfg.pending.lock().unwrap();
        // Prune stale timed-out entries defensively.
        pending.retain(|_, entry| entry.created_at.elapsed() < Duration::from_secs(60));
        pending.insert(
            request_id.clone(),
            PendingRequest {
                tx,
                created_at: Instant::now(),
            },
        );
    }

    let envelope = BridgeEnvelope {
        request_id: request_id.clone(),
        deadline_epoch_ms,
        kind,
        op,
        params,
        idempotency_key,
        delete_enabled,
    };

    if let Err(e) = channel.send(envelope) {
        cfg.pending.lock().unwrap().remove(&request_id);
        return json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({
                "error": format!("Failed to send request to myOKR WebView: {e}"),
                "code": "CHANNEL_SEND_FAILED",
            }),
        );
    }

    match tokio::time::timeout(cfg.webview_timeout, rx).await {
        Err(_) => {
            cfg.pending.lock().unwrap().remove(&request_id);
            json_response(
                StatusCode::GATEWAY_TIMEOUT,
                json!({
                    "error": "Timed out waiting for myOKR WebView write handler (15s). Outcome is unknown because the operation may have been queued or applied right at expiry; re-read state before retrying.",
                    "code": "BRIDGE_TIMEOUT",
                }),
            )
        }
        Ok(Err(_)) => json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            json!({
                "error": format!("myOKR stopped its write bridge before this request finished. {CHECK_BEFORE_RETRY}"),
                "code": "BRIDGE_ABORTED",
            }),
        ),
        Ok(Ok(res)) => {
            if res.ok {
                json_response(
                    StatusCode::OK,
                    json!({
                        "ok": true,
                        "data": res.data.unwrap_or(Value::Null),
                    }),
                )
            } else {
                let status = res
                    .status
                    .and_then(|code| StatusCode::from_u16(code).ok())
                    .unwrap_or(StatusCode::BAD_REQUEST);
                json_response(
                    status,
                    json!({
                        "ok": false,
                        "error": res.error.unwrap_or_else(|| "Bridge operation failed.".into()),
                        "code": res.code.unwrap_or_else(|| "BRIDGE_ERROR".into()),
                    }),
                )
            }
        }
    }
}

/// The next connection. A failed accept, such as when myOKR has no file handle left,
/// must not end a server that Settings still show as running.
pub(crate) async fn accept(listener: &TcpListener) -> (TcpStream, SocketAddr) {
    loop {
        match listener.accept().await {
            Ok(connection) => return connection,
            Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
        }
    }
}

async fn run_accept_loop(
    listener: TcpListener,
    cfg: BridgeRuntimeConfig,
    mut shutdown_rx: oneshot::Receiver<()>,
) {
    let conn_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNS));
    loop {
        tokio::select! {
            _ = &mut shutdown_rx => {
                break;
            }
            (stream, _) = accept(&listener) => {
                let Ok(permit) = conn_sem.clone().try_acquire_owned() else {
                    drop(stream);
                    continue;
                };
                let _ = stream.set_nodelay(true);
                let header_read_timeout = cfg.header_read_timeout;
                let cfg_clone = cfg.clone();
                tauri::async_runtime::spawn(async move {
                    let _permit = permit;
                    let io = TokioIo::new(stream);
                    let service = service_fn(move |req: Request<Incoming>| {
                        let c = cfg_clone.clone();
                        async move { Ok::<_, std::convert::Infallible>(handle_http_request(req, c).await) }
                    });
                    let mut builder = http1::Builder::new();
                    builder
                        .timer(TokioTimer::new())
                        .header_read_timeout(header_read_timeout)
                        .keep_alive(false);
                    let _ = builder.serve_connection(io, service).await;
                });
            }
        }
    }
}

fn status_from_inner(inner: &BridgeInner) -> BridgeStatusDto {
    match &inner.running {
        Some(r) => {
            let delete_enabled = r.auth.lock().unwrap().delete_enabled;
            BridgeStatusDto {
                running: true,
                port: Some(r.port),
                delete_enabled,
                last_request_epoch_ms: inner.last_request_ms.load(Ordering::Relaxed),
                bridge_path: Some(r.bridge_path.to_string_lossy().to_string()),
            }
        }
        None => BridgeStatusDto {
            running: false,
            port: None,
            delete_enabled: false,
            last_request_epoch_ms: inner.last_request_ms.load(Ordering::Relaxed),
            bridge_path: inner
                .last_bridge_path
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
        },
    }
}

#[tauri::command]
pub fn mcp_webview_ready(state: State<'_, Arc<McpBridgeState>>, channel: Channel<BridgeEnvelope>) {
    let inner = state.inner.lock().unwrap();
    *inner.channel.lock().unwrap() = Some(channel);
}

fn resolve_pending_response(state: &McpBridgeState, response: BridgeWebResult) {
    let pending_arc = {
        let inner = state.inner.lock().unwrap();
        inner.pending.clone()
    };
    let entry = pending_arc.lock().unwrap().remove(&response.request_id);
    if let Some(entry) = entry {
        let _ = entry.tx.send(response);
    }
}

#[tauri::command]
pub fn mcp_write_response(state: State<'_, Arc<McpBridgeState>>, response: BridgeWebResult) {
    resolve_pending_response(&state, response);
}

#[tauri::command]
pub fn mcp_read_response(state: State<'_, Arc<McpBridgeState>>, response: BridgeWebResult) {
    resolve_pending_response(&state, response);
}

#[tauri::command]
pub async fn mcp_bridge_start(
    app: AppHandle,
    state: State<'_, Arc<McpBridgeState>>,
    http_state: State<'_, Arc<crate::mcp_http::McpHttpState>>,
) -> Result<BridgeStatusDto, String> {
    crate::mcp_http::open_write_bridge(&http_state, &state, resolve_bridge_path(&app)?).await
}

pub(crate) async fn start_bridge_at(
    bridge_path: PathBuf,
    state: &Arc<McpBridgeState>,
) -> Result<BridgeStatusDto, String> {
    let lock_path = lock_path_for(&bridge_path);

    {
        let inner = state.inner.lock().unwrap();
        if inner.running.is_some() {
            return Ok(status_from_inner(&inner));
        }
    }

    let parent_dir = bridge_path
        .parent()
        .ok_or_else(|| "Invalid bridge runtime path".to_string())?;
    ensure_private_dir(parent_dir)?;
    let lock_file = acquire_exclusive_lock(&lock_path)?;

    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .map_err(|e| format!("Failed to bind local bridge listener: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("Failed to read local bridge port: {e}"))?
        .port();

    let token_bytes = random_bytes::<32>()?;
    let token_hex = bytes_to_hex(&token_bytes);
    let instance_id = bytes_to_hex(&random_bytes::<16>()?);

    let (channel, pending, last_request_ms) = {
        let mut inner = state.inner.lock().unwrap();
        if inner.running.is_some() {
            return Ok(status_from_inner(&inner));
        }
        inner.last_bridge_path = Some(bridge_path.clone());
        inner.last_request_ms.store(0, Ordering::Relaxed);
        (
            inner.channel.clone(),
            inner.pending.clone(),
            inner.last_request_ms.clone(),
        )
    };

    let discovery = DiscoveryFile {
        version: 1,
        port,
        pid: std::process::id(),
        instance_id: instance_id.clone(),
        token: token_hex.clone(),
        delete_enabled: false,
    };
    if let Err(e) = write_discovery_atomic(&bridge_path, &discovery) {
        let _ = fs::remove_file(&lock_path);
        return Err(e);
    }

    let auth = Arc::new(Mutex::new(MutableAuthState {
        token_hex,
        token_bytes,
        delete_enabled: false,
        active: true,
    }));
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();

    let runtime_cfg = BridgeRuntimeConfig {
        port,
        instance_id: instance_id.clone(),
        shared: auth.clone(),
        pending,
        channel,
        rate_limiter: Arc::new(Mutex::new(RateLimiter::new())),
        last_request_ms,
        webview_timeout: Duration::from_millis(WEBVIEW_TIMEOUT_MS),
        header_read_timeout: Duration::from_millis(HEADER_READ_TIMEOUT_MS),
    };

    tauri::async_runtime::spawn(run_accept_loop(listener, runtime_cfg, shutdown_rx));

    let mut inner = state.inner.lock().unwrap();
    inner.app_nap.set_active(true);
    inner.running = Some(RunningBridge {
        port,
        instance_id,
        bridge_path,
        lock_path,
        _lock_file: lock_file,
        shutdown_tx: Some(shutdown_tx),
        auth,
    });
    Ok(status_from_inner(&inner))
}

#[tauri::command]
pub fn mcp_bridge_stop(state: State<'_, Arc<McpBridgeState>>) -> Result<BridgeStatusDto, String> {
    Ok(stop_bridge(&state))
}

pub(crate) fn stop_bridge(state: &McpBridgeState) -> BridgeStatusDto {
    let mut inner = state.inner.lock().unwrap();
    if let Some(mut running) = inner.running.take() {
        revoke_bridge_auth(&running);
        if let Some(tx) = running.shutdown_tx.take() {
            let _ = tx.send(());
        }
        cleanup_discovery_if_owned(&running.bridge_path, &running.lock_path, &running.instance_id);
        drop(running._lock_file);
    }
    inner.app_nap.set_active(false);
    // Cancel any pending requests immediately instead of waiting 15s.
    inner.pending.lock().unwrap().clear();
    status_from_inner(&inner)
}

fn revoke_bridge_auth(running: &RunningBridge) {
    let mut auth = running.auth.lock().unwrap();
    auth.active = false;
    auth.delete_enabled = false;
}

#[tauri::command]
pub fn mcp_bridge_status(state: State<'_, Arc<McpBridgeState>>) -> BridgeStatusDto {
    let inner = state.inner.lock().unwrap();
    status_from_inner(&inner)
}

#[tauri::command]
pub fn mcp_rotate_token(state: State<'_, Arc<McpBridgeState>>) -> Result<BridgeStatusDto, String> {
    rotate_bridge_token(&state)
}

fn rotate_bridge_token(state: &McpBridgeState) -> Result<BridgeStatusDto, String> {
    let inner = state.inner.lock().unwrap();
    let Some(running) = &inner.running else {
        return Err("Local MCP bridge is not running.".into());
    };
    let new_bytes = random_bytes::<32>()?;
    let new_hex = bytes_to_hex(&new_bytes);
    let mut auth = running.auth.lock().unwrap();
    let delete_enabled = auth.delete_enabled;
    let discovery = DiscoveryFile {
        version: 1,
        port: running.port,
        pid: std::process::id(),
        instance_id: running.instance_id.clone(),
        token: new_hex.clone(),
        delete_enabled,
    };
    write_discovery_atomic(&running.bridge_path, &discovery)?;
    auth.token_bytes = new_bytes;
    auth.token_hex = new_hex;
    drop(auth);
    Ok(status_from_inner(&inner))
}

#[tauri::command]
pub fn mcp_set_delete_enabled(
    state: State<'_, Arc<McpBridgeState>>,
    enabled: bool,
) -> Result<BridgeStatusDto, String> {
    apply_delete_enabled(&state, enabled)
}

#[cfg(test)]
fn status_for_state(state: &McpBridgeState) -> BridgeStatusDto {
    let inner = state.inner.lock().unwrap();
    status_from_inner(&inner)
}

pub(crate) fn apply_delete_enabled(
    state: &McpBridgeState,
    enabled: bool,
) -> Result<BridgeStatusDto, String> {
    let inner = state.inner.lock().unwrap();
    let Some(running) = &inner.running else {
        if enabled {
            return Err("Local MCP bridge is not running.".into());
        }
        return Ok(status_from_inner(&inner));
    };

    let mut auth = running.auth.lock().unwrap();
    if auth.delete_enabled != enabled {
        let discovery = DiscoveryFile {
            version: 1,
            port: running.port,
            pid: std::process::id(),
            instance_id: running.instance_id.clone(),
            token: auth.token_hex.clone(),
            delete_enabled: enabled,
        };
        write_discovery_atomic(&running.bridge_path, &discovery)?;
        auth.delete_enabled = enabled;
    }
    drop(auth);
    Ok(status_from_inner(&inner))
}

pub fn shutdown_sync(app: &AppHandle) {
    if let Some(state) = app.try_state::<Arc<McpBridgeState>>() {
        let mut inner = state.inner.lock().unwrap();
        if let Some(mut running) = inner.running.take() {
            revoke_bridge_auth(&running);
            if let Some(tx) = running.shutdown_tx.take() {
                let _ = tx.send(());
            }
            cleanup_discovery_if_owned(&running.bridge_path, &running.lock_path, &running.instance_id);
            drop(running._lock_file);
        }
        inner.app_nap.set_active(false);
        inner.pending.lock().unwrap().clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use http_body_util::BodyExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn test_cfg(port: u16, delete_enabled: bool) -> (BridgeRuntimeConfig, [u8; 32], String) {
        let token_bytes = [0x42u8; 32];
        let token_hex = bytes_to_hex(&token_bytes);
        let cfg = BridgeRuntimeConfig {
            port,
            instance_id: "inst-test-123".into(),
            shared: Arc::new(Mutex::new(MutableAuthState {
                token_hex: token_hex.clone(),
                token_bytes,
                delete_enabled,
                active: true,
            })),
            pending: Arc::new(Mutex::new(HashMap::new())),
            channel: Arc::new(Mutex::new(None)),
            rate_limiter: Arc::new(Mutex::new(RateLimiter::new())),
            last_request_ms: Arc::new(AtomicU64::new(0)),
            webview_timeout: Duration::from_millis(WEBVIEW_TIMEOUT_MS),
            header_read_timeout: Duration::from_millis(HEADER_READ_TIMEOUT_MS),
        };
        (cfg, token_bytes, token_hex)
    }

    async fn send_raw_req(
        cfg: BridgeRuntimeConfig,
        req: Request<Full<Bytes>>,
    ) -> (StatusCode, Value) {
        let res = handle_http_request(req, cfg).await;
        let status = res.status();
        let body = res.into_body().collect().await.unwrap().to_bytes();
        let json: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
        (status, json)
    }

    #[tokio::test]
    async fn rejects_origin_referer_and_sec_fetch_headers() {
        let (cfg, _, token) = test_cfg(54321, false);

        for (hdr, val) in [
            ("Origin", "null"),
            ("Origin", "https://evil.example"),
            ("Referer", "https://evil.example/page"),
            ("Sec-Fetch-Site", "cross-site"),
        ] {
            let req = Request::builder()
                .method(Method::POST)
                .uri("/v1/write")
                .header("Host", "127.0.0.1:54321")
                .header("Content-Type", "application/json")
                .header("Authorization", format!("Bearer {token}"))
                .header(hdr, val)
                .body(Full::new(Bytes::from_static(br#"{"op":"plan_create_task","params":{}}"#)))
                .unwrap();
            let (status, _) = send_raw_req(cfg.clone(), req).await;
            assert_eq!(status, StatusCode::FORBIDDEN, "header {hdr}: {val} must be 403");
        }
    }

    #[tokio::test]
    async fn enforces_single_exact_host_and_rejects_transfer_encoding() {
        let (cfg, _, token) = test_cfg(54321, false);

        let bad_host = Request::builder()
            .method(Method::GET)
            .uri("/v1/hello?nonce=0123456789abcdef0123456789abcdef")
            .header("Host", "localhost:54321")
            .body(Full::new(Bytes::new()))
            .unwrap();
        assert_eq!(send_raw_req(cfg.clone(), bad_host).await.0, StatusCode::FORBIDDEN);

        let dup_host = Request::builder()
            .method(Method::GET)
            .uri("/v1/hello?nonce=0123456789abcdef0123456789abcdef")
            .header("Host", "127.0.0.1:54321")
            .header("Host", "evil.local")
            .body(Full::new(Bytes::new()))
            .unwrap();
        assert_eq!(send_raw_req(cfg.clone(), dup_host).await.0, StatusCode::FORBIDDEN);

        let chunked = Request::builder()
            .method(Method::POST)
            .uri("/v1/write")
            .header("Host", "127.0.0.1:54321")
            .header("Transfer-Encoding", "chunked")
            .header("Authorization", format!("Bearer {token}"))
            .body(Full::new(Bytes::new()))
            .unwrap();
        assert_eq!(send_raw_req(cfg, chunked).await.0, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn hello_hmac_proves_token_possession_and_unauthorized_does_not_burn_rate_limit() {
        let (cfg, token_bytes, token_hex) = test_cfg(54321, false);
        let nonce = "00112233445566778899aabbccddeeff";
        let hello_req = Request::builder()
            .method(Method::GET)
            .uri(format!("/v1/hello?nonce={nonce}"))
            .header("Host", "127.0.0.1:54321")
            .body(Full::new(Bytes::new()))
            .unwrap();
        let (status, body) = send_raw_req(cfg.clone(), hello_req).await;
        assert_eq!(status, StatusCode::OK);
        let expected_mac = bytes_to_hex(&hmac_sha256(
            &token_bytes,
            format!("myokr-hello:inst-test-123:{nonce}").as_bytes(),
        ));
        assert_eq!(body["hmac"], expected_mac);

        // 40 unauthenticated requests must return 401 and NOT exhaust the 30/min rate limit.
        for _ in 0..40 {
            let req = Request::builder()
                .method(Method::POST)
                .uri("/v1/write")
                .header("Host", "127.0.0.1:54321")
                .header("Content-Type", "application/json")
                .header("Authorization", "Bearer deadbeef")
                .body(Full::new(Bytes::from_static(br#"{"op":"plan_create_task","params":{}}"#)))
                .unwrap();
            let (st, _) = send_raw_req(cfg.clone(), req).await;
            assert_eq!(st, StatusCode::UNAUTHORIZED);
        }

        // Now an authenticated request still gets through to WebView readiness check (503, not 429).
        let authed = Request::builder()
            .method(Method::POST)
            .uri("/v1/write")
            .header("Host", "127.0.0.1:54321")
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {token_hex}"))
            .body(Full::new(Bytes::from_static(br#"{"op":"plan_create_task","params":{}}"#)))
            .unwrap();
        let (st, _) = send_raw_req(cfg, authed).await;
        assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    }

    #[tokio::test]
    async fn delete_toggle_and_rate_limiter_enforced_post_auth() {
        let (cfg, _, token_hex) = test_cfg(54321, false);

        // Delete disabled -> 403
        let del_req = Request::builder()
            .method(Method::POST)
            .uri("/v1/write")
            .header("Host", "127.0.0.1:54321")
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {token_hex}"))
            .body(Full::new(Bytes::from_static(br#"{"op":"plan_delete_task","params":{"taskId":"t1","confirm":true}}"#)))
            .unwrap();
        assert_eq!(send_raw_req(cfg.clone(), del_req).await.0, StatusCode::FORBIDDEN);

        // 10 creates allowed; 11th create in burst -> 429
        for i in 0..10 {
            let create_req = Request::builder()
                .method(Method::POST)
                .uri("/v1/write")
                .header("Host", "127.0.0.1:54321")
                .header("Content-Type", "application/json")
                .header("Authorization", format!("Bearer {token_hex}"))
                .body(Full::new(Bytes::from_static(br#"{"op":"plan_create_task","params":{}}"#)))
                .unwrap();
            let (st, _) = send_raw_req(cfg.clone(), create_req).await;
            assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "create #{i} should pass rate limit");
        }
        let burst_over = Request::builder()
            .method(Method::POST)
            .uri("/v1/write")
            .header("Host", "127.0.0.1:54321")
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {token_hex}"))
            .body(Full::new(Bytes::from_static(br#"{"op":"plan_create_task","params":{}}"#)))
            .unwrap();
        assert_eq!(send_raw_req(cfg, burst_over).await.0, StatusCode::TOO_MANY_REQUESTS);
    }

    #[tokio::test]
    async fn rejects_oversize_body_over_real_tcp_socket() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (cfg, _, token_hex) = test_cfg(port, true);
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        tokio::spawn(run_accept_loop(listener, cfg, shutdown_rx));

        let big = vec![b'a'; MAX_BODY_BYTES + 1024];
        let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let header = format!(
            "POST /v1/write HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nAuthorization: Bearer {token_hex}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            big.len()
        );
        tcp.write_all(header.as_bytes()).await.unwrap();
        let _ = tcp.write_all(&big).await;
        let mut resp = String::new();
        let _ = tcp.read_to_string(&mut resp).await;
        assert!(resp.starts_with("HTTP/1.1 413"), "expected 413, got: {resp}");

        let _ = shutdown_tx.send(());
    }

    #[test]
    fn atomic_discovery_file_uses_0600_and_cleanup_checks_instance_ownership() {
        let dir = std::env::temp_dir().join(format!("myokr-bridge-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join("mcp-bridge.json");
        let lock = lock_path_for(&path);
        let discovery = DiscoveryFile {
            version: 1,
            port: 44444,
            pid: std::process::id(),
            instance_id: "owned-inst".into(),
            token: "secret".into(),
            delete_enabled: false,
        };
        write_discovery_atomic(&path, &discovery).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Wrong instanceId must NOT delete another instance's discovery file.
        cleanup_discovery_if_owned(&path, &lock, "other-inst");
        assert!(path.exists());

        cleanup_discovery_if_owned(&path, &lock, "owned-inst");
        assert!(!path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn channel_forward_wraps_ok_data_sets_deadline_margin_and_reports_ambiguous_timeout() {
        let (cfg, _, token_hex) = test_cfg(54321, false);
        let captured_envelope: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
        let cap_clone = captured_envelope.clone();
        let pending_clone = cfg.pending.clone();
        let reply_immediately = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let reply_flag = reply_immediately.clone();

        let channel = Channel::new(move |body| {
            let text = match body {
                tauri::ipc::InvokeResponseBody::Json(s) => s,
                tauri::ipc::InvokeResponseBody::Raw(b) => String::from_utf8_lossy(&b).to_string(),
            };
            let env: Value = serde_json::from_str(&text).unwrap();
            *cap_clone.lock().unwrap() = Some(env.clone());
            if reply_flag.load(std::sync::atomic::Ordering::SeqCst) {
                let req_id = env["requestId"].as_str().unwrap().to_string();
                if let Some(pending) = pending_clone.lock().unwrap().remove(&req_id) {
                    let _ = pending.tx.send(BridgeWebResult {
                        request_id: req_id,
                        ok: true,
                        status: Some(200),
                        data: Some(json!({ "task": { "id": "t-1", "title": "Wire check" } })),
                        error: None,
                        code: None,
                    });
                }
            }
            Ok(())
        });
        *cfg.channel.lock().unwrap() = Some(channel);

        let before_ms = now_epoch_ms();
        let req = Request::builder()
            .method(Method::POST)
            .uri("/v1/write")
            .header("Host", "127.0.0.1:54321")
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {token_hex}"))
            .body(Full::new(Bytes::from_static(
                br#"{"op":"plan_create_task","params":{"title":"Wire check"}}"#,
            )))
            .unwrap();
        let (status, body) = send_raw_req(cfg.clone(), req).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["ok"], true);
        assert_eq!(body["data"]["task"]["id"], "t-1");

        // Deadline sent to WebView must leave headroom below Rust's 15s HTTP wait timeout.
        let env = captured_envelope.lock().unwrap().clone().unwrap();
        assert_eq!(env["deleteEnabled"], false, "WebView must receive the bridge's delete authority");
        let dl = env["deadlineEpochMs"].as_u64().unwrap();
        let budget = dl.saturating_sub(before_ms);
        assert!(
            budget <= 13_000 && budget >= 10_000,
            "expected ~12s deadline budget below 15s HTTP wait, got {budget}ms"
        );

        // Second request without replying on the Channel: force timeout and inspect HTTP 504 response body.
        reply_immediately.store(false, std::sync::atomic::Ordering::SeqCst);
        let timeout_cfg = {
            let mut c = cfg.clone();
            c.webview_timeout = Duration::from_millis(30);
            c
        };
        let timeout_req = Request::builder()
            .method(Method::POST)
            .uri("/v1/write")
            .header("Host", "127.0.0.1:54321")
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {token_hex}"))
            .body(Full::new(Bytes::from_static(
                br#"{"op":"plan_create_task","params":{"title":"Slow timed out"}}"#,
            )))
            .unwrap();
        let (timeout_status, timeout_body) = send_raw_req(timeout_cfg, timeout_req).await;
        assert_eq!(timeout_status, StatusCode::GATEWAY_TIMEOUT);
        assert_eq!(timeout_body["code"], "BRIDGE_TIMEOUT");
        let err_msg = timeout_body["error"].as_str().unwrap();
        assert!(
            !err_msg.contains("cancelled before mutation"),
            "timeout message must not falsely claim cancellation before mutation: {err_msg}"
        );
        assert!(err_msg.contains("re-read") || err_msg.contains("unknown"));
    }

    #[tokio::test]
    async fn destructive_sub_ops_enforce_delete_toggle() {
        let (cfg, _, token_hex) = test_cfg(54321, false);

        for (label, payload) in [
            (
                "todoOps.removeIds",
                r#"{"op":"plan_update_task","params":{"taskId":"t-1","todoOps":{"removeIds":["td-1"]},"confirm":true}}"#,
            ),
            (
                "commentOps.removeIds",
                r#"{"op":"plan_update_task","params":{"taskId":"t-1","commentOps":{"removeIds":["cm-1"]},"confirm":true}}"#,
            ),
            (
                "focus_update_day_plan reset_auto",
                r#"{"op":"focus_update_day_plan","params":{"action":"reset_auto","confirm":true}}"#,
            ),
            (
                "focus_update_day_plan reset=true",
                r#"{"op":"focus_update_day_plan","params":{"reset":true,"confirm":true}}"#,
            ),
            (
                "focus_update_day_plan set_plan empty taskIds",
                r#"{"op":"focus_update_day_plan","params":{"action":"set_plan","taskIds":[]}}"#,
            ),
            (
                "focus_update_day_plan implicit set_plan empty taskIds",
                r#"{"op":"focus_update_day_plan","params":{"taskIds":[]}}"#,
            ),
        ] {
            let req = Request::builder()
                .method(Method::POST)
                .uri("/v1/write")
                .header("Host", "127.0.0.1:54321")
                .header("Content-Type", "application/json")
                .header("Authorization", format!("Bearer {token_hex}"))
                .body(Full::new(Bytes::from(payload)))
                .unwrap();
            let (st, body) = send_raw_req(cfg.clone(), req).await;
            assert_eq!(st, StatusCode::FORBIDDEN, "{label} must return 403 DELETE_DISABLED when delete toggle is off");
            assert_eq!(body["code"], "DELETE_DISABLED", "{label} must report DELETE_DISABLED");
        }

        // Non-destructive todo add is NOT blocked by delete gate (reaches 503 WEBVIEW_NOT_READY).
        let safe_req = Request::builder()
            .method(Method::POST)
            .uri("/v1/write")
            .header("Host", "127.0.0.1:54321")
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {token_hex}"))
            .body(Full::new(Bytes::from_static(
                br#"{"op":"plan_update_task","params":{"taskId":"t-1","todoOps":{"add":[{"text":"Keep"}]}}}"#,
            )))
            .unwrap();
        let (safe_st, _) = send_raw_req(cfg, safe_req).await;
        assert_eq!(safe_st, StatusCode::SERVICE_UNAVAILABLE);
    }

    fn runtime_test_root(label: &str) -> PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let root = std::env::temp_dir().join(format!(
            "myokr-runtime-info-{label}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed),
        ));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        root
    }

    #[test]
    fn runtime_info_describes_the_bundled_sidecar_and_exact_data_file() {
        let root = runtime_test_root("available");
        let exe_dir = root.join("target").join("debug");
        let exe = exe_dir.join("deps").join("myokr-test");
        let data_dir = root.join("appdata");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::create_dir_all(&data_dir).unwrap();
        let sidecar = sidecar_path_for(&exe);
        fs::write(&sidecar, b"fake-sidecar").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&sidecar, fs::Permissions::from_mode(0o755)).unwrap();
        }

        let release = Path::new("/home/me/com.trongdth.myokr.bridge/mcp-http.json");
        let info = runtime_info_for(&exe, &data_dir, release, release);
        assert!(info.available, "a runnable sibling sidecar must be available");
        assert!(!info.platform.is_empty());
        assert_eq!(info.unavailable_reason, None);
        assert_eq!(info.server_path, sidecar.to_string_lossy());
        assert_eq!(info.data_path, data_dir.join("myokr-data.automerge").to_string_lossy());
        let launch = info
            .launch
            .as_ref()
            .expect("available runtime must have a launch spec");
        assert_eq!(launch.command, sidecar.to_string_lossy());
        assert!(launch.args.is_empty());
        assert!(launch.env.is_empty(), "a release config needs nothing but the command");

        let json = serde_json::to_value(&info).unwrap();
        assert!(json.get("token").is_none());
        assert!(json.to_string().find("token").is_none(), "DTO must not serialize a token field");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn runtime_info_reports_a_missing_sidecar_without_a_broken_launch_spec() {
        let root = runtime_test_root("missing");
        let exe = root.join("target").join("debug").join("myokr");
        let data_dir = root.join("appdata");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();

        let info = runtime_info_for(&exe, &data_dir, &exe, &exe);
        assert!(!info.available);
        assert_eq!(info.unavailable_reason.as_deref(), Some("server_missing"));
        assert!(info.launch.is_none());
        assert_eq!(info.server_path, sidecar_path_for(&exe).to_string_lossy());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn delete_cannot_be_armed_until_the_bridge_is_running() {
        let state = McpBridgeState::default();
        let err = apply_delete_enabled(&state, true).unwrap_err();
        assert!(err.contains("not running"), "unexpected error: {err}");
        let status = status_for_state(&state);
        assert!(!status.running);
        assert!(!status.delete_enabled);

        let status = apply_delete_enabled(&state, false).unwrap();
        assert!(!status.delete_enabled);
    }

    fn state_with_fake_running_bridge(delete_enabled: bool) -> (McpBridgeState, PathBuf) {
        let root = runtime_test_root("stop-delete");
        let bridge_path = root.join("mcp-bridge.json");
        let lock_path = lock_path_for(&bridge_path);
        let _lock_file = File::create(&lock_path).unwrap();
        let auth = Arc::new(Mutex::new(MutableAuthState {
            token_hex: "11".repeat(32),
            token_bytes: [0x11; 32],
            delete_enabled,
            active: true,
        }));
        let state = McpBridgeState::default();
        {
            let mut inner = state.inner.lock().unwrap();
            inner.running = Some(RunningBridge {
                port: 45900,
                instance_id: "test-instance".into(),
                bridge_path: bridge_path.clone(),
                lock_path,
                _lock_file,
                shutdown_tx: None,
                auth,
            });
            inner.last_bridge_path = Some(bridge_path);
        }
        (state, root)
    }

    fn cfg_from_running_state(state: &McpBridgeState) -> BridgeRuntimeConfig {
        let inner = state.inner.lock().unwrap();
        let running = inner.running.as_ref().expect("fake bridge must be running");
        BridgeRuntimeConfig {
            port: running.port,
            instance_id: running.instance_id.clone(),
            shared: running.auth.clone(),
            pending: inner.pending.clone(),
            channel: inner.channel.clone(),
            rate_limiter: Arc::new(Mutex::new(RateLimiter::new())),
            last_request_ms: inner.last_request_ms.clone(),
            webview_timeout: Duration::from_millis(WEBVIEW_TIMEOUT_MS),
            header_read_timeout: Duration::from_millis(HEADER_READ_TIMEOUT_MS),
        }
    }

    #[test]
    fn stopping_the_bridge_drops_delete_access() {
        let (state, root) = state_with_fake_running_bridge(true);
        let status = status_for_state(&state);
        assert!(status.running);
        assert!(status.delete_enabled);

        let stopped = stop_bridge(&state);
        assert!(!stopped.running);
        assert!(!stopped.delete_enabled);
        assert_eq!(status_for_state(&state).delete_enabled, false);

        drop(state);
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn stopping_the_bridge_rejects_new_requests_on_existing_connections() {
        let (state, root) = state_with_fake_running_bridge(true);
        let (shared, pending) = {
            let inner = state.inner.lock().unwrap();
            let running = inner.running.as_ref().expect("fake bridge must be running");
            (running.auth.clone(), inner.pending.clone())
        };
        let delivered = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let delivered_by_channel = delivered.clone();
        let pending_by_channel = pending.clone();
        let channel = Channel::new(move |body| {
            delivered_by_channel.fetch_add(1, Ordering::Relaxed);
            let text = match body {
                tauri::ipc::InvokeResponseBody::Json(s) => s,
                tauri::ipc::InvokeResponseBody::Raw(b) => String::from_utf8_lossy(&b).to_string(),
            };
            let envelope: Value = serde_json::from_str(&text).unwrap();
            if let Some(request) = pending_by_channel
                .lock()
                .unwrap()
                .remove(envelope["requestId"].as_str().unwrap())
            {
                let _ = request.tx.send(BridgeWebResult {
                    request_id: envelope["requestId"].as_str().unwrap().to_string(),
                    ok: true,
                    status: Some(200),
                    data: Some(json!({})),
                    error: None,
                    code: None,
                });
            }
            Ok(())
        });
        let cfg = BridgeRuntimeConfig {
            port: 45900,
            instance_id: "test-instance".into(),
            shared,
            pending,
            channel: Arc::new(Mutex::new(Some(channel))),
            rate_limiter: Arc::new(Mutex::new(RateLimiter::new())),
            last_request_ms: Arc::new(AtomicU64::new(0)),
            webview_timeout: Duration::from_millis(WEBVIEW_TIMEOUT_MS),
            header_read_timeout: Duration::from_millis(HEADER_READ_TIMEOUT_MS),
        };
        let token = "11".repeat(32);

        let stopped = stop_bridge(&state);
        assert!(!stopped.running);

        for (op, params) in [
            ("plan_create_task", r#"{"title":"after stop"}"#),
            ("plan_delete_task", r#"{"taskId":"t1","confirm":true}"#),
        ] {
            let body = format!(r#"{{"op":"{op}","params":{params}}}"#);
            let req = Request::builder()
                .method(Method::POST)
                .uri("/v1/write")
                .header("Host", "127.0.0.1:45900")
                .header("Content-Type", "application/json")
                .header("Authorization", format!("Bearer {token}"))
                .body(Full::new(Bytes::from(body)))
                .unwrap();
            let (status, _) = send_raw_req(cfg.clone(), req).await;
            assert_eq!(
                status,
                StatusCode::SERVICE_UNAVAILABLE,
                "a request sent after stop must not be forwarded ({op})"
            );
        }
        assert_eq!(
            delivered.load(Ordering::Relaxed),
            0,
            "no post-stop request may reach the WebView"
        );

        drop(state);
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn stopping_the_bridge_rejects_a_delete_on_an_accepted_loopback_connection() {
        let (state, root) = state_with_fake_running_bridge(true);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (shutdown_tx, shutdown_rx) = oneshot::channel();
        let (shared, pending, channel_setup) = {
            let mut inner = state.inner.lock().unwrap();
            let running = inner.running.as_mut().expect("fake bridge must be running");
            running.port = port;
            running.shutdown_tx = Some(shutdown_tx);
            (running.auth.clone(), inner.pending.clone(), inner.channel.clone())
        };
        let delivered = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let delivered_by_channel = delivered.clone();
        let pending_by_channel = pending.clone();
        let channel = Channel::new(move |body| {
            delivered_by_channel.fetch_add(1, Ordering::Relaxed);
            let text = match body {
                tauri::ipc::InvokeResponseBody::Json(s) => s,
                tauri::ipc::InvokeResponseBody::Raw(b) => String::from_utf8_lossy(&b).to_string(),
            };
            let envelope: Value = serde_json::from_str(&text).unwrap();
            if let Some(request) = pending_by_channel
                .lock()
                .unwrap()
                .remove(envelope["requestId"].as_str().unwrap())
            {
                let _ = request.tx.send(BridgeWebResult {
                    request_id: envelope["requestId"].as_str().unwrap().to_string(),
                    ok: true,
                    status: Some(200),
                    data: Some(json!({})),
                    error: None,
                    code: None,
                });
            }
            Ok(())
        });
        *channel_setup.lock().unwrap() = Some(channel.clone());
        let cfg = BridgeRuntimeConfig {
            port,
            instance_id: "test-instance".into(),
            shared,
            pending,
            channel: Arc::new(Mutex::new(Some(channel))),
            rate_limiter: Arc::new(Mutex::new(RateLimiter::new())),
            last_request_ms: Arc::new(AtomicU64::new(0)),
            webview_timeout: Duration::from_millis(WEBVIEW_TIMEOUT_MS),
            header_read_timeout: Duration::from_secs(5),
        };
        tokio::spawn(run_accept_loop(listener, cfg, shutdown_rx));

        let mut tcp = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        let stopped = stop_bridge(&state);
        assert!(!stopped.running);

        let body = r#"{"op":"plan_delete_task","params":{"taskId":"t1","confirm":true}}"#;
        let request = format!(
            "POST /v1/write HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Type: application/json\r\nAuthorization: Bearer {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            "11".repeat(32),
            body.len(),
            body,
        );
        tcp.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        let _ = tcp.read_to_string(&mut response).await;
        assert!(
            response.starts_with("HTTP/1.1 503"),
            "the accepted connection must be revoked: {response}"
        );
        assert!(
            response.contains("BRIDGE_STOPPED"),
            "expected BRIDGE_STOPPED response: {response}"
        );
        assert_eq!(
            delivered.load(Ordering::Relaxed),
            0,
            "the revoked connection must not reach the WebView"
        );

        drop(state);
        let _ = fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn failed_token_rotation_keeps_the_old_token_usable() {
        let (state, root) = state_with_fake_running_bridge(true);
        let bridge_path = {
            let inner = state.inner.lock().unwrap();
            inner
                .running
                .as_ref()
                .expect("fake bridge must be running")
                .bridge_path
                .clone()
        };
        let old_token = "11".repeat(32);
        write_discovery_atomic(
            &bridge_path,
            &DiscoveryFile {
                version: 1,
                port: 45900,
                pid: std::process::id(),
                instance_id: "test-instance".into(),
                token: old_token.clone(),
                delete_enabled: true,
            },
        )
        .unwrap();
        fs::remove_file(&bridge_path).unwrap();
        fs::create_dir(&bridge_path).unwrap();

        let err = rotate_bridge_token(&state).unwrap_err();
        assert!(
            err.contains("install runtime file"),
            "expected the discovery rename to fail, got: {err}"
        );

        let body = r#"{"op":"plan_create_task","params":{"title":"still usable"}}"#;
        let req = Request::builder()
            .method(Method::POST)
            .uri("/v1/write")
            .header("Host", "127.0.0.1:45900")
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {old_token}"))
            .body(Full::new(Bytes::from(body)))
            .unwrap();
        let (status, response) = send_raw_req(cfg_from_running_state(&state), req).await;
        assert_ne!(
            status,
            StatusCode::UNAUTHORIZED,
            "a failed rotation must not invalidate the old token: {response}"
        );

        fs::remove_dir(&bridge_path).unwrap();
        rotate_bridge_token(&state).unwrap();
        let discovery: Value = serde_json::from_slice(&fs::read(&bridge_path).unwrap()).unwrap();
        let new_token = discovery["token"].as_str().unwrap().to_string();
        assert_ne!(new_token, old_token, "a successful rotation must persist a new token");
        assert_eq!(new_token.len(), 64);

        let old_token_req = Request::builder()
            .method(Method::POST)
            .uri("/v1/write")
            .header("Host", "127.0.0.1:45900")
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {old_token}"))
            .body(Full::new(Bytes::from(body)))
            .unwrap();
        let (old_status, _) =
            send_raw_req(cfg_from_running_state(&state), old_token_req).await;
        assert_eq!(old_status, StatusCode::UNAUTHORIZED);

        let new_token_req = Request::builder()
            .method(Method::POST)
            .uri("/v1/write")
            .header("Host", "127.0.0.1:45900")
            .header("Content-Type", "application/json")
            .header("Authorization", format!("Bearer {new_token}"))
            .body(Full::new(Bytes::from(body)))
            .unwrap();
        let (new_status, _) =
            send_raw_req(cfg_from_running_state(&state), new_token_req).await;
        assert_eq!(new_status, StatusCode::SERVICE_UNAVAILABLE);

        drop(state);
        let _ = fs::remove_dir_all(&root);
    }
}
