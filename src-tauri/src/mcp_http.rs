use std::collections::{HashMap, VecDeque};
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use http::request::Parts;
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

use crate::mcp_bridge::{
    self, bytes_to_hex, constant_time_eq_32, extract_nonce_from_query,
    has_framing_smuggling_headers, hmac_sha256, is_bridge_delete_enabled, now_epoch_ms,
    random_bytes, requires_delete_permission, write_private_json_atomic, McpBridgeState,
    BODY_READ_TIMEOUT_MS, CHECK_BEFORE_RETRY, HEADER_READ_TIMEOUT_MS,
};

pub const DEFAULT_MCP_HTTP_PORT: u16 = 47821;
const MIN_PORT: u16 = 1024;
const MAX_BODY_BYTES: usize = 262_144; // 256 KB
const MAX_UPSTREAM_BODY_BYTES: usize = 4 * 1024 * 1024; // 4 MiB
const WEBVIEW_DEADLINE_MS: u64 = 12_000;
const WEBVIEW_TIMEOUT_MS: u64 = 15_000;
// Otherwise a write could start after its client was told that it timed out.
const _: () = assert!(WEBVIEW_DEADLINE_MS < WEBVIEW_TIMEOUT_MS);
const MAX_CONCURRENT_CONNS: usize = 32;
const RATE_WINDOW_SECS: u64 = 60;
const MAX_HTTP_CALLS_PER_MIN: usize = 120;
const MAX_BATCH_CALLS: usize = 100; // the MCP SDK's own limit
const HTTP_TOKEN_KEYCHAIN_KEY: &str = "mcp_http_token";
pub(crate) const HTTP_DISCOVERY_FILENAME: &str = "mcp-http.json";
const HELLO_PATH: &str = "/v1/hello";

/// Complete allowlist of read-only MCP tools (must match mcp-server/src/tools/*).
/// Any `tools/call` name NOT in this list is treated as a write/mutation tool
/// (default-deny when `allow_write` is false).
pub(crate) const READ_TOOLS: &[&str] = &[
    "focus_get_day_plan",
    "focus_list_habits",
    "plan_list_tasks",
    "plan_get_task",
    "plan_list_cycles",
    "plan_list_objectives",
    "analytics_get_focus_summary",
    "analytics_get_cycle_pace",
    "analytics_list_weekly_reviews",
    "analytics_get_week_review_context",
];

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHttpStatusDto {
    pub running: bool,
    pub port: u16,
    pub allow_read: bool,
    pub allow_write: bool,
    pub allow_url_token: bool,
    pub token_configured: bool,
    pub token_persisted: bool,
    pub last_request_epoch_ms: u64,
    pub sidecar_available: bool,
    pub server_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHttpTestResultDto {
    pub ok: bool,
    pub tool_count: Option<usize>,
    pub latency_ms: u64,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHttpWebEnvelope {
    pub request_id: String,
    pub deadline_epoch_ms: u64,
    pub body: String,
    pub accept: String,
    pub protocol_version: Option<String>,
    /// While off, the WebView answers writes with a receipt instead of the item.
    pub read_enabled: bool,
    pub delete_enabled: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpHttpWebResponse {
    pub request_id: String,
    pub status: u16,
    pub content_type: String,
    pub body: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct HttpDiscoveryFile {
    version: u32,
    port: u16,
    pid: u32,
    token: String,
}

struct HttpRateLimiter {
    calls: VecDeque<Instant>,
}

impl HttpRateLimiter {
    fn new() -> Self {
        Self {
            calls: VecDeque::new(),
        }
    }

    /// Records `count` calls, or none of them and the seconds until the whole request,
    /// which makes `total` calls, fits.
    fn check_and_record(&mut self, now: Instant, count: usize, total: usize) -> Result<(), u64> {
        let cutoff = now
            .checked_sub(Duration::from_secs(RATE_WINDOW_SECS))
            .unwrap_or(now);
        while matches!(self.calls.front(), Some(&t) if t < cutoff) {
            self.calls.pop_front();
        }
        if self.calls.len() + count > MAX_HTTP_CALLS_PER_MIN {
            let excess = self.calls.len() + total - MAX_HTTP_CALLS_PER_MIN;
            let retry = self
                .calls
                .get(excess - 1)
                .map(|&must_expire| {
                    let elapsed = now.saturating_duration_since(must_expire).as_secs();
                    RATE_WINDOW_SECS.saturating_sub(elapsed).max(1)
                })
                .unwrap_or(RATE_WINDOW_SECS);
            return Err(retry);
        }
        self.calls.extend(std::iter::repeat(now).take(count));
        Ok(())
    }
}

struct HttpAuthAndPerms {
    active: bool,
    token_hex: String,
    token_persisted: bool,
    allow_read: bool,
    allow_write: bool,
    allow_url_token: bool,
}

#[derive(Clone)]
enum DeleteAuthority {
    Bridge(Arc<McpBridgeState>),
    #[cfg(test)]
    Fixed(Arc<AtomicBool>),
}

impl DeleteAuthority {
    fn is_enabled(&self) -> bool {
        match self {
            DeleteAuthority::Bridge(state) => is_bridge_delete_enabled(state),
            #[cfg(test)]
            DeleteAuthority::Fixed(flag) => flag.load(Ordering::Relaxed),
        }
    }
}

/// Who waits for the WebView's answer, by request id.
type PendingRequests = Mutex<HashMap<String, oneshot::Sender<McpHttpWebResponse>>>;

#[derive(Clone)]
enum HttpDispatcher {
    WebView {
        channel: Arc<Mutex<Option<Channel<McpHttpWebEnvelope>>>>,
        pending: Arc<PendingRequests>,
    },
    #[cfg(test)]
    TestFn(Arc<dyn Fn(McpHttpWebEnvelope) -> McpHttpWebResponse + Send + Sync>),
}

struct RunningHttpServer {
    port: u16,
    started_bridge: bool,
    discovery_path: PathBuf,
    shutdown_tx: Option<oneshot::Sender<()>>,
    auth: Arc<Mutex<HttpAuthAndPerms>>,
}

struct HttpInner {
    port_pref: u16,
    allow_read_pref: bool,
    allow_write_pref: bool,
    allow_url_token_pref: bool,
    token_hex: Option<String>,
    token_persisted: bool,
    last_request_ms: Arc<AtomicU64>,
    server_error: Option<String>,
    running: Option<RunningHttpServer>,
    /// Ends once the last server has let go of its port.
    accept_loop: Option<tauri::async_runtime::JoinHandle<()>>,
}

pub struct McpHttpState {
    /// A start can wait for the user to unlock the keychain. Whatever else needs the token
    /// or changes a running server, such as a reloaded WebView starting it again, waits
    /// for its turn.
    turn: tokio::sync::Mutex<()>,
    token_store: Box<dyn TokenStore>,
    inner: Mutex<HttpInner>,
    channel: Arc<Mutex<Option<Channel<McpHttpWebEnvelope>>>>,
    pending: Arc<PendingRequests>,
    app_nap: mcp_bridge::app_nap::Controller,
}

impl Default for McpHttpState {
    fn default() -> Self {
        Self::with_token_store(Box::new(Keychain))
    }
}

impl McpHttpState {
    fn with_token_store(token_store: Box<dyn TokenStore>) -> Self {
        Self {
            turn: tokio::sync::Mutex::new(()),
            token_store,
            inner: Mutex::new(HttpInner {
                port_pref: DEFAULT_MCP_HTTP_PORT,
                allow_read_pref: true,
                allow_write_pref: false,
                allow_url_token_pref: false,
                token_hex: None,
                token_persisted: false,
                last_request_ms: Arc::new(AtomicU64::new(0)),
                server_error: None,
                running: None,
                accept_loop: None,
            }),
            channel: Arc::new(Mutex::new(None)),
            pending: Arc::new(Mutex::new(HashMap::new())),
            app_nap: mcp_bridge::app_nap::Controller::new(),
        }
    }
}

fn validate_port(port: u16) -> Result<u16, String> {
    if port < MIN_PORT {
        return Err(format!("Port must be between {MIN_PORT} and 65535."));
    }
    Ok(port)
}

/// Where the access token outlives the app. The OS keychain, except in tests.
trait TokenStore: Send + Sync {
    /// `Ok(None)` only if no token was ever saved.
    fn load(&self) -> Result<Option<String>, LoadError>;
    fn save(&self, token: &str) -> Result<(), String>;
}

/// Why the keychain shows no token.
#[derive(Debug, PartialEq)]
enum LoadError {
    /// No keychain answers. One that is only closed looks the same.
    NoKeychain,
    /// It is locked, it failed or the user said no. It may hold a token.
    Refused(String),
}

struct Keychain;

impl TokenStore for Keychain {
    fn load(&self) -> Result<Option<String>, LoadError> {
        let entry = keyring::Entry::new("myokr", HTTP_TOKEN_KEYCHAIN_KEY);
        match entry.and_then(|entry| entry.get_password()) {
            Ok(token) => Ok(Some(token)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(err) if has_no_keychain(&err) => Err(LoadError::NoKeychain),
            Err(err) => Err(LoadError::Refused(err.to_string())),
        }
    }

    fn save(&self, token: &str) -> Result<(), String> {
        keyring::Entry::new("myokr", HTTP_TOKEN_KEYCHAIN_KEY)
            .and_then(|entry| entry.set_password(token))
            .map_err(|e| e.to_string())
    }
}

/// A keychain service that is there but does not start or answer gives other errors, and may
/// hold a token.
#[cfg(target_os = "linux")]
fn has_no_keychain(err: &keyring::Error) -> bool {
    use dbus_secret_service::Error::{Dbus, NoResult};
    use keyring::Error::{NoStorageAccess, PlatformFailure};
    let (NoStorageAccess(cause) | PlatformFailure(cause)) = err else {
        return false;
    };
    match cause.downcast_ref() {
        // The service has no default keyring, so it takes no token either.
        Some(NoResult) => true,
        Some(Dbus(cause)) => {
            cause.name() == Some("org.freedesktop.DBus.Error.ServiceUnknown")
                // Without a D-Bus session there is no service either.
                || dbus::blocking::Connection::new_session().is_err()
        }
        _ => false,
    }
}

/// macOS and Windows always have one.
#[cfg(not(target_os = "linux"))]
fn has_no_keychain(_: &keyring::Error) -> bool {
    false
}

fn load_or_create_persistent_token(store: &dyn TokenStore) -> Result<(String, bool), String> {
    let saved = store.load();
    if let Ok(Some(existing)) = &saved {
        let trimmed = existing.trim();
        if trimmed.len() >= 32 {
            return Ok((trimmed.to_string(), true));
        }
    }
    let fresh = bytes_to_hex(&random_bytes::<32>()?);
    // A store that could not be read may still hold the token every client has.
    let persisted = saved.is_ok() && store.save(&fresh).is_ok();
    Ok((fresh, persisted))
}

pub(crate) fn resolve_http_discovery_path(app: &AppHandle) -> Result<PathBuf, String> {
    if let Some(override_raw) = std::env::var_os("MYOKR_MCP_HTTP_PATH") {
        let trimmed = override_raw.to_string_lossy().trim().to_string();
        if !trimmed.is_empty() {
            let candidate = PathBuf::from(trimmed);
            if candidate.extension().and_then(|e| e.to_str()) == Some("json") {
                return Ok(candidate);
            }
            return Ok(candidate.join(HTTP_DISCOVERY_FILENAME));
        }
    }
    let bridge_path = mcp_bridge::resolve_bridge_path(app)?;
    Ok(bridge_path.with_file_name(HTTP_DISCOVERY_FILENAME))
}

fn write_http_discovery_atomic(path: &Path, port: u16, token: &str) -> Result<(), String> {
    let payload = HttpDiscoveryFile {
        version: 1,
        port,
        pid: std::process::id(),
        token: token.to_string(),
    };
    let bytes = serde_json::to_vec_pretty(&payload).map_err(|e| e.to_string())?;
    write_private_json_atomic(path, &bytes, ".mcp-http.json.tmp")
}

/// A crash leaves the file behind, and the proxy trusts whoever holds the token in it.
fn remove_http_discovery(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("Failed to remove {}, which still holds the old token: {err}", path.display()))
        }
        _ => Ok(()),
    }
}

fn cleanup_http_discovery_if_owned(path: &Path) {
    let expected_pid = std::process::id();
    if let Ok(raw) = fs::read(path) {
        if let Ok(parsed) = serde_json::from_slice::<HttpDiscoveryFile>(&raw) {
            if parsed.pid == expected_pid {
                let _ = fs::remove_file(path);
            }
        }
    }
}

fn status_from_inner(inner: &HttpInner) -> McpHttpStatusDto {
    let (running, port, allow_read, allow_write, allow_url_token, token_persisted) =
        if let Some(r) = &inner.running {
            let auth = r.auth.lock().unwrap();
            (
                true,
                r.port,
                auth.allow_read,
                auth.allow_write,
                auth.allow_url_token,
                auth.token_persisted,
            )
        } else {
            (
                false,
                inner.port_pref,
                inner.allow_read_pref,
                inner.allow_write_pref,
                inner.allow_url_token_pref,
                inner.token_persisted,
            )
        };
    McpHttpStatusDto {
        running,
        port,
        allow_read,
        allow_write,
        allow_url_token,
        token_configured: inner.token_hex.is_some() || running,
        token_persisted,
        last_request_epoch_ms: inner.last_request_ms.load(Ordering::Relaxed),
        // The MCP engine runs in-process inside the WebView (zero external sidecar needed).
        sidecar_available: true,
        server_error: inner.server_error.clone(),
    }
}

fn json_response(status: StatusCode, body: Value) -> Response<Full<Bytes>> {
    let bytes = serde_json::to_vec(&body).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(http::header::CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::from(bytes)))
        .unwrap()
}

fn raw_response(status: StatusCode, content_type: &str, body: Bytes) -> Response<Full<Bytes>> {
    Response::builder()
        .status(status)
        .header(http::header::CONTENT_TYPE, content_type)
        .header(http::header::CACHE_CONTROL, "no-store")
        .body(Full::new(body))
        .unwrap()
}

fn unauthorized_response() -> Response<Full<Bytes>> {
    let bytes = br#"{"error":"Unauthorized."}"#.to_vec();
    Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .header(http::header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(http::header::CACHE_CONTROL, "no-store")
        .header(http::header::WWW_AUTHENTICATE, r#"Bearer realm="myokr""#)
        .body(Full::new(Bytes::from(bytes)))
        .unwrap()
}

fn stopped_response() -> Response<Full<Bytes>> {
    json_response(
        StatusCode::SERVICE_UNAVAILABLE,
        json!({ "error": "Local MCP server is stopped." }),
    )
}

fn rate_limited_response(retry_after_secs: u64) -> Response<Full<Bytes>> {
    let bytes = serde_json::to_vec(&json!({ "error": "Rate limit exceeded." }))
        .unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(StatusCode::TOO_MANY_REQUESTS)
        .header(http::header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(http::header::CACHE_CONTROL, "no-store")
        .header(http::header::RETRY_AFTER, retry_after_secs.to_string())
        .body(Full::new(Bytes::from(bytes)))
        .unwrap()
}

/// Rejects real browser cross-origin requests (`Origin`, `Referer`, `Sec-Fetch-Site/Dest/User`),
/// while permitting bare `Sec-Fetch-Mode: cors` emitted automatically by Node/Bun undici `fetch()`
/// (used by `@modelcontextprotocol/sdk`'s `StreamableHTTPClientTransport`).
fn has_forbidden_http_mcp_headers(headers: &HeaderMap) -> bool {
    for (name, _) in headers.iter() {
        let lower = name.as_str();
        if lower == "origin"
            || lower == "referer"
            || lower == "sec-fetch-site"
            || lower == "sec-fetch-dest"
            || lower == "sec-fetch-user"
        {
            return true;
        }
    }
    false
}

fn has_valid_http_host(headers: &HeaderMap, port: u16) -> bool {
    let ip_host = format!("127.0.0.1:{port}");
    let local_host = format!("localhost:{port}");
    let mut all = headers.get_all(http::header::HOST).iter();
    let Some(first) = all.next() else {
        return false;
    };
    if all.next().is_some() {
        return false;
    }
    first
        .to_str()
        .map(|s| s.eq_ignore_ascii_case(&ip_host) || s.eq_ignore_ascii_case(&local_host))
        .unwrap_or(false)
}

fn extract_header_bearer(headers: &HeaderMap) -> Option<String> {
    let mut all = headers.get_all(http::header::AUTHORIZATION).iter();
    let first = all.next()?;
    if all.next().is_some() {
        return None;
    }
    let raw = first.to_str().ok()?;
    if raw.len() <= 7 || !raw[..7].eq_ignore_ascii_case("bearer ") {
        return None;
    }
    let presented = raw[7..].trim();
    if presented.is_empty() {
        return None;
    }
    Some(presented.to_string())
}

fn extract_query_token(query: Option<&str>) -> Option<String> {
    let q = query?;
    let mut found: Option<String> = None;
    for pair in q.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            if k == "token" {
                if found.is_some() || v.is_empty() {
                    return None;
                }
                found = Some(v.to_string());
            }
        }
    }
    found
}

fn constant_time_str_eq(presented: &str, expected: &str) -> bool {
    let digest_a: [u8; 32] = Sha256::digest(presented.as_bytes()).into();
    let digest_b: [u8; 32] = Sha256::digest(expected.as_bytes()).into();
    constant_time_eq_32(&digest_a, &digest_b) && presented.len() == expected.len()
}

fn verify_http_auth(
    headers: &HeaderMap,
    query: Option<&str>,
    expected_token_hex: &str,
    allow_url_token: bool,
) -> bool {
    if let Some(bearer) = extract_header_bearer(headers) {
        return constant_time_str_eq(&bearer, expected_token_hex);
    }
    if allow_url_token {
        if let Some(qt) = extract_query_token(query) {
            return constant_time_str_eq(&qt, expected_token_hex);
        }
    }
    false
}

fn is_read_tool(name: &str) -> bool {
    READ_TOOLS.contains(&name)
}

fn tool_error_jsonrpc(id: Value, text: &str) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "result": {
            "isError": true,
            "content": [{
                "type": "text",
                "text": text
            }]
        }
    })
}

