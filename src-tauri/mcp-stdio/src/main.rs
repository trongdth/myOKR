use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;

const MAX_REQUEST_BYTES: usize = 262_144; // what the app accepts: 256 KB
const MAX_STDIN_LINE_BYTES: usize = 4 * 1024 * 1024; // enough to find the ids in what it does not
const MAX_HTTP_RESPONSE_BYTES: usize = 4 * 1024 * 1024; // 4 MiB
const MAX_HTTP_HEAD_BYTES: u64 = 16 * 1024;
const MAX_HELLO_BYTES: usize = 1024;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const HELLO_TIMEOUT: Duration = Duration::from_secs(2);
const IO_TIMEOUT: Duration = Duration::from_secs(20);
const DISCOVERY_FILENAME: &str = "mcp-http.json";
const SERVER_UNAVAILABLE_MSG: &str =
    "Open myOKR and turn on Run local MCP server in Settings > AI & MCP.";
const UNVERIFIED_PEER_MSG: &str = "The program on myOKR's local port could not prove it is myOKR, so nothing was sent to it. Open myOKR and turn on Run local MCP server in Settings > AI & MCP.";
const TOO_LARGE_MSG: &str = "This request is larger than the 256 KB myOKR accepts, so it was not sent.";
const UNANSWERED_MSG: &str = "myOKR stopped responding before it answered. If this was a change, check myOKR to see whether it applied before trying again.";

#[derive(Debug, Clone, Deserialize)]
struct DiscoveryFile {
    port: u16,
    token: String,
}

#[derive(Debug)]
struct HttpResponse {
    status: u16,
    body: Vec<u8>,
}

fn discovery_path() -> Option<PathBuf> {
    if let Some(override_raw) = env::var_os("MYOKR_MCP_HTTP_PATH") {
        let trimmed = override_raw.to_string_lossy().trim().to_string();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            if p.extension().and_then(|e| e.to_str()) == Some("json") {
                return Some(p);
            }
            return Some(p.join(DISCOVERY_FILENAME));
        }
    }

    let dir_name = "com.trongdth.myokr.bridge";

    #[cfg(target_os = "macos")]
    {
        let home = env::var_os("HOME")?;
        Some(
            PathBuf::from(home)
                .join("Library")
                .join("Application Support")
                .join(dir_name)
                .join(DISCOVERY_FILENAME),
        )
    }

    #[cfg(target_os = "windows")]
    {
        let local_app_data = env::var_os("LOCALAPPDATA")?;
        Some(
            PathBuf::from(local_app_data)
                .join(dir_name)
                .join(DISCOVERY_FILENAME),
        )
    }

    #[cfg(all(unix, not(target_os = "macos")))]
    {
        if let Some(xdg) = env::var_os("XDG_DATA_HOME") {
            let s = xdg.to_string_lossy();
            if !s.trim().is_empty() {
                return Some(PathBuf::from(xdg).join(dir_name).join(DISCOVERY_FILENAME));
            }
        }
        let home = env::var_os("HOME")?;
        Some(
            PathBuf::from(home)
                .join(".local")
                .join("share")
                .join(dir_name)
                .join(DISCOVERY_FILENAME),
        )
    }
}

fn load_discovery(path: &PathBuf) -> Result<DiscoveryFile, String> {
    let raw = fs::read(path).map_err(|_| SERVER_UNAVAILABLE_MSG.to_string())?;
    let parsed: DiscoveryFile =
        serde_json::from_slice(&raw).map_err(|_| SERVER_UNAVAILABLE_MSG.to_string())?;
    if parsed.port < 1024 || parsed.token.trim().is_empty() {
        return Err(SERVER_UNAVAILABLE_MSG.to_string());
    }
    Ok(DiscoveryFile {
        port: parsed.port,
        token: parsed.token.trim().to_string(),
    })
}

fn read_chunked_body<R: BufRead>(reader: &mut R, max_bytes: usize) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .map_err(|e| format!("Failed reading chunk header: {e}"))?;
        if n == 0 {
            return Err("Unexpected EOF in chunked HTTP response.".into());
        }
        let size_hex = line
            .trim()
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let chunk_size = usize::from_str_radix(size_hex, 16)
            .map_err(|_| "Malformed chunk size in HTTP response.".to_string())?;
        if chunk_size == 0 {
            // Drain optional trailing headers until blank line.
            loop {
                line.clear();
                let m = reader.read_line(&mut line).unwrap_or(0);
                if m == 0 || line == "\r\n" || line == "\n" {
                    break;
                }
            }
            return Ok(out);
        }
        if out.len().saturating_add(chunk_size) > max_bytes {
            return Err("HTTP response exceeded maximum allowed size.".into());
        }
        let mut buf = vec![0u8; chunk_size];
        reader
            .read_exact(&mut buf)
            .map_err(|e| format!("Failed reading chunk body: {e}"))?;
        out.extend_from_slice(&buf);
        // Consume trailing CRLF after chunk payload.
        line.clear();
        let _ = reader.read_line(&mut line);
    }
}