fn evaluate_single_jsonrpc_permission(
    msg: &Value,
    allow_read: bool,
    allow_write: bool,
    delete_enabled: bool,
) -> Option<Value> {
    let obj = msg.as_object()?;
    let method = obj.get("method").and_then(|v| v.as_str())?;
    let id = obj.get("id").cloned().unwrap_or(Value::Null);

    match method {
        "tools/call" => {
            let params = obj.get("params");
            let Some(tool_name) = params.and_then(|p| p.get("name")).and_then(Value::as_str) else {
                // The engine may find a name where this parser sees none, so do not guess.
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32602, "message": "A tools/call needs the name of a tool." }
                }));
            };
            if is_read_tool(tool_name) {
                if !allow_read {
                    return Some(tool_error_jsonrpc(
                        id,
                        "Read access is disabled in myOKR Settings. Turn on Allow AI reads to view data.",
                    ));
                }
            } else {
                if !allow_write {
                    return Some(tool_error_jsonrpc(
                        id,
                        "AI edits are disabled in myOKR Settings. Turn on Allow AI edits to modify data.",
                    ));
                }
                let args = params
                    .and_then(|p| p.get("arguments"))
                    .unwrap_or(&Value::Null);
                if requires_delete_permission(tool_name, args) && !delete_enabled {
                    return Some(tool_error_jsonrpc(
                        id,
                        "AI delete access is disabled. Turn on Allow AI to delete items in myOKR Settings > AI & MCP.",
                    ));
                }
            }
            None
        }
        "prompts/get" => {
            if !allow_read {
                return Some(json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": {
                        "code": -32000,
                        "message": "Read access is disabled in myOKR Settings. Turn on Allow AI reads to access prompts."
                    }
                }));
            }
            None
        }
        _ => None,
    }
}

/// Refuses a message that Settings block. A batch never runs in part: one blocked
/// call refuses all of it, and every request in it is told why, so no client waits
/// for an answer that will not come.
fn check_jsonrpc_permissions(
    body: &Value,
    allow_read: bool,
    allow_write: bool,
    delete_enabled: bool,
) -> Option<Value> {
    let refusal = |msg: &Value| {
        evaluate_single_jsonrpc_permission(msg, allow_read, allow_write, delete_enabled)
    };
    let Some(batch) = body.as_array() else {
        return refusal(body);
    };
    if batch.iter().all(|msg| refusal(msg).is_none()) {
        return None;
    }
    Some(
        batch
            .iter()
            .filter(|msg| msg.get("id").is_some() && msg.get("method").is_some())
            .map(|msg| refusal(msg).unwrap_or_else(|| not_run_jsonrpc(msg)))
            .collect(),
    )
}

/// The answer to an allowed request whose batch was refused.
fn not_run_jsonrpc(msg: &Value) -> Value {
    let reason = "Nothing in this batch ran, because myOKR Settings block another call in it. Send this one on its own.";
    if msg["method"] == "tools/call" {
        return tool_error_jsonrpc(msg["id"].clone(), reason);
    }
    json!({ "jsonrpc": "2.0", "id": msg["id"], "error": { "code": -32000, "message": reason } })
}

#[derive(Clone)]
struct HttpServerConfig {
    port: u16,
    auth: Arc<Mutex<HttpAuthAndPerms>>,
    delete_authority: DeleteAuthority,
    dispatcher: HttpDispatcher,
    rate_limiter: Arc<Mutex<HttpRateLimiter>>,
    last_request_ms: Arc<AtomicU64>,
    header_read_timeout: Duration,
    body_read_timeout: Duration,
    webview_timeout: Duration,
}

/// Forgets a request once nobody waits for its answer, which is also the case when the
/// client hangs up.
struct Waiting<'a> {
    pending: &'a PendingRequests,
    request_id: String,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        self.pending.lock().unwrap().remove(&self.request_id);
    }
}

async fn dispatch_to_engine(
    dispatcher: &HttpDispatcher,
    envelope: McpHttpWebEnvelope,
    timeout: Duration,
) -> Result<(StatusCode, String, Bytes), (StatusCode, String)> {
    match dispatcher {
        HttpDispatcher::WebView { channel, pending } => {
            let chan = channel.lock().unwrap().clone().ok_or_else(|| {
                (
                    StatusCode::SERVICE_UNAVAILABLE,
                    "myOKR WebView MCP engine is not ready yet.".to_string(),
                )
            })?;

            let (tx, rx) = oneshot::channel::<McpHttpWebResponse>();
            let _waiting = Waiting { pending, request_id: envelope.request_id.clone() };
            pending.lock().unwrap().insert(envelope.request_id.clone(), tx);

            if let Err(err) = chan.send(envelope) {
                return Err((
                    StatusCode::SERVICE_UNAVAILABLE,
                    format!("Failed to reach myOKR WebView MCP engine: {err}"),
                ));
            }

            let resp = match tokio::time::timeout(timeout, rx).await {
                Ok(Ok(r)) => r,
                Ok(Err(_)) => {
                    return Err((
                        StatusCode::BAD_GATEWAY,
                        format!("myOKR stopped its MCP server before this request finished. {CHECK_BEFORE_RETRY}"),
                    ));
                }
                Err(_) => {
                    return Err((
                        StatusCode::GATEWAY_TIMEOUT,
                        format!("Timed out waiting for myOKR WebView MCP engine. {CHECK_BEFORE_RETRY}"),
                    ));
                }
            };

            let status =
                StatusCode::from_u16(resp.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            let content_type = if resp.content_type.trim().is_empty() {
                "application/json; charset=utf-8".to_string()
            } else {
                resp.content_type
            };
            Ok((status, content_type, Bytes::from(resp.body)))
        }
        #[cfg(test)]
        HttpDispatcher::TestFn(handler) => {
            let resp = handler(envelope);
            let status =
                StatusCode::from_u16(resp.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
            Ok((status, resp.content_type, Bytes::from(resp.body)))
        }
    }
}

async fn local_http_post(
    port: u16,
    token: &str,
    accept_header: &str,
    body: Bytes,
) -> Result<(StatusCode, String, Bytes), String> {
    let stream = tokio::time::timeout(
        Duration::from_millis(5_000),
        TcpStream::connect(("127.0.0.1", port)),
    )
    .await
    .map_err(|_| "Timed out connecting to local MCP server.".to_string())?
    .map_err(|e| format!("Failed to reach local MCP server: {e}"))?;

    let io = TokioIo::new(stream);
    let (mut sender, conn) = hyper::client::conn::http1::handshake(io)
        .await
        .map_err(|e| format!("Local HTTP handshake failed: {e}"))?;
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let req = Request::builder()
        .method(Method::POST)
        .uri("/mcp")
        .header(http::header::HOST, format!("127.0.0.1:{port}"))
        .header(http::header::CONTENT_TYPE, "application/json")
        .header(http::header::ACCEPT, accept_header)
        .header(http::header::AUTHORIZATION, format!("Bearer {token}"))
        .body(Full::new(body))
        .map_err(|e| format!("Failed to build local MCP request: {e}"))?;

    let resp = tokio::time::timeout(
        Duration::from_millis(WEBVIEW_TIMEOUT_MS + 2_000),
        sender.send_request(req),
    )
    .await
    .map_err(|_| "Local MCP request timed out.".to_string())?
    .map_err(|e| format!("Local MCP request failed: {e}"))?;

    let status = resp.status();
    let content_type = resp
        .headers()
        .get(http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("application/json; charset=utf-8")
        .to_string();
    let limited = Limited::new(resp.into_body(), MAX_UPSTREAM_BODY_BYTES);
    let collected = limited
        .collect()
        .await
        .map_err(|e| format!("Failed to read local MCP response: {e}"))?;
    Ok((status, content_type, collected.to_bytes()))
}

fn is_hello<B>(req: &Request<B>) -> bool {
    req.method() == Method::GET && req.uri().path() == HELLO_PATH
}

/// Proves to a caller that this server holds the access token, before the caller
/// sends it. Signing both ends of the connection keeps another program from passing
/// a proxy's challenge on to us. `myokr-mcp-stdio` checks the same message.
fn hello_response(
    query: Option<&str>,
    token: &str,
    port: u16,
    client: SocketAddr,
) -> Response<Full<Bytes>> {
    let Some(nonce) = extract_nonce_from_query(query) else {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Missing or invalid hex nonce (16..128 hex chars)." }),
        );
    };
    let message = format!("myokr-http-hello:{port}:{client}:{nonce}");
    let proof = hmac_sha256(token.as_bytes(), message.as_bytes());
    json_response(
        StatusCode::OK,
        json!({ "version": 1, "hmac": bytes_to_hex(&proof) }),
    )
}

/// What Settings allow this caller at this moment, (reads, edits), or its refusal.
fn admit(cfg: &HttpServerConfig, caller: &Parts) -> Result<(bool, bool), Response<Full<Bytes>>> {
    let auth = cfg.auth.lock().unwrap();
    if !auth.active {
        return Err(stopped_response());
    }
    if !verify_http_auth(&caller.headers, caller.uri.query(), &auth.token_hex, auth.allow_url_token) {
        return Err(unauthorized_response());
    }
    Ok((auth.allow_read, auth.allow_write))
}

async fn handle_public_http_request(
    req: Request<Incoming>,
    cfg: HttpServerConfig,
    client: SocketAddr,
) -> Response<Full<Bytes>> {
    if has_forbidden_http_mcp_headers(req.headers()) {
        return json_response(
            StatusCode::FORBIDDEN,
            json!({ "error": "Browser cross-origin requests are forbidden." }),
        );
    }
    if !has_valid_http_host(req.headers(), cfg.port) {
        return json_response(
            StatusCode::FORBIDDEN,
            json!({ "error": "Invalid Host header." }),
        );
    }
    if has_framing_smuggling_headers(req.headers()) {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({ "error": "Unsupported framing header." }),
        );
    }

    if is_hello(&req) {
        let auth = cfg.auth.lock().unwrap();
        if !auth.active {
            return stopped_response();
        }
        return hello_response(req.uri().query(), &auth.token_hex, cfg.port, client);
    }

    let (caller, body) = req.into_parts();
    if let Err(refusal) = admit(&cfg, &caller) {
        return refusal;
    }

    if caller.uri.path() != "/mcp" {
        return json_response(StatusCode::NOT_FOUND, json!({ "error": "Not found." }));
    }

    if caller.method != Method::POST {
        return Response::builder()
            .status(StatusCode::METHOD_NOT_ALLOWED)
            .header(http::header::CONTENT_TYPE, "application/json; charset=utf-8")
            .header(http::header::ALLOW, "POST")
            .header(http::header::CACHE_CONTROL, "no-store")
            .body(Full::new(Bytes::from_static(
                br#"{"jsonrpc":"2.0","error":{"code":-32000,"message":"Method not allowed."},"id":null}"#,
            )))
            .unwrap();
    }

    if let Err(retry_after) = cfg
        .rate_limiter
        .lock()
        .unwrap()
        .check_and_record(Instant::now(), 1, 1)
    {
        return rate_limited_response(retry_after);
    }
    cfg.last_request_ms.store(now_epoch_ms(), Ordering::Relaxed);

    let accept_header = caller
        .headers
        .get(http::header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .map(|s| {
            if s.contains("text/event-stream") && s.contains("application/json") {
                s.to_string()
            } else {
                "application/json, text/event-stream".to_string()
            }
        })
        .unwrap_or_else(|| "application/json, text/event-stream".to_string());

    let protocol_version = caller
        .headers
        .get("mcp-protocol-version")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());

    let body_res =
        tokio::time::timeout(cfg.body_read_timeout, Limited::new(body, MAX_BODY_BYTES).collect()).await;
    let body_bytes = match body_res {
        Ok(Ok(collected)) => collected.to_bytes(),
        Ok(Err(_)) => {
            return json_response(
                StatusCode::PAYLOAD_TOO_LARGE,
                json!({ "error": "Request body exceeds 256 KB limit." }),
            );
        }
        Err(_) => {
            return json_response(
                StatusCode::REQUEST_TIMEOUT,
                json!({ "error": "Timed out reading request body." }),
            );
        }
    };

    let body_str = match std::str::from_utf8(&body_bytes) {
        Ok(s) => s.to_string(),
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "jsonrpc": "2.0", "error": { "code": -32700, "message": "Request body must be valid UTF-8." }, "id": null }),
            );
        }
    };

    let parsed: Value = match serde_json::from_str(&body_str) {
        Ok(v) => v,
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                json!({ "jsonrpc": "2.0", "error": { "code": -32700, "message": "Invalid JSON body." }, "id": null }),
            );
        }
    };

    // The request itself was counted above, before its body was read.
    let more_calls = parsed.as_array().map_or(0, |batch| batch.len().saturating_sub(1));
    if more_calls >= MAX_BATCH_CALLS {
        return json_response(
            StatusCode::BAD_REQUEST,
            json!({
                "jsonrpc": "2.0",
                "error": { "code": -32600, "message": format!("A batch must not exceed {MAX_BATCH_CALLS} calls.") },
                "id": null
            }),
        );
    }
    let counted = cfg
        .rate_limiter
        .lock()
        .unwrap()
        .check_and_record(Instant::now(), more_calls, more_calls + 1);
    if let Err(retry_after) = counted {
        return rate_limited_response(retry_after);
    }

    // The user may have changed Settings while the body was on its way.
    let (allow_read, allow_write) = match admit(&cfg, &caller) {
        Ok(permissions) => permissions,
        Err(refusal) => return refusal,
    };
    let delete_enabled = allow_write && cfg.delete_authority.is_enabled();
    if let Some(blocked_jsonrpc) =
        check_jsonrpc_permissions(&parsed, allow_read, allow_write, delete_enabled)
    {
        return json_response(StatusCode::OK, blocked_jsonrpc);
    }

    let request_id = match random_bytes::<16>() {
        Ok(b) => bytes_to_hex(&b),
        Err(msg) => {
            return json_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                json!({ "jsonrpc": "2.0", "error": { "code": -32603, "message": msg }, "id": null }),
            );
        }
    };

    let envelope = McpHttpWebEnvelope {
        request_id,
        deadline_epoch_ms: now_epoch_ms() + WEBVIEW_DEADLINE_MS,
        body: body_str,
        accept: accept_header,
        protocol_version,
        read_enabled: allow_read,
        delete_enabled,
    };

    match dispatch_to_engine(&cfg.dispatcher, envelope, cfg.webview_timeout).await {
        Ok((status, content_type, upstream_bytes)) => {
            if status == StatusCode::ACCEPTED {
                Response::builder()
                    .status(StatusCode::ACCEPTED)
                    .header(http::header::CACHE_CONTROL, "no-store")
                    .body(Full::new(Bytes::new()))
                    .unwrap()
            } else {
                raw_response(status, &content_type, upstream_bytes)
            }
        }
        Err((status, msg)) => json_response(
            status,
            json!({
                "jsonrpc": "2.0",
                "error": { "code": -32000, "message": msg },
                "id": null
            }),
        ),
    }
}

async fn run_public_accept_loop(
    listener: TcpListener,
    cfg: HttpServerConfig,
    mut shutdown_rx: oneshot::Receiver<()>,
) {
    let conn_sem = Arc::new(Semaphore::new(MAX_CONCURRENT_CONNS));
    loop {
        tokio::select! {
            _ = &mut shutdown_rx => {
                break;
            }
            (stream, client) = mcp_bridge::accept(&listener) => {
                let Ok(permit) = conn_sem.clone().try_acquire_owned() else {
                    drop(stream);
                    continue;
                };
                let _ = stream.set_nodelay(true);
                let cfg_clone = cfg.clone();
                let header_timeout = cfg_clone.header_read_timeout;
                tauri::async_runtime::spawn(async move {
                    let _permit = permit;
                    let io = TokioIo::new(stream);
                    let is_first = AtomicBool::new(true);
                    let service = service_fn(move |req: Request<Incoming>| {
                        let c = cfg_clone.clone();
                        // After the proof the proxy sends its request on this same
                        // connection. Anything but a first hello ends it.
                        let is_first_hello = is_first.swap(false, Ordering::Relaxed) && is_hello(&req);
                        async move {
                            let mut resp = handle_public_http_request(req, c, client).await;
                            if !(is_first_hello && resp.status() == StatusCode::OK) {
                                resp.headers_mut().insert(
                                    http::header::CONNECTION,
                                    http::HeaderValue::from_static("close"),
                                );
                            }
                            Ok::<_, std::convert::Infallible>(resp)
                        }
                    });
                    let mut builder = http1::Builder::new();
                    builder
                        .timer(TokioTimer::new())
                        .header_read_timeout(header_timeout);
                    let _ = builder.serve_connection(io, service).await;
                });
            }
        }
    }
}

/// The caller holds the turn, so nobody else asks the keychain meanwhile.
fn ensure_token_loaded(state: &McpHttpState) -> Result<(String, bool), String> {
    {
        let inner = state.inner.lock().unwrap();
        if let Some(tok) = &inner.token_hex {
            return Ok((tok.clone(), inner.token_persisted));
        }
    }
    let (tok, persisted) = load_or_create_persistent_token(&*state.token_store)?;
    let mut inner = state.inner.lock().unwrap();
    inner.token_hex = Some(tok.clone());
    inner.token_persisted = persisted;
    Ok((tok, persisted))
}

#[tauri::command]
pub fn mcp_http_webview_ready(
    state: State<'_, Arc<McpHttpState>>,
    channel: Channel<McpHttpWebEnvelope>,
) {
    *state.channel.lock().unwrap() = Some(channel);
}

#[tauri::command]
pub fn mcp_http_response(state: State<'_, Arc<McpHttpState>>, response: McpHttpWebResponse) {
    if let Some(tx) = state.pending.lock().unwrap().remove(&response.request_id) {
        let _ = tx.send(response);
    }
}

#[tauri::command]
pub fn mcp_http_status(state: State<'_, Arc<McpHttpState>>) -> McpHttpStatusDto {
    let inner = state.inner.lock().unwrap();
    status_from_inner(&inner)
}

/// Where this app instance publishes how to reach it.
struct DiscoveryPaths {
    http: PathBuf,
    bridge: PathBuf,
}

impl DiscoveryPaths {
    fn resolve(app: &AppHandle) -> Result<Self, String> {
        Ok(Self {
            http: resolve_http_discovery_path(app)?,
            bridge: mcp_bridge::resolve_bridge_path(app)?,
        })
    }
}

#[tauri::command]
pub async fn mcp_http_start(
    app: AppHandle,
    state: State<'_, Arc<McpHttpState>>,
    bridge_state: State<'_, Arc<McpBridgeState>>,
    port: u16,
    allow_read: bool,
    allow_write: bool,
    allow_url_token: bool,
) -> Result<McpHttpStatusDto, String> {
    let paths = DiscoveryPaths::resolve(&app)?;
    start_http(&state, &bridge_state, paths, port, allow_read, allow_write, allow_url_token).await
}

/// Takes the port, unless another program listens on it. Linux refuses that by itself.
/// macOS and Windows let us share the port with a program that listens on every address,
/// and it would get our clients' tokens as soon as myOKR closes.
async fn listen(port: u16) -> std::io::Result<TcpListener> {
    let other = TcpStream::connect(("127.0.0.1", port));
    let other = tokio::time::timeout(Duration::from_millis(250), other);
    if cfg!(not(target_os = "linux")) && matches!(other.await, Ok(Ok(_))) {
        return Err(std::io::ErrorKind::AddrInUse.into());
    }
    TcpListener::bind(("127.0.0.1", port)).await
}

/// Opens the write bridge on its own. While a server runs, its switch for edits decides,
/// and a page may ask without knowing that one does.
pub(crate) async fn open_write_bridge(
    state: &McpHttpState,
    bridge_state: &Arc<McpBridgeState>,
    bridge_path: PathBuf,
) -> Result<mcp_bridge::BridgeStatusDto, String> {
    let _turn = state.turn.lock().await;
    let server = status_from_inner(&state.inner.lock().unwrap());
    if server.running && !server.allow_write {
        return Err("The local MCP server is running with Allow AI edits off.".to_string());
    }
    mcp_bridge::start_bridge_at(bridge_path, bridge_state).await
}

async fn start_http(
    state: &McpHttpState,
    bridge_state: &Arc<McpBridgeState>,
    paths: DiscoveryPaths,
    port: u16,
    allow_read: bool,
    allow_write: bool,
    allow_url_token: bool,
) -> Result<McpHttpStatusDto, String> {
    let port = validate_port(port)?;
    let _turn = state.turn.lock().await;
    {
        let inner = state.inner.lock().unwrap();
        if inner.running.is_some() {
            return Ok(status_from_inner(&inner));
        }
    }

    let (token_hex, token_persisted) = ensure_token_loaded(state)?;
    let discovery_path = paths.http;

    let last_server = state.inner.lock().unwrap().accept_loop.take();
    if let Some(closing) = last_server {
        let _ = closing.await;
    }
    let listener = listen(port)
        .await
        .map_err(|e| {
            let msg = if e.kind() == std::io::ErrorKind::AddrInUse {
                format!("Another program is using port {port}. Close it or choose a different port in Settings. If you do not know that program, press Rotate token as well: clients may have sent it theirs.")
            } else {
                format!("Failed to bind local MCP server on 127.0.0.1:{port}: {e}")
            };
            state.inner.lock().unwrap().server_error = Some(msg.clone());
            msg
        })?;

    if let Err(err) = write_http_discovery_atomic(&discovery_path, port, &token_hex) {
        state.inner.lock().unwrap().server_error = Some(err.clone());
        return Err(err);
    }

    if allow_write {
        if let Err(err) = mcp_bridge::start_bridge_at(paths.bridge, bridge_state).await {
            cleanup_http_discovery_if_owned(&discovery_path);
            state.inner.lock().unwrap().server_error = Some(err.clone());
            return Err(err);
        }
    } else {
        // Edits off means off for every client, including one on the older write bridge.
        mcp_bridge::stop_bridge(bridge_state);
    }

    let auth = Arc::new(Mutex::new(HttpAuthAndPerms {
        active: true,
        token_hex,
        token_persisted,
        allow_read,
        allow_write,
        allow_url_token,
    }));

    let last_request_ms = {
        let inner = state.inner.lock().unwrap();
        inner.last_request_ms.store(0, Ordering::Relaxed);
        inner.last_request_ms.clone()
    };

    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let cfg = HttpServerConfig {
        port,
        auth: auth.clone(),
        delete_authority: DeleteAuthority::Bridge(bridge_state.clone()),
        dispatcher: HttpDispatcher::WebView {
            channel: state.channel.clone(),
            pending: state.pending.clone(),
        },
        rate_limiter: Arc::new(Mutex::new(HttpRateLimiter::new())),
        last_request_ms,
        header_read_timeout: Duration::from_millis(HEADER_READ_TIMEOUT_MS),
        body_read_timeout: Duration::from_millis(BODY_READ_TIMEOUT_MS),
        webview_timeout: Duration::from_millis(WEBVIEW_TIMEOUT_MS),
    };
    let accept_loop = tauri::async_runtime::spawn(run_public_accept_loop(listener, cfg, shutdown_rx));
    state.app_nap.set_active(true);

    let mut inner = state.inner.lock().unwrap();
    inner.port_pref = port;
    inner.allow_read_pref = allow_read;
    inner.allow_write_pref = allow_write;
    inner.allow_url_token_pref = allow_url_token;
    inner.server_error = None;
    inner.running = Some(RunningHttpServer {
        port,
        started_bridge: allow_write,
        discovery_path,
        shutdown_tx: Some(shutdown_tx),
        auth,
    });
    inner.accept_loop = Some(accept_loop);
    Ok(status_from_inner(&inner))
}

#[tauri::command]
pub fn mcp_http_stop(
    state: State<'_, Arc<McpHttpState>>,
    bridge_state: State<'_, Arc<McpBridgeState>>,
) -> Result<McpHttpStatusDto, String> {
    Ok(stop_http(&state, &bridge_state))
}

fn stop_http(state: &McpHttpState, bridge_state: &McpBridgeState) -> McpHttpStatusDto {
    let (status, should_stop_bridge) = stop_http_inner(state);
    if should_stop_bridge {
        mcp_bridge::stop_bridge(bridge_state);
    }
    status
}

fn stop_http_inner(state: &McpHttpState) -> (McpHttpStatusDto, bool) {
    let mut should_stop_bridge = false;
    let mut running_opt = {
        let mut inner = state.inner.lock().unwrap();
        inner.server_error = None;
        inner.running.take()
    };
    if let Some(mut running) = running_opt.take() {
        running.auth.lock().unwrap().active = false;
        if let Some(tx) = running.shutdown_tx.take() {
            let _ = tx.send(());
        }
        cleanup_http_discovery_if_owned(&running.discovery_path);
        should_stop_bridge = running.started_bridge;
    }
    state.pending.lock().unwrap().clear();
    state.app_nap.set_active(false);
    let inner = state.inner.lock().unwrap();
    (status_from_inner(&inner), should_stop_bridge)
}

#[tauri::command]
pub async fn mcp_http_set_permissions(
    app: AppHandle,
    state: State<'_, Arc<McpHttpState>>,
    bridge_state: State<'_, Arc<McpBridgeState>>,
    allow_read: bool,
    allow_write: bool,
    allow_url_token: bool,
) -> Result<McpHttpStatusDto, String> {
    let bridge_path = mcp_bridge::resolve_bridge_path(&app)?;
    set_http_permissions(&state, &bridge_state, bridge_path, allow_read, allow_write, allow_url_token).await
}

async fn set_http_permissions(
    state: &McpHttpState,
    bridge_state: &Arc<McpBridgeState>,
    bridge_path: PathBuf,
    allow_read: bool,
    allow_write: bool,
    allow_url_token: bool,
) -> Result<McpHttpStatusDto, String> {
    let _turn = state.turn.lock().await;
    let is_running = state.inner.lock().unwrap().running.is_some();
    if is_running {
        if allow_write {
            mcp_bridge::start_bridge_at(bridge_path, bridge_state).await?;
        } else {
            mcp_bridge::stop_bridge(bridge_state);
        }
    }

    let mut inner = state.inner.lock().unwrap();
    inner.allow_read_pref = allow_read;
    inner.allow_write_pref = allow_write;
    inner.allow_url_token_pref = allow_url_token;
    if let Some(running) = &mut inner.running {
        let mut auth = running.auth.lock().unwrap();
        auth.allow_read = allow_read;
        auth.allow_write = allow_write;
        auth.allow_url_token = allow_url_token;
        drop(auth);
        running.started_bridge = allow_write;
    }
    Ok(status_from_inner(&inner))
}