/// Reads give up at one overall deadline, so a peer that answers a byte at a
/// time cannot hold the proxy.
struct DeadlineStream {
    stream: TcpStream,
    deadline: Instant,
}

impl Read for DeadlineStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        let left = self.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        // macOS refuses this once the other side has closed. The answer it sent before
        // that can still be read, and the timeout set earlier stays in force.
        let _ = self.stream.set_read_timeout(Some(left));
        self.stream.read(buf)
    }
}

struct ResponseHead {
    status: u16,
    content_length: Option<usize>,
    is_chunked: bool,
}

fn read_response_head<R: BufRead>(reader: &mut R) -> io::Result<ResponseHead> {
    let mut reader = reader.take(MAX_HTTP_HEAD_BYTES);
    let mut line = String::new();
    if reader.read_line(&mut line)? == 0 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "Empty HTTP response",
        ));
    }
    let status: u16 = line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Malformed HTTP status line"))?;

    let mut head = ResponseHead {
        status,
        content_length: None,
        is_chunked: false,
    };
    loop {
        line.clear();
        reader.read_line(&mut line)?;
        if line == "\r\n" || line == "\n" {
            return Ok(head);
        }
        if !line.ends_with('\n') {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "Incomplete HTTP response head",
            ));
        }
        if let Some((k, v)) = line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "content-length" {
                head.content_length = val.parse().ok();
            } else if key == "transfer-encoding" && val.to_ascii_lowercase().contains("chunked") {
                head.is_chunked = true;
            }
        }
    }
}

fn read_response<R: BufRead>(reader: &mut R) -> io::Result<HttpResponse> {
    let head = read_response_head(reader)?;
    let too_large = || io::Error::new(io::ErrorKind::InvalidData, "HTTP response too large");
    let body = if head.status == 202 || head.status == 204 {
        Vec::new()
    } else if head.is_chunked {
        read_chunked_body(reader, MAX_HTTP_RESPONSE_BYTES)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?
    } else if let Some(len) = head.content_length {
        if len > MAX_HTTP_RESPONSE_BYTES {
            return Err(too_large());
        }
        let mut buf = vec![0u8; len];
        reader.read_exact(&mut buf)?;
        buf
    } else {
        let mut buf = Vec::new();
        reader
            .take((MAX_HTTP_RESPONSE_BYTES + 1) as u64)
            .read_to_end(&mut buf)?;
        if buf.len() > MAX_HTTP_RESPONSE_BYTES {
            return Err(too_large());
        }
        buf
    };
    Ok(HttpResponse {
        status: head.status,
        body,
    })
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn from_hex(text: &str) -> Option<Vec<u8>> {
    if text.len() % 2 != 0 || !text.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    (0..text.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&text[i..i + 2], 16).ok())
        .collect()
}

/// What myOKR signs to prove it holds the access token. Its port and our address
/// name this one connection, so another program cannot pass our challenge on to
/// myOKR over a connection of its own.
fn hello_mac(token: &str, port: u16, client: SocketAddr, nonce: &str) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(token.as_bytes()).expect("HMAC takes any key size");
    mac.update(format!("myokr-http-hello:{port}:{client}:{nonce}").as_bytes());
    mac
}

enum SendError {
    /// Nothing from the request left this process, so it is safe to try again.
    NotSent(&'static str),
    /// The app may already have run the request, so sending it again could run it twice.
    Unanswered,
}

/// Connects to the port in the discovery file and makes whatever answers prove
/// it holds the access token. The proof covers this connection only, so the
/// request has to follow on it.
fn connect_to_app(disc: &DiscoveryFile) -> Result<BufReader<DeadlineStream>, SendError> {
    let addr = SocketAddr::from(([127, 0, 0, 1], disc.port));
    let stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)
        .and_then(|s| s.set_read_timeout(Some(IO_TIMEOUT)).map(|_| s))
        .and_then(|s| s.set_write_timeout(Some(IO_TIMEOUT)).map(|_| s))
        .map_err(|_| SendError::NotSent(SERVER_UNAVAILABLE_MSG))?;
    let _ = stream.set_nodelay(true);
    let mut conn = BufReader::new(DeadlineStream {
        stream,
        deadline: Instant::now() + HELLO_TIMEOUT,
    });
    match answers_hello(&mut conn, disc) {
        Ok(true) => Ok(conn),
        Ok(false) | Err(_) => Err(SendError::NotSent(UNVERIFIED_PEER_MSG)),
    }
}