#[tauri::command]
pub async fn mcp_http_get_token(state: State<'_, Arc<McpHttpState>>) -> Result<String, String> {
    let _turn = state.turn.lock().await;
    let (tok, _) = ensure_token_loaded(&state)?;
    Ok(tok)
}

#[tauri::command]
pub async fn mcp_http_rotate_token(
    app: AppHandle,
    state: State<'_, Arc<McpHttpState>>,
) -> Result<McpHttpStatusDto, String> {
    rotate_http_token(&state, &resolve_http_discovery_path(&app)?).await
}

/// Replaces the token in the keychain, the discovery file and the running server,
/// or in none of them. While the server is off, there must be no discovery file. The
/// two that can fail come first. Should the keychain then refuse to take the old token
/// back, the next launch uses the new one.
async fn rotate_http_token(
    state: &McpHttpState,
    discovery_path: &Path,
) -> Result<McpHttpStatusDto, String> {
    let _turn = state.turn.lock().await;
    let (old, was_persisted) = ensure_token_loaded(state)?;
    let saved = if was_persisted {
        Some(old.clone())
    } else {
        // A keychain that did not show its token at launch may still hold another one.
        match state.token_store.load() {
            Ok(saved) => saved,
            Err(LoadError::NoKeychain) => None,
            Err(LoadError::Refused(err)) => {
                return Err(format!("The OS keychain did not let myOKR in ({err}). It may hold an earlier token, which would work again after the next launch. Allow myOKR to use the keychain, then rotate the token again."));
            }
        }
    };
    let fresh = bytes_to_hex(&random_bytes::<32>()?);
    let persisted = match state.token_store.save(&fresh) {
        Ok(()) => true,
        // The next launch would bring back the token that the keychain still holds.
        Err(err) if saved.is_some() => {
            return Err(format!("The OS keychain did not save the new token ({err}). Allow myOKR to use the keychain, then rotate the token again."));
        }
        // No usable keychain. Like the token before it, the new one lasts for this session.
        Err(_) => false,
    };

    let mut inner = state.inner.lock().unwrap();
    let proxy_told = match &inner.running {
        Some(running) => write_http_discovery_atomic(&running.discovery_path, running.port, &fresh),
        None => remove_http_discovery(discovery_path),
    };
    if let Err(err) = proxy_told {
        if persisted {
            let _ = state.token_store.save(saved.as_ref().unwrap_or(&old));
        }
        return Err(err);
    }
    if let Some(running) = &inner.running {
        let mut auth = running.auth.lock().unwrap();
        auth.token_hex = fresh.clone();
        auth.token_persisted = persisted;
    }
    inner.token_hex = Some(fresh);
    inner.token_persisted = persisted;
    Ok(status_from_inner(&inner))
}

#[tauri::command]
pub async fn mcp_http_test_connection(
    state: State<'_, Arc<McpHttpState>>,
) -> Result<McpHttpTestResultDto, String> {
    test_connection(&state).await
}

async fn test_connection(state: &McpHttpState) -> Result<McpHttpTestResultDto, String> {
    let (port, token) = {
        let inner = state.inner.lock().unwrap();
        let Some(running) = &inner.running else {
            return Ok(McpHttpTestResultDto {
                ok: false,
                tool_count: None,
                latency_ms: 0,
                error: Some("Local MCP server is not running.".into()),
            });
        };
        let auth = running.auth.lock().unwrap();
        (running.port, auth.token_hex.clone())
    };

    let started = Instant::now();
    let init_body = serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "myokr-self-test", "version": "1.0.0" }
        }
    }))
    .unwrap();
    match local_http_post(
        port,
        &token,
        "application/json, text/event-stream",
        Bytes::from(init_body),
    )
    .await
    {
        Ok((status, _, _)) if status.is_success() => {}
        Ok((status, _, _)) => {
            return Ok(McpHttpTestResultDto {
                ok: false,
                tool_count: None,
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(format!("Initialize returned HTTP {}.", status.as_u16())),
            });
        }
        Err(err) => {
            return Ok(McpHttpTestResultDto {
                ok: false,
                tool_count: None,
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(err),
            });
        }
    }

    let list_body = serde_json::to_vec(&json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list",
        "params": {}
    }))
    .unwrap();
    match local_http_post(
        port,
        &token,
        "application/json, text/event-stream",
        Bytes::from(list_body),
    )
    .await
    {
        Ok((status, _, bytes)) if status.is_success() => {
            let parsed: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
            let count = parsed
                .get("result")
                .and_then(|r| r.get("tools"))
                .and_then(|t| t.as_array())
                .map(|a| a.len());
            Ok(McpHttpTestResultDto {
                ok: count.is_some(),
                tool_count: count,
                latency_ms: started.elapsed().as_millis() as u64,
                error: if count.is_some() {
                    None
                } else {
                    Some("Unexpected tools/list response format.".into())
                },
            })
        }
        Ok((status, _, _)) => Ok(McpHttpTestResultDto {
            ok: false,
            tool_count: None,
            latency_ms: started.elapsed().as_millis() as u64,
            error: Some(format!("tools/list returned HTTP {}.", status.as_u16())),
        }),
        Err(err) => Ok(McpHttpTestResultDto {
            ok: false,
            tool_count: None,
            latency_ms: started.elapsed().as_millis() as u64,
            error: Some(err),
        }),
    }
}