fn answers_hello(conn: &mut BufReader<DeadlineStream>, disc: &DiscoveryFile) -> io::Result<bool> {
    let mut nonce = [0u8; 16];
    getrandom::fill(&mut nonce).map_err(|e| io::Error::new(io::ErrorKind::Other, e.to_string()))?;
    let nonce = to_hex(&nonce);
    let request = format!(
        "GET /v1/hello?nonce={nonce} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\n\r\n",
        disc.port
    );
    conn.get_mut().stream.write_all(request.as_bytes())?;
    let client = conn.get_ref().stream.local_addr()?;

    let head = read_response_head(conn)?;
    let len = head.content_length.unwrap_or(0);
    if head.status != 200 || head.is_chunked || len == 0 || len > MAX_HELLO_BYTES {
        return Ok(false);
    }
    let mut body = vec![0u8; len];
    conn.read_exact(&mut body)?;
    let proof = serde_json::from_slice::<Value>(&body)
        .ok()
        .and_then(|v| from_hex(v.get("hmac")?.as_str()?));
    let expected = hello_mac(&disc.token, disc.port, client, &nonce);
    Ok(proof.is_some_and(|p| expected.verify_slice(&p).is_ok()))
}

fn send_to_app(disc: &DiscoveryFile, payload: &[u8]) -> Result<HttpResponse, SendError> {
    let mut conn = connect_to_app(disc)?;
    let head = format!(
        "POST /mcp HTTP/1.1\r\n\
         Host: 127.0.0.1:{}\r\n\
         Content-Type: application/json\r\n\
         Accept: application/json, text/event-stream\r\n\
         Authorization: Bearer {}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         \r\n",
        disc.port,
        disc.token,
        payload.len()
    );
    let peer = conn.get_mut();
    peer.deadline = Instant::now() + IO_TIMEOUT;
    // myOKR can refuse a request by its head and close before it has read the rest.
    // The writing then fails, but the refusal is there to read.
    let _ = peer
        .stream
        .write_all(head.as_bytes())
        .and_then(|_| peer.stream.write_all(payload));
    read_response(&mut conn).map_err(|_| SendError::Unanswered)
}

fn read_bounded_line<R: BufRead>(reader: &mut R, max_bytes: usize) -> io::Result<Option<String>> {
    let mut buf = Vec::new();
    let mut limited = reader.take((max_bytes + 1) as u64);
    let n = limited.read_until(b'\n', &mut buf)?;
    if n == 0 {
        return Ok(None);
    }
    if buf.len() > max_bytes {
        // Drain rest of oversized line so framing doesn't desync.
        let mut sink = Vec::new();
        let _ = reader.read_until(b'\n', &mut sink);
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "JSON-RPC line exceeded 4 MB limit.",
        ));
    }
    let s = String::from_utf8(buf)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Input line must be UTF-8."))?;
    Ok(Some(s))
}

fn write_jsonrpc_line<W: Write>(writer: &mut W, payload: &Value) -> io::Result<()> {
    let text = serde_json::to_string(payload)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    writer.write_all(text.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

/// Answers every request in `line`. A client matches answers by id, so a failure
/// without the right one leaves it waiting until its own timeout.
fn write_failure<W: Write>(writer: &mut W, line: &str, code: i64, message: &str) -> io::Result<()> {
    let failed = |id: &Value| {
        json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
    };
    let waiting = |msg: &Value| msg.get("method").and(msg.get("id")).map(failed);
    let answer = match serde_json::from_str::<Value>(line) {
        Ok(Value::Array(batch)) => Some(batch.iter().filter_map(waiting).collect::<Vec<_>>())
            .filter(|answers| !answers.is_empty())
            .map(Value::Array),
        Ok(msg) => waiting(&msg),
        Err(_) => Some(failed(&Value::Null)),
    };
    answer.map_or(Ok(()), |answer| write_jsonrpc_line(writer, &answer))
}

fn forward_line(
    disc_path: &PathBuf,
    cached: &mut Option<DiscoveryFile>,
    line: &[u8],
) -> Result<Option<Value>, (i64, String)> {
    let mut retried = false;
    loop {
        let disc = match cached.take() {
            Some(d) => d,
            None => load_discovery(disc_path).map_err(|m| (-32000, m))?,
        };
        match send_to_app(&disc, line) {
            // Rotated between the handshake and the request, which therefore did not run.
            Ok(resp) if resp.status == 401 && !retried => {}
            Ok(resp) => {
                *cached = Some(disc);
                return read_reply(resp);
            }
            Err(SendError::NotSent(_)) if !retried => {}
            Err(SendError::NotSent(msg)) => return Err((-32000, msg.to_string())),
            Err(SendError::Unanswered) => return Err((-32000, UNANSWERED_MSG.to_string())),
        }
        // myOKR may have restarted on another port or rotated its token: read the
        // discovery file again and try once more.
        retried = true;
    }
}

/// The app's answer, or its failure. A failure never carries the id of the request
/// it belongs to, so only its code and text are kept.
fn read_reply(resp: HttpResponse) -> Result<Option<Value>, (i64, String)> {
    if resp.status == 202 || resp.status == 204 {
        return Ok(None);
    }
    let body = serde_json::from_slice::<Value>(&resp.body).unwrap_or(Value::Null);
    if (200..300).contains(&resp.status) && !body.is_null() {
        return Ok(Some(body));
    }
    let error = &body["error"];
    let message = error.as_str().or(error["message"].as_str()).map_or_else(
        || format!("myOKR HTTP MCP server returned unexpected HTTP {}.", resp.status),
        str::to_string,
    );
    Err((error["code"].as_i64().unwrap_or(-32000), message))
}

fn run_proxy_loop<R: BufRead, W: Write>(
    reader: &mut R,
    writer: &mut W,
    disc_path: &PathBuf,
) -> io::Result<()> {
    let mut cached: Option<DiscoveryFile> = None;
    loop {
        let line = match read_bounded_line(reader, MAX_STDIN_LINE_BYTES) {
            Ok(Some(l)) => l,
            Ok(None) => break,
            Err(err) => {
                eprintln!("[myokr-mcp-stdio] stdin error: {err}");
                continue;
            }
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.len() > MAX_REQUEST_BYTES {
            write_failure(writer, trimmed, -32600, TOO_LARGE_MSG)?;
            continue;
        }
        match forward_line(disc_path, &mut cached, trimmed.as_bytes()) {
            Ok(Some(val)) => write_jsonrpc_line(writer, &val)?,
            Ok(None) => {}
            Err((code, msg)) => write_failure(writer, trimmed, code, &msg)?,
        }
    }
    Ok(())
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version" || a == "-v") {
        println!("{}", env!("CARGO_PKG_VERSION"));
        return;
    }
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!(
            "myokr-mcp-stdio {} - Stdio proxy to myOKR local Streamable HTTP MCP server.",
            env!("CARGO_PKG_VERSION")
        );
        return;
    }

    let Some(disc_path) = discovery_path() else {
        eprintln!("[myokr-mcp-stdio] Could not resolve myOKR HTTP MCP discovery path.");
        std::process::exit(1);
    };

    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = BufReader::new(stdin.lock());
    let mut writer = stdout.lock();
    if let Err(err) = run_proxy_loop(&mut reader, &mut writer, &disc_path) {
        eprintln!("[myokr-mcp-stdio] fatal I/O error: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_discovery_returns_actionable_error_for_request_and_ignores_notification() {
        let missing = env::temp_dir().join(format!("myokr-missing-{}.json", std::process::id()));
        let _ = fs::remove_file(&missing);
        let input = concat!(
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":7,"method":"initialize","params":{}}"#,
            "\n"
        );
        let mut reader = BufReader::new(input.as_bytes());
        let mut out = Vec::new();
        run_proxy_loop(&mut reader, &mut out, &missing).unwrap();

        let text = String::from_utf8(out).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 1);
        let parsed: Value = serde_json::from_str(lines[0]).unwrap();
        assert_eq!(parsed["id"], 7);
        assert_eq!(parsed["error"]["message"], SERVER_UNAVAILABLE_MSG);
    }

    /// Computed with `openssl dgst -sha256 -hmac`. A test of the app sends a request
    /// through this proxy, so neither side can change what is signed on its own.
    #[test]
    fn hello_proof_matches_the_value_the_app_signs() {
        let token = "0123456789abcdef".repeat(4);
        let client = "127.0.0.1:54321".parse().unwrap();
        let mac = hello_mac(&token, 47821, client, "00112233445566778899aabbccddeeff");
        assert_eq!(
            to_hex(&mac.finalize().into_bytes()),
            "390e587549374240f31bca7107bfc0c620fb116ce24442bf43b089e6b7501ab2"
        );
    }
}