pub fn shutdown_sync(app: &AppHandle) {
    if let Some(state) = app.try_state::<Arc<McpHttpState>>() {
        let _ = stop_http_inner(&state);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    use std::process::{Command, Stdio};
    use tauri::ipc::InvokeResponseBody;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    fn test_server_cfg(
        port: u16,
        token: &str,
        allow_read: bool,
        allow_write: bool,
        allow_url_token: bool,
        delete_flag: Arc<AtomicBool>,
    ) -> HttpServerConfig {
        let handler: Arc<dyn Fn(McpHttpWebEnvelope) -> McpHttpWebResponse + Send + Sync> =
            Arc::new(|env| McpHttpWebResponse {
                request_id: env.request_id,
                status: 200,
                content_type: "application/json; charset=utf-8".into(),
                body: serde_json::to_string(&json!({
                    "jsonrpc": "2.0",
                    "id": 1,
                    "result": { "tools": [{ "name": "plan_list_cycles" }], "deleteEnabled": env.delete_enabled }
                }))
                .unwrap(),
            });
        HttpServerConfig {
            port,
            auth: Arc::new(Mutex::new(HttpAuthAndPerms {
                active: true,
                token_hex: token.to_string(),
                token_persisted: true,
                allow_read,
                allow_write,
                allow_url_token,
            })),
            delete_authority: DeleteAuthority::Fixed(delete_flag),
            dispatcher: HttpDispatcher::TestFn(handler),
            rate_limiter: Arc::new(Mutex::new(HttpRateLimiter::new())),
            last_request_ms: Arc::new(AtomicU64::new(0)),
            header_read_timeout: Duration::from_millis(HEADER_READ_TIMEOUT_MS),
            body_read_timeout: Duration::from_millis(BODY_READ_TIMEOUT_MS),
            webview_timeout: Duration::from_millis(WEBVIEW_TIMEOUT_MS),
        }
    }

    async fn until(condition: impl Fn() -> bool) {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }

    /// A keychain in memory that can be told to refuse reads or saves, or to be missing.
    #[derive(Clone, Default)]
    struct FakeKeychain {
        saved: Arc<Mutex<Option<String>>>,
        refuses_reads: Arc<AtomicBool>,
        refuses_saves: Arc<AtomicBool>,
        /// As on a Linux computer without a keychain, where both of them fail.
        missing: Arc<AtomicBool>,
        prompt: Duration,
        asked: Arc<AtomicBool>,
    }

    impl FakeKeychain {
        fn set_locked(&self, locked: bool) {
            self.refuses_reads.store(locked, Ordering::Relaxed);
            self.refuses_saves.store(locked, Ordering::Relaxed);
        }
    }

    impl TokenStore for FakeKeychain {
        fn load(&self) -> Result<Option<String>, LoadError> {
            self.asked.store(true, Ordering::Relaxed);
            std::thread::sleep(self.prompt);
            if self.missing.load(Ordering::Relaxed) {
                return Err(LoadError::NoKeychain);
            }
            if self.refuses_reads.load(Ordering::Relaxed) {
                return Err(LoadError::Refused("The user denied access.".into()));
            }
            Ok(self.saved.lock().unwrap().clone())
        }

        fn save(&self, token: &str) -> Result<(), String> {
            if self.missing.load(Ordering::Relaxed) {
                return Err("There is no keychain.".into());
            }
            if self.refuses_saves.load(Ordering::Relaxed) {
                return Err("The keychain is locked.".into());
            }
            *self.saved.lock().unwrap() = Some(token.to_string());
            Ok(())
        }
    }

    /// The app's MCP state with its own keychain and discovery files, and a free port.
    struct Desktop {
        keychain: FakeKeychain,
        http: Arc<McpHttpState>,
        bridge: Arc<McpBridgeState>,
        dir: PathBuf,
        port: u16,
    }

    impl Desktop {
        fn new() -> Self {
            Self::with_keychain(FakeKeychain::default())
        }

        fn with_keychain(keychain: FakeKeychain) -> Self {
            static NEXT: AtomicU64 = AtomicU64::new(0);
            let ports = || {
                // The OS gives out only higher ports by itself, so no other test gets this one.
                let n = u64::from(std::process::id()) * 64 + NEXT.fetch_add(1, Ordering::Relaxed);
                20_000 + (n % 12_000) as u16
            };
            // Listening here to find out could keep the port taken for a moment: a process
            // that another test starts gets a copy of the socket.
            let is_free = |port: &u16| std::net::TcpStream::connect(("127.0.0.1", *port)).is_err();
            Self {
                http: Arc::new(McpHttpState::with_token_store(Box::new(keychain.clone()))),
                keychain,
                bridge: Arc::new(McpBridgeState::default()),
                dir: std::env::temp_dir().join(format!(
                    "myokr-desktop-{}-{}",
                    std::process::id(),
                    NEXT.fetch_add(1, Ordering::Relaxed)
                )),
                port: std::iter::repeat_with(ports).find(is_free).unwrap(),
            }
        }

        /// As while macOS asks the user to unlock it.
        fn waiting_for_the_keychain() -> Arc<Self> {
            Self::with_keychain(FakeKeychain { prompt: Duration::from_millis(100), ..Default::default() }).into()
        }

        fn paths(&self) -> DiscoveryPaths {
            DiscoveryPaths {
                http: self.dir.join(HTTP_DISCOVERY_FILENAME),
                bridge: self.dir.join("mcp-bridge.json"),
            }
        }

        /// The keychain then stays locked.
        async fn next_launch_with_a_locked_keychain(&self) -> Self {
            self.keychain.set_locked(true);
            let next = Self::with_keychain(self.keychain.clone());
            next.start(true, false).await.unwrap();
            next
        }

        async fn start(&self, allow_read: bool, allow_write: bool) -> Result<McpHttpStatusDto, String> {
            start_http(&self.http, &self.bridge, self.paths(), self.port, allow_read, allow_write, false).await
        }

        async fn rotate(&self) -> Result<McpHttpStatusDto, String> {
            rotate_http_token(&self.http, &self.paths().http).await
        }

        /// What a page asks for when it finds edits on and the server off.
        async fn open_write_bridge(&self) -> Result<(), String> {
            open_write_bridge(&self.http, &self.bridge, self.paths().bridge).await.map(|_| ())
        }

        async fn set_permissions(&self, allow_read: bool, allow_write: bool) -> McpHttpStatusDto {
            let bridge = self.paths().bridge;
            set_http_permissions(&self.http, &self.bridge, bridge, allow_read, allow_write, false).await.unwrap()
        }

        /// Starts a request to the server, for `finish` to complete.
        async fn begin(&self, body: &Value) -> (TcpStream, String) {
            begin(self.port, "/mcp", &self.published_token(), body).await
        }

        /// What one tool call comes back with: why it was refused, or `Ok` if it ran.
        async fn use_tool(&self, name: &str) -> Result<(), String> {
            let params = json!({ "name": name, "arguments": {} });
            let body = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params });
            let (_, reply) = call(self.port, &self.published_token(), &body).await;
            if reply["result"]["isError"] == true {
                return Err(reply["result"]["content"][0]["text"].as_str().unwrap().to_string());
            }
            assert_eq!(reply["result"], json!({ "heard": "tools/call" }));
            Ok(())
        }

        /// The write bridge's port and token, from the file the Node CLI reads.
        fn published_write_bridge(&self) -> (u16, String) {
            let file: Value = serde_json::from_slice(&fs::read(self.paths().bridge).unwrap()).unwrap();
            (file["port"].as_u64().unwrap() as u16, file["token"].as_str().unwrap().to_string())
        }

        /// The token the stdio proxy will use, from the file it reads.
        fn published_token(&self) -> String {
            let file = fs::read(self.paths().http).unwrap();
            serde_json::from_slice::<HttpDiscoveryFile>(&file).unwrap().token
        }

        async fn accepts(&self, token: &str) -> bool {
            let ping = json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" });
            // Past the token check, a request fails only because no WebView is connected.
            call(self.port, token, &ping).await.0 != 401
        }

        /// As after a crash: nobody removed the file, and the process that wrote it is gone.
        fn leave_a_file_behind(&self, token: &str) {
            let file = json!({ "version": 1, "port": self.port, "pid": 1, "token": token });
            fs::create_dir_all(&self.dir).unwrap();
            fs::write(self.paths().http, file.to_string()).unwrap();
        }

        /// The Node CLI finds the write bridge through this file.
        fn write_bridge_is_published(&self) -> bool {
            self.paths().bridge.exists()
        }

        /// From now on myOKR can read its files but not write them, because it refuses
        /// to go through a symlinked folder.
        #[cfg(unix)]
        fn refuse_file_writes(&self) {
            fs::rename(&self.dir, self.moved_dir()).unwrap();
            std::os::unix::fs::symlink(self.moved_dir(), &self.dir).unwrap();
        }

        fn moved_dir(&self) -> PathBuf {
            self.dir.with_extension("moved")
        }
    }

    impl Drop for Desktop {
        fn drop(&mut self) {
            let _ = stop_http_inner(&self.http);
            let _ = mcp_bridge::stop_bridge(&self.bridge);
            let _ = fs::remove_dir_all(&self.dir);
            let _ = fs::remove_dir_all(self.moved_dir());
        }
    }

    /// Settings read these fields by name. The stand-in for this server in the UI's tests
    /// is held to the same sample.
    #[tokio::test]
    async fn the_status_looks_the_way_the_shared_sample_says() {
        let desktop = Desktop::new();
        let mut sample: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/mcp-http-status.json")).unwrap();
        sample["port"] = json!(desktop.port);

        let status = desktop.start(true, true).await.unwrap();

        assert_eq!(serde_json::to_value(status).unwrap(), sample);
    }

    #[tokio::test]
    async fn starting_with_edits_off_closes_a_write_bridge_that_was_already_open() {
        let desktop = Desktop::new();
        mcp_bridge::start_bridge_at(desktop.paths().bridge, &desktop.bridge).await.unwrap();
        assert!(desktop.write_bridge_is_published());

        let status = desktop.start(true, false).await.unwrap();

        assert!(status.running && !status.allow_write);
        assert!(!desktop.write_bridge_is_published(), "the write bridge still accepts edits");
    }

    /// macOS lets both listen. The other program then gets whatever clients send,
    /// token included, each time myOKR is closed.
    #[tokio::test]
    async fn another_program_on_the_port_is_reported_even_if_it_listens_on_every_address() {
        for address in ["127.0.0.1", "0.0.0.0"] {
            let desktop = Desktop::new();
            let _other = std::net::TcpListener::bind((address, desktop.port)).unwrap();

            let started = desktop.start(true, false).await;

            let error = started.map(|status| status.running).expect_err(address);
            assert!(error.contains("press Rotate token"), "{error}");
        }
    }

    #[tokio::test]
    async fn a_start_right_after_a_stop_does_not_take_the_old_server_for_another_program() {
        let desktop = Desktop::new();
        desktop.start(true, false).await.unwrap();
        // Keeps the old server from closing its port for a moment, as a busy computer can.
        let threads = std::thread::available_parallelism().unwrap().get();
        let busy = Arc::new(AtomicU64::new(0));
        for _ in 0..threads {
            let busy = busy.clone();
            tauri::async_runtime::spawn(async move {
                busy.fetch_add(1, Ordering::Relaxed);
                std::thread::sleep(Duration::from_millis(100));
            });
        }
        until(|| busy.load(Ordering::Relaxed) == threads as u64).await;

        stop_http(&desktop.http, &desktop.bridge);
        let status = desktop.start(true, false).await.unwrap();

        assert!(status.running);
    }

    #[tokio::test]
    async fn no_other_computer_can_connect() {
        let desktop = Desktop::new();
        desktop.start(true, false).await.unwrap();
        // Finds this computer's address on its network. Nothing is sent to do so.
        let socket = std::net::UdpSocket::bind("0.0.0.0:0").unwrap();
        if socket.connect("192.0.2.1:9").is_err() {
            return; // It is on no network.
        }
        let address = socket.local_addr().unwrap().ip();

        let connected = tokio::time::timeout(
            Duration::from_secs(2),
            TcpStream::connect((address, desktop.port)),
        );

        assert!(!matches!(connected.await, Ok(Ok(_))), "{address} answers");
    }

    /// The WebView can reload while a start waits for the user to unlock the keychain,
    /// and ask for the server again.
    #[tokio::test(flavor = "multi_thread")]
    async fn a_second_start_joins_the_one_that_is_still_waiting() {
        let desktop = Desktop::waiting_for_the_keychain();
        let start = || {
            let desktop = desktop.clone();
            tokio::spawn(async move { desktop.start(true, false).await })
        };

        let (first, second) = (start(), start());

        assert!(first.await.unwrap().unwrap().running);
        assert!(second.await.unwrap().unwrap().running);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn what_changes_while_a_start_is_waiting_still_counts() {
        let desktop = Desktop::waiting_for_the_keychain();
        let starting = {
            let desktop = desktop.clone();
            tokio::spawn(async move { desktop.start(true, true).await })
        };
        until(|| desktop.keychain.asked.load(Ordering::Relaxed)).await;

        let changes = (desktop.rotate(), desktop.set_permissions(false, false));
        let (rotated, _) = tokio::join!(changes.0, changes.1);

        rotated.unwrap();
        starting.await.unwrap().unwrap();
        let (copied, _) = ensure_token_loaded(&desktop.http).unwrap();
        assert_eq!(desktop.published_token(), copied);
        assert!(desktop.accepts(&copied).await);
        let status = status_from_inner(&desktop.http.inner.lock().unwrap());
        assert_eq!((status.running, status.allow_read, status.allow_write), (true, false, false));
    }

    #[tokio::test]
    async fn rotating_replaces_the_token_everywhere_at_once() {
        let desktop = Desktop::new();
        desktop.start(true, false).await.unwrap();
        let old = desktop.published_token();

        let status = desktop.rotate().await.unwrap();

        let new = desktop.published_token();
        assert_ne!(new, old);
        assert_eq!((old.len(), new.len()), (64, 64), "each hex digit is 4 of the 256 bits");
        assert!(status.token_persisted);
        assert_eq!(desktop.keychain.load(), Ok(Some(new.clone())));
        assert!(desktop.accepts(&new).await && !desktop.accepts(&old).await);
        assert_eq!(ensure_token_loaded(&desktop.http).unwrap().0, new, "Copy config would hand out the old one");
    }

    #[tokio::test]
    async fn clients_keep_their_token_across_launches_until_it_is_rotated() {
        let first = Desktop::new();
        first.start(true, false).await.unwrap();
        let token = first.published_token();

        let second = Desktop::with_keychain(first.keychain.clone());
        second.start(true, false).await.unwrap();
        assert_eq!(second.published_token(), token);
        stop_http(&second.http, &second.bridge);
        // What RFC 0008 advises when another program holds the port, so the server is off.
        second.rotate().await.unwrap();

        let third = Desktop::with_keychain(first.keychain.clone());
        third.start(true, false).await.unwrap();
        assert_ne!(third.published_token(), token);
    }

    #[tokio::test]
    async fn a_keychain_that_refuses_to_be_read_does_not_lose_the_saved_token() {
        let first = Desktop::new();
        first.start(true, false).await.unwrap();
        let token = first.published_token();
        first.keychain.refuses_reads.store(true, Ordering::Relaxed);

        // The user answered Deny when the OS asked.
        let denied = Desktop::with_keychain(first.keychain.clone());
        let status = denied.start(true, false).await.unwrap();
        assert!(!status.token_persisted, "Settings must warn that clients need another token for now");
        assert_ne!(denied.published_token(), token);

        first.keychain.refuses_reads.store(false, Ordering::Relaxed);
        let next = Desktop::with_keychain(first.keychain.clone());
        next.start(true, false).await.unwrap();
        assert_eq!(next.published_token(), token);
    }

    /// The proxy takes whoever holds the token in that file for myOKR.
    #[tokio::test]
    async fn rotating_while_the_server_is_off_takes_the_old_token_out_of_a_file_left_behind() {
        let desktop = Desktop::new();
        let (old, _) = ensure_token_loaded(&desktop.http).unwrap();
        desktop.leave_a_file_behind(&old);

        desktop.rotate().await.unwrap();

        assert!(!desktop.paths().http.exists(), "the proxy still trusts {}", desktop.published_token());
        assert_ne!(ensure_token_loaded(&desktop.http).unwrap().0, old);
    }

    #[tokio::test]
    async fn a_rotation_that_cannot_remove_a_file_left_behind_keeps_the_old_token() {
        let desktop = Desktop::new();
        let (old, _) = ensure_token_loaded(&desktop.http).unwrap();
        // Something that cannot be removed the way a file can, on every OS.
        fs::create_dir_all(desktop.paths().http).unwrap();

        let error = desktop.rotate().await.unwrap_err();

        assert!(error.contains("old token"), "{error}");
        assert_eq!(ensure_token_loaded(&desktop.http).unwrap().0, old);
        assert_eq!(desktop.keychain.load(), Ok(Some(old)), "the next launch would use another token");
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_rotation_the_proxy_cannot_be_told_about_leaves_the_old_token_working() {
        let desktop = Desktop::new();
        desktop.start(true, false).await.unwrap();
        let old = desktop.published_token();
        desktop.refuse_file_writes();

        let rotated = desktop.rotate().await;

        assert!(rotated.is_err(), "Settings would say the token was rotated");
        assert_eq!(desktop.published_token(), old);
        assert_eq!(desktop.keychain.load(), Ok(Some(old.clone())), "the next launch would use another token");
        assert!(desktop.accepts(&old).await);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_failed_rotation_leaves_a_saved_token_the_keychain_had_not_shown() {
        let first = Desktop::new();
        first.start(true, false).await.unwrap();
        let saved = first.published_token();
        let denied = first.next_launch_with_a_locked_keychain().await;
        first.keychain.set_locked(false);
        denied.refuse_file_writes();

        denied.rotate().await.unwrap_err();

        assert_eq!(first.keychain.load(), Ok(Some(saved)), "no client set up before would get in again");
    }

    #[tokio::test]
    async fn a_rotation_the_keychain_refuses_leaves_the_old_token_working() {
        let desktop = Desktop::new();
        desktop.start(true, false).await.unwrap();
        let old = desktop.published_token();
        desktop.keychain.refuses_saves.store(true, Ordering::Relaxed);

        // Rotating only this session would bring the old token back at the next launch.
        let error = desktop.rotate().await.unwrap_err();

        assert!(error.contains("The keychain is locked."), "{error}");
        assert!(error.contains("Allow myOKR to use the keychain"), "{error}");
        assert_eq!(desktop.published_token(), old);
        assert!(desktop.accepts(&old).await);
    }

    /// The keychain could not be read at launch, so clients have a token for this session.
    /// It can be read again by now, but still takes no new token.
    #[tokio::test]
    async fn a_rotation_is_refused_if_a_saved_token_would_come_back_at_the_next_launch() {
        let first = Desktop::new();
        first.start(true, false).await.unwrap();
        let denied = first.next_launch_with_a_locked_keychain().await;
        let session = denied.published_token();
        first.keychain.refuses_reads.store(false, Ordering::Relaxed);

        let error = denied.rotate().await.unwrap_err();

        assert!(error.contains("The keychain is locked."), "{error}");
        assert_eq!(denied.published_token(), session);
        assert!(denied.accepts(&session).await);
    }

    /// myOKR cannot know then whether a saved token would come back at the next launch.
    #[tokio::test]
    async fn a_token_is_not_rotated_until_the_keychain_lets_myokr_in() {
        let first = Desktop::new();
        first.start(true, false).await.unwrap();
        let old = first.published_token();
        let denied = first.next_launch_with_a_locked_keychain().await;
        let session = denied.published_token();

        let error = denied.rotate().await.unwrap_err();

        assert!(error.contains("Allow myOKR to use the keychain"), "{error}");
        assert_eq!(denied.published_token(), session);
        assert!(denied.accepts(&session).await);

        // The user allows it and presses the button again.
        first.keychain.set_locked(false);
        denied.rotate().await.unwrap();
        let new = denied.published_token();
        let next = Desktop::with_keychain(first.keychain.clone());
        next.start(true, false).await.unwrap();
        assert_eq!(next.published_token(), new);
        assert!(!next.accepts(&old).await);
    }

    #[tokio::test]
    async fn without_a_keychain_the_token_can_still_be_rotated_for_this_session() {
        let missing = FakeKeychain::default();
        missing.missing.store(true, Ordering::Relaxed);
        let never_took_a_token = FakeKeychain::default();
        never_took_a_token.refuses_saves.store(true, Ordering::Relaxed);

        for keychain in [missing, never_took_a_token] {
            let desktop = Desktop::with_keychain(keychain);
            desktop.start(true, false).await.unwrap();
            let old = desktop.published_token();

            let status = desktop.rotate().await.unwrap();

            let new = desktop.published_token();
            assert!(!status.token_persisted);
            assert!(desktop.accepts(&new).await && !desktop.accepts(&old).await);
        }
    }

    /// Answers as a service does that has no default keyring, for example under WSL.
    #[cfg(target_os = "linux")]
    fn offer_a_keychain_service_without_a_keyring() {
        use dbus::{arg::Variant, blocking::Connection, channel::MatchingReceiver, channel::Sender, message::MatchRule, Path};

        let bus = Connection::new_session().unwrap();
        bus.request_name("org.freedesktop.secrets", false, false, true).unwrap();
        bus.start_receive(MatchRule::new_method_call(), Box::new(|call, bus| {
            let (answer, nothing) = (call.method_return(), Path::from("/"));
            let _ = bus.send(match call.member().as_deref() {
                Some("OpenSession") => answer.append2(Variant(""), nothing),
                Some("SearchItems") => answer.append2(Vec::<Path>::new(), Vec::<Path>::new()),
                _ => answer.append1(nothing),
            });
            true
        }));
        std::thread::spawn(move || while bus.process(Duration::from_secs(1)).is_ok() {});
    }

    /// Asks the real keychain library. It runs itself again in a D-Bus session of its own,
    /// so that it never reaches the keychain of whoever runs the tests.
    #[cfg(target_os = "linux")]
    #[test]
    fn on_linux_a_missing_or_empty_keychain_service_allows_a_rotation_and_a_broken_one_does_not() {
        if let Ok(service) = std::env::var("MYOKR_TEST_KEYCHAIN_SERVICE") {
            if service == "empty" {
                offer_a_keychain_service_without_a_keyring();
            }
            tokio::runtime::Runtime::new().unwrap().block_on(async {
                let mut desktop = Desktop::new();
                desktop.http = Arc::new(McpHttpState::default());
                assert!(!desktop.start(true, false).await.unwrap().token_persisted);

                let rotated = desktop.rotate().await.map(|status| status.token_persisted);

                assert_eq!(rotated.is_ok(), service != "broken", "{rotated:?}");
            });
            return;
        }
        for service in ["missing", "empty", "broken", "without D-Bus"] {
            let dir = std::env::temp_dir().join(format!("myokr-dbus-{service}-{}", std::process::id()));
            fs::create_dir_all(&dir).unwrap();
            let session = dir.join("session.conf");
            fs::write(&session, format!(
                r#"<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
                    "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
                <busconfig>
                  <type>session</type>
                  <listen>unix:tmpdir=/tmp</listen>
                  <servicedir>{}</servicedir>
                  <policy context="default">
                    <allow send_destination="*" eavesdrop="true"/>
                    <allow eavesdrop="true"/>
                    <allow own="*"/>
                  </policy>
                </busconfig>"#,
                dir.display(),
            )).unwrap();
            if service == "broken" {
                let ends_at_once = "[D-BUS Service]\nName=org.freedesktop.secrets\nExec=/bin/false\n";
                fs::write(dir.join("org.freedesktop.secrets.service"), ends_at_once).unwrap();
            }
            let mut again = Command::new("dbus-run-session");
            again.arg(format!("--config-file={}", session.display())).arg("--").arg(std::env::current_exe().unwrap());
            if service == "without D-Bus" {
                again = Command::new(std::env::current_exe().unwrap());
                again.env_remove("DBUS_SESSION_BUS_ADDRESS").env_remove("XDG_RUNTIME_DIR").env("DISPLAY", ":77");
            }
            let output = again
                .args(["--exact", "mcp_http::tests::on_linux_a_missing_or_empty_keychain_service_allows_a_rotation_and_a_broken_one_does_not"])
                .env("MYOKR_TEST_KEYCHAIN_SERVICE", service)
                .output()
                .unwrap();
            let _ = fs::remove_dir_all(&dir);
            let report = String::from_utf8_lossy(&output.stdout);
            assert!(report.contains("1 passed"), "{service}: {report}");
        }
    }

    #[tokio::test]
    async fn the_write_bridge_stays_closed_while_the_server_keeps_edits_off() {
        let desktop = Desktop::new();
        desktop.start(true, false).await.unwrap();

        let refused = desktop.open_write_bridge().await.unwrap_err();

        assert!(refused.contains("Allow AI edits"), "{refused}");
        assert!(!desktop.write_bridge_is_published());

        stop_http(&desktop.http, &desktop.bridge);
        desktop.open_write_bridge().await.unwrap();
        assert!(desktop.write_bridge_is_published());
    }

    #[test]
    fn host_and_browser_header_guards_match_streamable_http_contract() {
        let mut h = HeaderMap::new();
        h.insert(http::header::HOST, "127.0.0.1:47821".parse().unwrap());
        assert!(has_valid_http_host(&h, 47821));
        assert!(!has_forbidden_http_mcp_headers(&h));

        h.insert("sec-fetch-mode", "cors".parse().unwrap());
        assert!(!has_forbidden_http_mcp_headers(&h));

        let mut h_local = HeaderMap::new();
        h_local.insert(http::header::HOST, "localhost:47821".parse().unwrap());
        assert!(has_valid_http_host(&h_local, 47821));

        let mut h_bad = HeaderMap::new();
        h_bad.insert(http::header::HOST, "evil.example:47821".parse().unwrap());
        assert!(!has_valid_http_host(&h_bad, 47821));

        let mut h_origin = HeaderMap::new();
        h_origin.insert("origin", "https://evil.example".parse().unwrap());
        assert!(has_forbidden_http_mcp_headers(&h_origin));

        let mut h_site = HeaderMap::new();
        h_site.insert("sec-fetch-site", "cross-site".parse().unwrap());
        assert!(has_forbidden_http_mcp_headers(&h_site));
    }

    #[test]
    fn auth_enforces_header_and_opt_in_query_token() {
        let token = "a".repeat(64);
        let mut headers = HeaderMap::new();
        headers.insert(
            http::header::AUTHORIZATION,
            format!("Bearer {token}").parse().unwrap(),
        );
        assert!(verify_http_auth(&headers, None, &token, false));
        assert!(!verify_http_auth(&headers, None, &"c".repeat(64), false));

        let empty = HeaderMap::new();
        let query = format!("token={token}");
        assert!(!verify_http_auth(&empty, Some(&query), &token, false));
        assert!(verify_http_auth(&empty, Some(&query), &token, true));
        let dup_query = format!("token={token}&token={token}");
        assert!(!verify_http_auth(&empty, Some(&dup_query), &token, true));
    }

    #[test]
    fn permission_gate_default_denies_unknown_write_and_delete_sub_ops() {
        let read_call = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "plan_list_cycles", "arguments": {} }
        });
        assert!(check_jsonrpc_permissions(&read_call, true, false, false).is_none());
        let read_blocked = check_jsonrpc_permissions(&read_call, false, false, false).unwrap();
        assert_eq!(read_blocked["result"]["isError"], true);

        let write_call = json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "tools/call",
            "params": { "name": "plan_create_task", "arguments": { "title": "X" } }
        });
        assert_eq!(
            check_jsonrpc_permissions(&write_call, true, false, false).unwrap()["result"]["isError"],
            true
        );
        assert!(check_jsonrpc_permissions(&write_call, true, true, false).is_none());

        let del_call = json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": { "name": "plan_delete_task", "arguments": { "taskId": "t1", "confirm": true } }
        });
        assert_eq!(
            check_jsonrpc_permissions(&del_call, true, true, false).unwrap()["result"]["isError"],
            true
        );
        assert!(check_jsonrpc_permissions(&del_call, true, true, true).is_none());

        let reset_call = json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": { "name": "focus_update_day_plan", "arguments": { "action": "reset_auto", "confirm": true } }
        });
        assert_eq!(
            check_jsonrpc_permissions(&reset_call, true, true, false).unwrap()["result"]["isError"],
            true
        );
        assert!(check_jsonrpc_permissions(&reset_call, true, true, true).is_none());

        let prompt_call = json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "prompts/get",
            "params": { "name": "daily_plan" }
        });
        assert!(check_jsonrpc_permissions(&prompt_call, true, false, false).is_none());
        assert_eq!(
            check_jsonrpc_permissions(&prompt_call, false, true, true).unwrap()["error"]["code"],
            -32000
        );
    }

    #[test]
    fn http_discovery_file_writes_private_and_cleans_only_if_owned() {
        let dir = std::env::temp_dir().join(format!("myokr-http-disc-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let path = dir.join(HTTP_DISCOVERY_FILENAME);
        let tok = "f".repeat(64);
        write_http_discovery_atomic(&path, 47821, &tok).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        let parsed: HttpDiscoveryFile = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(parsed.port, 47821);
        assert_eq!(parsed.token, tok);
        assert_eq!(parsed.pid, std::process::id());

        // Foreign PID file must not be removed.
        let foreign = serde_json::to_vec(&HttpDiscoveryFile {
            version: 1,
            port: 47822,
            pid: std::process::id() + 99999,
            token: tok.clone(),
        })
        .unwrap();
        fs::write(&path, foreign).unwrap();
        cleanup_http_discovery_if_owned(&path);
        assert!(path.exists());

        // Own PID file is removed cleanly.
        write_http_discovery_atomic(&path, 47821, &tok).unwrap();
        cleanup_http_discovery_if_owned(&path);
        assert!(!path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// Plays the WebView: gets each envelope as the JSON that crosses the IPC
    /// channel, and answers through the command the WebView invokes.
    fn connect_webview(
        app: &tauri::App<tauri::test::MockRuntime>,
        state: Arc<McpHttpState>,
        answer: impl Fn(Value) -> Value + Send + Sync + 'static,
    ) {
        app.manage(state);
        let handle = app.handle().clone();
        let channel = Channel::new(move |message| {
            let InvokeResponseBody::Json(envelope) = message else {
                panic!("an envelope must cross the channel as JSON");
            };
            let response = answer(serde_json::from_str(&envelope).unwrap());
            mcp_http_response(handle.state(), serde_json::from_value(response).unwrap());
            Ok(())
        });
        mcp_http_webview_ready(app.state(), channel);
    }

    fn webview_dispatcher(
        app: &tauri::App<tauri::test::MockRuntime>,
        answer: impl Fn(Value) -> Value + Send + Sync + 'static,
    ) -> HttpDispatcher {
        let state = Arc::new(McpHttpState::default());
        connect_webview(app, state.clone(), answer);
        HttpDispatcher::WebView {
            channel: state.channel.clone(),
            pending: state.pending.clone(),
        }
    }

    /// The engine's answer to any request: which method it was asked for.
    fn echo_method(envelope: Value) -> Value {
        let request: Value = serde_json::from_str(envelope["body"].as_str().unwrap()).unwrap();
        let reply = json!({ "jsonrpc": "2.0", "id": request["id"], "result": { "heard": request["method"] } });
        json!({
            "requestId": envelope["requestId"],
            "status": 200,
            "contentType": "application/json",
            "body": reply.to_string(),
        })
    }

    /// Starts the bundled proxy from a copied config, as Claude Desktop would, on a
    /// machine whose home folder is `home`.
    fn run_proxy(launch: &mcp_bridge::McpLaunchSpec, home: &Path, line: &Value) -> Value {
        let mut child = Command::new(&launch.command)
            .args(&launch.args)
            .env_remove("MYOKR_MCP_HTTP_PATH")
            .env("HOME", home)
            .env("LOCALAPPDATA", home)
            .env("XDG_DATA_HOME", home)
            .envs(&launch.env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(child.stdin.take().unwrap(), "{line}").unwrap();
        let mut out = String::new();
        child.stdout.take().unwrap().read_to_string(&mut out).unwrap();
        child.wait().unwrap();
        serde_json::from_str(&out).unwrap_or_else(|e| panic!("{e}: proxy answered {out:?}"))
    }

    /// Reads one HTTP response off a raw connection: (status, head, body).
    async fn read_raw_response(stream: &mut TcpStream) -> (u16, String, Value) {
        let mut head = Vec::new();
        while !head.ends_with(b"\r\n\r\n") {
            head.push(stream.read_u8().await.expect("the server closed before answering"));
        }
        let head = String::from_utf8(head).unwrap().to_ascii_lowercase();
        let status = head.split(' ').nth(1).unwrap().parse().unwrap();
        let len: usize = head
            .lines()
            .find_map(|l| l.strip_prefix("content-length: "))
            .map_or(0, |v| v.parse().unwrap());
        let mut body = vec![0u8; len];
        stream.read_exact(&mut body).await.unwrap();
        (status, head, serde_json::from_slice(&body).unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn hello_proves_the_server_holds_the_token_on_a_connection_that_stays_open() {
        let last_request_ms = Arc::new(AtomicU64::new(0));
        let (port, token, _server) = serve(|cfg| {
            // The proof covers the port the server believes it is on, so pin that one.
            cfg.port = 47821;
            cfg.last_request_ms = last_request_ms.clone();
        })
        .await;

        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream
            .write_all(b"GET /v1/hello?nonce=00112233445566778899aabbccddeeff HTTP/1.1\r\nHost: 127.0.0.1:47821\r\n\r\n")
            .await
            .unwrap();
        let (status, _, body) = read_raw_response(&mut stream).await;
        assert_eq!(status, 200);
        // Both ends of this one connection and the question.
        let client = stream.local_addr().unwrap();
        let signed = format!("myokr-http-hello:47821:{client}:00112233445566778899aabbccddeeff");
        let hmac = bytes_to_hex(&hmac_sha256(token.as_bytes(), signed.as_bytes()));
        assert_eq!(body, json!({ "version": 1, "hmac": hmac }));
        assert_eq!(last_request_ms.load(Ordering::Relaxed), 0, "a hello is not client activity");

        let call = r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#;
        let request = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:47821\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{call}",
            call.len()
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let (status, head, _) = read_raw_response(&mut stream).await;
        assert_eq!(status, 200);
        assert!(head.contains("connection: close"), "only a hello keeps the connection open:\n{head}");
    }

    #[tokio::test]
    async fn a_second_hello_ends_the_connection() {
        let (port, _, _server) = serve(|_| {}).await;
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let hello = format!("GET /v1/hello?nonce=00112233445566778899aabbccddeeff HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n");

        stream.write_all(hello.as_bytes()).await.unwrap();
        let (status, head, _) = read_raw_response(&mut stream).await;
        assert_eq!(status, 200);
        assert!(!head.contains("connection: close"), "{head}");

        stream.write_all(hello.as_bytes()).await.unwrap();
        let (_, head, _) = read_raw_response(&mut stream).await;
        assert!(head.contains("connection: close"), "{head}");
        assert_eq!(stream.read(&mut [0; 1]).await.unwrap(), 0, "the server hangs up");
    }

    /// One sample of each kind of message Rust and the WebView exchange. The
    /// engine's Playwright spec replays the same file from the other side.
    const WIRE_SAMPLES: &str = include_str!("../../tests/fixtures/mcp-http-wire.json");

    #[tokio::test]
    async fn requests_reach_the_webview_and_its_answers_come_back_as_the_shared_samples_say() {
        for sample in serde_json::from_str::<Vec<Value>>(WIRE_SAMPLES).unwrap() {
            let (name, expected, reply) = (&sample["name"], &sample["envelope"], sample["reply"].clone());
            let app = tauri::test::mock_app();
            let received = Arc::new(Mutex::new(Value::Null));
            let (log, answer) = (received.clone(), reply.clone());
            let dispatcher = webview_dispatcher(&app, move |mut envelope| {
                let fields = envelope.as_object_mut().unwrap();
                let mut answer = answer.clone();
                answer["requestId"] = fields.remove("requestId").unwrap();
                // 12 s, less what a busy machine has used up. Rust itself waits for 15 s.
                let left = fields.remove("deadlineEpochMs").unwrap().as_u64().unwrap() - now_epoch_ms();
                assert!((6_000..=12_000).contains(&left), "{left} ms");
                *log.lock().unwrap() = envelope;
                answer
            });
            let (port, token, _server) = serve(|cfg| {
                cfg.dispatcher = dispatcher;
                cfg.delete_authority =
                    DeleteAuthority::Fixed(Arc::new(AtomicBool::new(expected["deleteEnabled"] == true)));
                let mut auth = cfg.auth.lock().unwrap();
                (auth.allow_read, auth.allow_write) = (expected["readEnabled"] == true, true);
            })
            .await;

            let body = expected["body"].as_str().unwrap();
            let protocol = expected["protocolVersion"]
                .as_str()
                .map(|v| format!("Mcp-Protocol-Version: {v}\r\n"))
                .unwrap_or_default();
            let request = format!(
                "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nAccept: {}\r\n{protocol}Content-Length: {}\r\n\r\n{body}",
                expected["accept"].as_str().unwrap(),
                body.len()
            );
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            stream.write_all(request.as_bytes()).await.unwrap();
            let (status, head, body) = read_raw_response(&mut stream).await;

            assert_eq!(&*received.lock().unwrap(), expected, "{name}");
            assert_eq!(status, reply["status"], "{name}");
            let expected_body = serde_json::from_str(reply["body"].as_str().unwrap());
            assert_eq!(body, expected_body.unwrap_or(Value::Null), "{name}");
            if !body.is_null() {
                let content_type = head.lines().find_map(|line| line.strip_prefix("content-type: "));
                assert_eq!(content_type, reply["contentType"].as_str(), "{name}");
            }
        }
    }

    /// Runs a server on a free port until the last field is dropped. It answers every
    /// read at once and allows nothing else, unless `adjust` changes that.
    async fn serve(adjust: impl FnOnce(&mut HttpServerConfig)) -> (u16, String, oneshot::Sender<()>) {
        let token = "0123456789abcdef".repeat(4);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let mut cfg = test_server_cfg(port, &token, true, false, false, Arc::default());
        adjust(&mut cfg);
        let (stop, stopped) = oneshot::channel();
        tokio::spawn(run_public_accept_loop(listener, cfg, stopped));
        (port, token, stop)
    }

    /// Sends one body to a running server and returns (HTTP status, reply).
    async fn call(port: u16, token: &str, body: &Value) -> (u16, Value) {
        let body = Bytes::from(body.to_string());
        let (status, _, reply) =
            local_http_post(port, token, "application/json, text/event-stream", body).await.unwrap();
        (status.as_u16(), serde_json::from_slice(&reply).unwrap_or(Value::Null))
    }

    #[tokio::test]
    async fn a_batch_holding_a_blocked_call_runs_nothing_and_answers_every_id() {
        let app = tauri::test::mock_app();
        let ran = Arc::new(Mutex::new(Vec::new()));
        let log = ran.clone();
        let dispatcher = webview_dispatcher(&app, move |envelope| {
            log.lock().unwrap().push(envelope["body"].clone());
            json!({ "requestId": envelope["requestId"], "status": 200, "contentType": "application/json", "body": "{}" })
        });
        let (port, token, _server) = serve(|cfg| cfg.dispatcher = dispatcher).await;

        let (status, reply) = call(
            port,
            &token,
            &json!([
                { "jsonrpc": "2.0", "id": "read", "method": "tools/call", "params": { "name": "plan_list_cycles" } },
                { "jsonrpc": "2.0", "id": "edit", "method": "tools/call", "params": { "name": "plan_create_task" } },
                { "jsonrpc": "2.0", "method": "notifications/initialized" },
                { "jsonrpc": "2.0", "id": 4, "method": "tools/list" },
            ]),
        )
        .await;

        assert_eq!(status, 200);
        let replies = reply.as_array().unwrap();
        let ids: Vec<&Value> = replies.iter().map(|r| &r["id"]).collect();
        assert_eq!(ids, [&json!("read"), &json!("edit"), &json!(4)]);
        let reason = |i: usize| replies[i]["error"]["message"].as_str().unwrap_or_else(|| {
            assert_eq!(replies[i]["result"]["isError"], true, "{}", replies[i]);
            replies[i]["result"]["content"][0]["text"].as_str().unwrap()
        });
        assert!(reason(0).contains("Nothing in this batch ran"), "{}", reason(0));
        assert!(reason(1).contains("AI edits are disabled"), "{}", reason(1));
        assert!(reason(2).contains("Nothing in this batch ran"), "{}", reason(2));
        assert!(ran.lock().unwrap().is_empty(), "part of a refused batch ran");
    }

    fn create_task(id: u32) -> Value {
        let params = json!({ "name": "plan_create_task", "arguments": { "title": "Call Mai" } });
        json!({ "jsonrpc": "2.0", "id": id, "method": "tools/call", "params": params })
    }

    /// Sends a request without its body and returns once the server is waiting for
    /// that, which `finish` sends.
    async fn begin(port: u16, path: &str, token: &str, body: &Value) -> (TcpStream, String) {
        let body = body.to_string();
        let head = format!(
            "POST {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nExpect: 100-continue\r\n\r\n",
            body.len()
        );
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        stream.write_all(head.as_bytes()).await.unwrap();
        assert_eq!(read_raw_response(&mut stream).await.0, 100);
        (stream, body)
    }

    async fn finish((mut stream, body): (TcpStream, String)) -> (u16, Value) {
        stream.write_all(body.as_bytes()).await.unwrap();
        let (status, _, reply) = read_raw_response(&mut stream).await;
        (status, reply)
    }

    /// Every tool, by what it needs. The engine's spec compares this file with `tools/list`.
    const TOOLS: &str = include_str!("../../tests/fixtures/mcp-tools.json");

    #[tokio::test]
    async fn the_running_server_allows_what_the_switches_show_and_nothing_else() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        connect_webview(&app, desktop.http.clone(), echo_method);
        let tools: HashMap<&str, Vec<&str>> = serde_json::from_str(TOOLS).unwrap();

        desktop.start(false, true).await.unwrap();
        for tool in &tools["read"] {
            let refusal = desktop.use_tool(tool).await.expect_err(tool);
            assert!(refusal.contains("Turn on Allow AI reads"), "{tool}: {refusal}");
        }
        for tool in &tools["write"] {
            desktop.use_tool(tool).await.expect(tool);
        }
        for tool in &tools["delete"] {
            let refusal = desktop.use_tool(tool).await.expect_err(tool);
            assert!(refusal.contains("Turn on Allow AI to delete items"), "{tool}: {refusal}");
        }

        mcp_bridge::apply_delete_enabled(&desktop.bridge, true).unwrap();
        for tool in &tools["delete"] {
            desktop.use_tool(tool).await.expect(tool);
        }

        desktop.set_permissions(true, false).await;
        for tool in &tools["read"] {
            desktop.use_tool(tool).await.expect(tool);
        }
        for tool in [&tools["write"][..], &tools["delete"], &["a_tool_rust_does_not_know"]].concat() {
            let refusal = desktop.use_tool(tool).await.expect_err(tool);
            assert!(refusal.contains("Turn on Allow AI edits"), "{tool}: {refusal}");
        }
    }

    /// The engine's JSON-RPC library finds this tool's name on the prototype.
    #[tokio::test]
    async fn a_tool_call_whose_name_is_hidden_never_reaches_the_engine() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        connect_webview(&app, desktop.http.clone(), echo_method);
        desktop.start(false, true).await.unwrap();
        let params = json!({ "__proto__": { "name": "focus_get_day_plan", "arguments": {} } });
        let hidden = json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": params });
        let token = desktop.published_token();

        let (_, alone) = call(desktop.port, &token, &hidden).await;
        let (_, batch) = call(desktop.port, &token, &json!([hidden])).await;

        assert_eq!((&alone["id"], &alone["error"]["code"]), (&json!(1), &json!(-32602)), "{alone}");
        assert_eq!(batch, json!([alone]));
    }

    #[tokio::test]
    async fn a_token_in_the_url_works_only_while_settings_allow_it() {
        let desktop = Desktop::new();
        desktop.start(true, false).await.unwrap();
        let token = desktop.published_token();
        let ping = pings(1).to_string();
        let accepted = || async {
            let mut stream = TcpStream::connect(("127.0.0.1", desktop.port)).await.unwrap();
            let request = format!(
                "POST /mcp?token={token} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Length: {}\r\n\r\n{ping}",
                desktop.port,
                ping.len()
            );
            stream.write_all(request.as_bytes()).await.unwrap();
            read_raw_response(&mut stream).await.0 != 401
        };
        let allow = |allowed: bool| {
            set_http_permissions(&desktop.http, &desktop.bridge, desktop.paths().bridge, true, false, allowed)
        };

        assert!(!accepted().await);
        allow(true).await.unwrap();
        assert!(accepted().await);
        allow(false).await.unwrap();
        assert!(!accepted().await);
    }

    #[tokio::test]
    async fn test_connection_reports_what_the_engine_really_answered() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        let result = || async { test_connection(&desktop.http).await.unwrap() };
        assert_eq!(result().await.error.unwrap(), "Local MCP server is not running.");

        desktop.start(true, false).await.unwrap();
        let without_webview = result().await;
        assert_eq!(without_webview.error.unwrap(), "Initialize returned HTTP 503.");

        connect_webview(&app, desktop.http.clone(), echo_method);
        let without_tools = result().await;
        assert_eq!((without_tools.ok, without_tools.tool_count), (false, None));

        connect_webview(&app, desktop.http.clone(), |envelope| {
            let mut answer = echo_method(envelope);
            answer["body"] = json!({ "jsonrpc": "2.0", "id": 1, "result": { "tools": [{}, {}] } }).to_string().into();
            answer
        });
        let working = result().await;
        assert_eq!((working.ok, working.tool_count, working.error), (true, Some(2), None));
    }

    #[tokio::test]
    async fn a_write_still_arriving_when_the_server_stops_does_not_run() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        let ran = Arc::new(AtomicBool::new(false));
        let flag = ran.clone();
        connect_webview(&app, desktop.http.clone(), move |envelope| {
            flag.store(true, Ordering::Relaxed);
            echo_method(envelope)
        });
        desktop.start(true, true).await.unwrap();
        let half_sent = desktop.begin(&create_task(1)).await;

        stop_http(&desktop.http, &desktop.bridge);

        let (status, reply) = finish(half_sent).await;
        assert!(!ran.load(Ordering::Relaxed), "the write ran after the user pressed Stop");
        assert_eq!((status, &reply["error"]), (503, &json!("Local MCP server is stopped.")));
        assert!(!desktop.paths().http.exists() && !desktop.write_bridge_is_published());
    }

    #[tokio::test]
    async fn a_write_still_arriving_when_the_token_is_rotated_does_not_run() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        connect_webview(&app, desktop.http.clone(), echo_method);
        desktop.start(true, true).await.unwrap();
        let half_sent = desktop.begin(&create_task(1)).await;

        desktop.rotate().await.unwrap();

        assert_eq!(finish(half_sent).await.0, 401);
    }

    #[tokio::test]
    async fn turning_edits_off_closes_the_write_bridge_and_blocks_a_write_still_arriving() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        let ran = Arc::new(AtomicBool::new(false));
        let flag = ran.clone();
        connect_webview(&app, desktop.http.clone(), move |envelope| {
            flag.store(true, Ordering::Relaxed);
            echo_method(envelope)
        });
        desktop.start(true, false).await.unwrap();
        assert!(desktop.set_permissions(true, true).await.allow_write);
        assert!(desktop.write_bridge_is_published());
        let half_sent = desktop.begin(&create_task(1)).await;

        assert!(!desktop.set_permissions(true, false).await.allow_write);

        let (status, reply) = finish(half_sent).await;
        assert!(!desktop.write_bridge_is_published());
        assert!(!ran.load(Ordering::Relaxed), "the write ran after edits were turned off");
        assert_eq!((status, &reply["result"]["isError"]), (200, &json!(true)), "{reply}");
    }

    /// The Node CLI's writes arrive there. Both servers close when edits are turned off.
    #[tokio::test]
    async fn a_write_still_arriving_at_the_older_bridge_when_edits_are_turned_off_does_not_run() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        app.manage(desktop.bridge.clone());
        let ran = Arc::new(AtomicBool::new(false));
        let flag = ran.clone();
        let webview = Channel::new(move |_| {
            flag.store(true, Ordering::Relaxed);
            Ok(())
        });
        mcp_bridge::mcp_webview_ready(app.state(), webview);
        desktop.start(true, true).await.unwrap();
        let (port, token) = desktop.published_write_bridge();
        let write = json!({ "op": "plan_create_task", "params": { "title": "Call Mai" } });
        let half_sent = begin(port, "/v1/write", &token, &write).await;

        desktop.set_permissions(true, false).await;

        let (status, reply) = finish(half_sent).await;
        assert!(!ran.load(Ordering::Relaxed), "the write ran after edits were turned off");
        assert_eq!((status, &reply["code"]), (503, &json!("BRIDGE_STOPPED")));
    }

    /// Both servers go by the one switch in Settings.
    #[tokio::test]
    async fn a_delete_still_arriving_when_deletes_are_turned_off_does_not_run() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        let ran = Arc::new(AtomicBool::new(false));
        let (flag, bridge_flag) = (ran.clone(), ran.clone());
        connect_webview(&app, desktop.http.clone(), move |envelope| {
            flag.store(true, Ordering::Relaxed);
            echo_method(envelope)
        });
        app.manage(desktop.bridge.clone());
        let webview = Channel::new(move |_| {
            bridge_flag.store(true, Ordering::Relaxed);
            Ok(())
        });
        mcp_bridge::mcp_webview_ready(app.state(), webview);
        desktop.start(true, true).await.unwrap();
        mcp_bridge::apply_delete_enabled(&desktop.bridge, true).unwrap();
        let task = json!({ "taskId": "t1", "confirm": true });
        let call = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "tools/call",
            "params": { "name": "plan_delete_task", "arguments": task }
        });
        let write = json!({ "op": "plan_delete_task", "params": task });
        let (port, token) = desktop.published_write_bridge();
        let half_sent = desktop.begin(&call).await;
        let half_sent_to_bridge = begin(port, "/v1/write", &token, &write).await;

        mcp_bridge::apply_delete_enabled(&desktop.bridge, false).unwrap();

        let (status, reply) = finish(half_sent).await;
        let (bridge_status, refusal) = finish(half_sent_to_bridge).await;
        assert!(!ran.load(Ordering::Relaxed), "a delete ran after deletes were turned off");
        assert_eq!((status, &reply["result"]["isError"]), (200, &json!(true)), "{reply}");
        assert_eq!((bridge_status, &refusal["code"]), (403, &json!("DELETE_DISABLED")));
    }

    #[tokio::test]
    async fn two_writes_at_once_at_the_older_bridge_each_get_their_own_answer() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        app.manage(desktop.bridge.clone());
        let (received, mut envelopes) = tokio::sync::mpsc::unbounded_channel();
        let webview = Channel::new(move |message| {
            received.send(message.deserialize::<Value>().unwrap()).unwrap();
            Ok(())
        });
        mcp_bridge::mcp_webview_ready(app.state(), webview);
        desktop.start(true, true).await.unwrap();
        let create = |title: &'static str| {
            let (port, token) = desktop.published_write_bridge();
            let write = json!({ "op": "plan_create_task", "params": { "title": title } });
            tokio::spawn(async move { finish(begin(port, "/v1/write", &token, &write).await).await.1 })
        };
        let first = create("Call Mai");
        let first_envelope = envelopes.recv().await.unwrap();
        let second = create("Water the plants");
        let second_envelope = envelopes.recv().await.unwrap();

        for envelope in [second_envelope, first_envelope] {
            let result = json!({ "requestId": envelope["requestId"], "ok": true, "data": envelope["params"] });
            mcp_bridge::mcp_write_response(app.state(), serde_json::from_value(result).unwrap());
        }

        assert_eq!(first.await.unwrap()["data"], json!({ "title": "Call Mai" }));
        assert_eq!(second.await.unwrap()["data"], json!({ "title": "Water the plants" }));
    }

    #[tokio::test]
    async fn a_write_cut_off_at_the_older_bridge_is_not_reported_as_undone() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        app.manage(desktop.bridge.clone());
        // A WebView that has the write and is still working on it.
        let (received, mut envelopes) = tokio::sync::mpsc::unbounded_channel();
        let webview = Channel::new(move |_| {
            received.send(()).unwrap();
            Ok(())
        });
        mcp_bridge::mcp_webview_ready(app.state(), webview);
        desktop.start(true, true).await.unwrap();
        let (port, token) = desktop.published_write_bridge();
        let write = json!({ "op": "plan_create_task", "params": { "title": "Call Mai" } });
        let client = tokio::spawn(async move { finish(begin(port, "/v1/write", &token, &write).await).await });
        envelopes.recv().await.unwrap();

        desktop.set_permissions(true, false).await;

        let (status, reply) = client.await.unwrap();
        let message = reply["error"].as_str().unwrap();
        // Any other status than 503 would end the CLI's reads of the Day plan as well.
        assert_eq!(status, 503);
        assert!(message.contains("check myOKR to verify whether it applied before retrying"), "{message}");
    }

    #[tokio::test]
    async fn a_request_whose_client_left_is_forgotten() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        app.manage(desktop.http.clone());
        // A WebView that never answers.
        mcp_http_webview_ready(app.state(), Channel::new(|_| Ok(())));
        desktop.start(true, true).await.unwrap();
        let waiting = || desktop.http.pending.lock().unwrap().len();
        let (mut stream, body) = desktop.begin(&create_task(1)).await;
        stream.write_all(body.as_bytes()).await.unwrap();
        until(|| waiting() == 1).await;

        drop(stream);

        let forgotten = tokio::time::timeout(Duration::from_secs(5), until(|| waiting() == 0));
        assert!(forgotten.await.is_ok(), "it stays in memory until the server stops");
    }

    /// Clients number their requests alike, and the engine may finish a later one first.
    #[tokio::test]
    async fn clients_that_use_the_same_id_each_get_their_own_answer() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        app.manage(desktop.http.clone());
        let (received, mut envelopes) = tokio::sync::mpsc::unbounded_channel();
        mcp_http_webview_ready(
            app.state(),
            Channel::new(move |message| {
                received.send(message.deserialize::<Value>().unwrap()).unwrap();
                Ok(())
            }),
        );
        desktop.start(true, true).await.unwrap();
        let ask = |method: &'static str| {
            let (port, token) = (desktop.port, desktop.published_token());
            let body = json!({ "jsonrpc": "2.0", "id": 1, "method": method });
            tokio::spawn(async move { call(port, &token, &body).await.1 })
        };
        let first = ask("tools/list");
        let first_envelope = envelopes.recv().await.unwrap();
        let second = ask("prompts/list");
        let second_envelope = envelopes.recv().await.unwrap();

        for envelope in [second_envelope, first_envelope] {
            mcp_http_response(app.state(), serde_json::from_value(echo_method(envelope)).unwrap());
        }

        assert_eq!(first.await.unwrap()["result"], json!({ "heard": "tools/list" }));
        assert_eq!(second.await.unwrap()["result"], json!({ "heard": "prompts/list" }));
    }

    #[tokio::test]
    async fn a_write_cut_off_by_stopping_the_server_is_not_reported_as_undone() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        app.manage(desktop.http.clone());
        // A WebView that has the write and is still working on it.
        let (received, mut envelopes) = tokio::sync::mpsc::unbounded_channel();
        mcp_http_webview_ready(
            app.state(),
            Channel::new(move |message| {
                received.send(message.deserialize::<Value>().unwrap()).unwrap();
                Ok(())
            }),
        );
        desktop.start(true, true).await.unwrap();
        let (port, token) = (desktop.port, desktop.published_token());
        let client = tokio::spawn(async move { call(port, &token, &create_task(1)).await });
        let envelope = envelopes.recv().await.unwrap();

        stop_http(&desktop.http, &desktop.bridge);

        let (_, reply) = client.await.unwrap();
        let message = reply["error"]["message"].as_str().unwrap();
        assert!(message.contains("check myOKR to verify whether it applied before retrying"), "{message}");
        // The write still finishes. Nobody is left to hear about it.
        mcp_http_response(app.state(), serde_json::from_value(echo_method(envelope)).unwrap());
    }

    #[tokio::test]
    async fn a_write_the_webview_never_answers_is_not_reported_as_undone() {
        let app = tauri::test::mock_app();
        let state = Arc::new(McpHttpState::default());
        app.manage(state.clone());
        mcp_http_webview_ready(app.state(), Channel::new(|_| Ok(())));
        let (port, token, _server) = serve(|cfg| {
            cfg.auth.lock().unwrap().allow_write = true;
            cfg.webview_timeout = Duration::from_millis(50);
            cfg.dispatcher =
                HttpDispatcher::WebView { channel: state.channel.clone(), pending: state.pending.clone() };
        })
        .await;

        let (status, reply) = call(port, &token, &create_task(1)).await;

        let message = reply["error"]["message"].as_str().unwrap();
        assert_eq!(status, 504);
        assert!(message.contains("check myOKR to verify whether it applied before retrying"), "{message}");
        assert!(state.pending.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_page_behind_another_host_name_and_a_body_over_256_kb_are_turned_away() {
        let (port, token, _server) = serve(|_| {}).await;
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let request = format!(
            "POST /mcp HTTP/1.1\r\nHost: evil.example:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: 2\r\n\r\n{{}}"
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        assert_eq!(read_raw_response(&mut stream).await.0, 403);

        // The quotes around the text make up the rest of the 262,144 bytes.
        let biggest = Value::String("x".repeat(262_142));
        assert_eq!(call(port, &token, &biggest).await.0, 200);
        let too_big = Value::String("x".repeat(262_143));
        assert_eq!(call(port, &token, &too_big).await.0, 413);
    }

    fn pings(calls: usize) -> Value {
        vec![json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" }); calls].into()
    }

    #[tokio::test]
    async fn a_33rd_connection_is_turned_away_until_another_one_closes() {
        // Silent connections stay open for the whole test.
        let (port, token, _server) = serve(|cfg| cfg.header_read_timeout = Duration::from_secs(60)).await;
        let ping = || {
            let body = Bytes::from(pings(1).to_string());
            local_http_post(port, &token, "application/json, text/event-stream", body)
        };
        let mut open = Vec::new();
        for _ in 0..32 {
            open.push(TcpStream::connect(("127.0.0.1", port)).await.unwrap());
        }

        assert!(ping().await.is_err());

        open.pop();
        let served = async {
            while ping().await.is_err() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(5), served).await.expect("a closed connection kept its place");
    }

    /// 32 of them would shut everybody else out.
    #[tokio::test]
    async fn a_caller_that_stops_sending_loses_its_connection() {
        let (brief, soon) = (Duration::from_millis(50), Duration::from_secs(5));
        let (port, _, _server) = serve(|cfg| cfg.header_read_timeout = brief).await;
        let mut silent = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let closed = tokio::time::timeout(soon, silent.read_u8()).await;
        assert!(closed.expect("it is still connected").is_err());

        let (port, token, _server) = serve(|cfg| cfg.body_read_timeout = brief).await;
        let (mut half_sent, _) = begin(port, "/mcp", &token, &pings(1)).await;
        let reply = tokio::time::timeout(soon, read_raw_response(&mut half_sent)).await;
        assert_eq!(reply.expect("it is still connected").0, 408);
    }

    /// Runs itself again in a process of its own, which can run out of file handles
    /// without disturbing the other tests.
    #[cfg(unix)]
    #[test]
    fn running_out_of_file_handles_does_not_end_the_server() {
        if std::env::var_os("MYOKR_TEST_FEW_HANDLES").is_none() {
            let output = Command::new("sh")
                .args(["-c", r#"ulimit -n 64 && exec "$0" --exact "$1""#])
                .arg(std::env::current_exe().unwrap())
                .arg("mcp_http::tests::running_out_of_file_handles_does_not_end_the_server")
                .env("MYOKR_TEST_FEW_HANDLES", "1")
                .output()
                .unwrap();
            let report = String::from_utf8_lossy(&output.stdout);
            assert!(report.contains("1 passed"), "{report}");
            return;
        }
        tokio::runtime::Runtime::new().unwrap().block_on(async {
            let (port, token, _server) = serve(|_| {}).await;
            let socket = tokio::net::TcpSocket::new_v4().unwrap();
            let mut handles = Vec::new();
            while let Ok(handle) = fs::File::open("/dev/null") {
                handles.push(handle);
            }
            // The OS connects this one, but the server has no handle left to accept it.
            let _waiting = socket.connect(SocketAddr::from(([127, 0, 0, 1], port))).await.unwrap();
            tokio::time::sleep(Duration::from_millis(100)).await;
            drop(handles);

            assert_eq!(call(port, &token, &pings(1)).await.0, 200);
        });
    }

    #[tokio::test]
    async fn a_minute_allows_120_calls_counting_each_one_in_a_batch() {
        let (port, token, _server) = serve(|_| {}).await;
        assert_eq!(call(port, &token, &pings(100)).await.0, 200);
        assert_eq!(call(port, &token, &pings(20)).await.0, 200);
        let (status, reply) = call(port, &token, &json!({ "jsonrpc": "2.0", "id": 1, "method": "ping" })).await;
        assert_eq!((status, &reply["error"]), (429, &json!("Rate limit exceeded.")));

        let (port, token, _server) = serve(|_| {}).await;
        assert_eq!(call(port, &token, &pings(100)).await.0, 200);
        assert_eq!(call(port, &token, &pings(21)).await.0, 429);
    }

    #[tokio::test]
    async fn calls_stop_counting_after_a_minute() {
        let status_after = |seconds: u64| async move {
            let spent = vec![Instant::now() - Duration::from_secs(seconds); 120];
            let (port, token, _server) =
                serve(|cfg| cfg.rate_limiter.lock().unwrap().calls = spent.into()).await;
            call(port, &token, &pings(1)).await.0
        };
        assert_eq!(status_after(30).await, 429);
        assert_eq!(status_after(61).await, 200);
    }

    /// One call frees up in ten seconds and 20 more in half a minute, but the batch needs
    /// room for 100.
    #[tokio::test]
    async fn a_refused_batch_is_told_to_wait_until_all_of_it_fits() {
        let ago = |seconds| Instant::now() - Duration::from_secs(seconds);
        let spent = [vec![ago(50)], vec![ago(30); 20]].concat();
        let (port, token, _server) =
            serve(|cfg| cfg.rate_limiter.lock().unwrap().calls = spent.into()).await;
        let body = pings(100).to_string();
        let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let head = format!(
            "POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n",
            body.len()
        );
        stream.write_all((head + &body).as_bytes()).await.unwrap();

        let (status, head, _) = read_raw_response(&mut stream).await;

        let wait: u64 = head.lines().find_map(|l| l.strip_prefix("retry-after: ")).unwrap().parse().unwrap();
        assert_eq!(status, 429);
        assert!((21..=30).contains(&wait), "{wait}");
    }

    #[tokio::test]
    async fn callers_without_the_token_cannot_use_up_the_120_calls() {
        let (port, token, _server) = serve(|_| {}).await;

        for _ in 0..121 {
            assert_eq!(call(port, &"0".repeat(64), &pings(1)).await.0, 401);
        }

        assert_eq!(call(port, &token, &pings(1)).await.0, 200);
    }

    #[tokio::test]
    async fn a_batch_larger_than_the_engine_takes_is_refused_as_invalid_not_as_too_soon() {
        let (port, token, _server) = serve(|_| {}).await;

        let (status, reply) = call(port, &token, &pings(101)).await;

        assert_eq!((status, &reply["error"]["code"]), (400, &json!(-32600)));
    }

    /// Sends a request through the config that the program `app` offers when it publishes
    /// itself at `published_at`. An installed app publishes itself at `installed`.
    async fn ask_through_its_config(app: &Path, published_at: &Path, installed: &Path) -> Value {
        let home = app.parent().unwrap().to_path_buf();
        let info = mcp_bridge::runtime_info_for(app, &home, published_at, installed);
        let launch = info.launch.expect("the app does not find its proxy");
        let request = json!({ "jsonrpc": "2.0", "id": 9, "method": "tools/list" });
        tokio::task::spawn_blocking(move || run_proxy(&launch, &home, &request)).await.unwrap()
    }

    /// The whole path of a Claude Desktop request except the engine itself: copied
    /// config, bundled proxy, real server, IPC channel, and back.
    #[tokio::test]
    async fn a_copied_config_reaches_an_installed_app_and_one_that_publishes_itself_elsewhere() {
        let app = tauri::test::mock_app();
        let desktop = Desktop::new();
        connect_webview(&app, desktop.http.clone(), echo_method);
        desktop.start(true, false).await.unwrap();
        let answer = json!({ "jsonrpc": "2.0", "id": 9, "result": { "heard": "tools/list" } });
        let (home, elsewhere) = (&desktop.dir, desktop.paths().http);
        // The bundle puts the proxy next to the program.
        let exe = std::env::consts::EXE_SUFFIX;
        let proxy = format!("binaries/myokr-mcp-stdio-{}{exe}", env!("TAURI_ENV_TARGET_TRIPLE"));
        fs::copy(proxy, home.join(format!("myokr-mcp-stdio{exe}")))
            .expect("build the proxy with `npm run mcp:stdio:build`");
        let program = home.join("myokr");
        let data = if cfg!(target_os = "macos") { "Library/Application Support" } else { "" };
        let installed = home.join(data).join(mcp_bridge::RELEASE_RUNTIME_DIR).join(HTTP_DISCOVERY_FILENAME);

        assert_eq!(ask_through_its_config(&program, &elsewhere, &installed).await, answer);

        fs::create_dir_all(installed.parent().unwrap()).unwrap();
        fs::rename(&elsewhere, &installed).unwrap();
        assert_eq!(ask_through_its_config(&program, &installed, &installed).await, answer);
    }

    #[tokio::test]
    async fn hello_needs_a_nonce_and_keeps_the_front_door_guards() {
        let mut running = None;
        let (port, _, _server) = serve(|cfg| running = Some(cfg.auth.clone())).await;

        let hello = |query: &'static str, extra: &'static str| async move {
            let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
            let request = format!("GET /v1/hello{query} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n{extra}\r\n");
            stream.write_all(request.as_bytes()).await.unwrap();
            read_raw_response(&mut stream).await.0
        };
        let nonce = "?nonce=00112233445566778899aabbccddeeff";

        assert_eq!(hello(nonce, "").await, 200);
        assert_eq!(hello("", "").await, 400);
        assert_eq!(hello("?nonce=not-hex-not-hex-not-hex", "").await, 400);
        assert_eq!(hello(nonce, "Origin: https://evil.example\r\n").await, 403);
        running.unwrap().lock().unwrap().active = false;
        assert_eq!(hello(nonce, "").await, 503);
    }

    #[tokio::test]
    async fn a_new_token_and_the_delete_switch_count_from_the_next_request() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let delete_flag = Arc::new(AtomicBool::new(false));
        let cfg = test_server_cfg(port, &"a".repeat(64), true, true, false, delete_flag.clone());
        let auth = cfg.auth.clone();
        let (tx, rx) = oneshot::channel();
        tokio::spawn(run_public_accept_loop(listener, cfg, rx));

        let send = |token: String, body: Value| async move {
            local_http_post(
                port,
                &token,
                "application/json, text/event-stream",
                Bytes::from(serde_json::to_vec(&body).unwrap()),
            )
            .await
            .unwrap()
        };

        let (st, _, _) = send(
            "a".repeat(64),
            json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list", "params": {} }),
        )
        .await;
        assert_eq!(st, StatusCode::OK);

        // Delete blocked while delete_flag = false
        let (st, _, bytes) = send(
            "a".repeat(64),
            json!({
                "jsonrpc": "2.0",
                "id": 2,
                "method": "tools/call",
                "params": { "name": "plan_delete_task", "arguments": { "taskId": "t1", "confirm": true } }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap()["result"]["isError"], true);

        // Enabling delete allows it through with deleteEnabled=true in envelope
        delete_flag.store(true, Ordering::Relaxed);
        let (st, _, bytes) = send(
            "a".repeat(64),
            json!({
                "jsonrpc": "2.0",
                "id": 3,
                "method": "tools/call",
                "params": { "name": "plan_delete_task", "arguments": { "taskId": "t1", "confirm": true } }
            }),
        )
        .await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(serde_json::from_slice::<Value>(&bytes).unwrap()["result"]["deleteEnabled"], true);

        // Rotating token revokes old token instantly
        auth.lock().unwrap().token_hex = "d".repeat(64);
        let (old_st, _, _) = send(
            "a".repeat(64),
            json!({ "jsonrpc": "2.0", "id": 4, "method": "tools/list", "params": {} }),
        )
        .await;
        assert_eq!(old_st, StatusCode::UNAUTHORIZED);
        let (new_st, _, _) = send(
            "d".repeat(64),
            json!({ "jsonrpc": "2.0", "id": 5, "method": "tools/list", "params": {} }),
        )
        .await;
        assert_eq!(new_st, StatusCode::OK);

        let _ = tx.send(());
    }
}
