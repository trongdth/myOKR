use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};

const MAX_STDIN_LINE_BYTES: usize = 262_144; // 256 KB
const MAX_HTTP_RESPONSE_BYTES: usize = 4 * 1024 * 1024; // 4 MiB
const CONNECT_TIMEOUT: Duration = Duration::from_secs(2);
const IO_TIMEOUT: Duration = Duration::from_secs(20);
const DISCOVERY_FILENAME: &str = "mcp-http.json";
const SERVER_UNAVAILABLE_MSG: &str =
    "Open myOKR and turn on Run local MCP server in Settings > AI & MCP.";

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

fn post_loopback_http(
    port: u16,
    token: &str,
    payload: &[u8],
) -> Result<HttpResponse, io::Error> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT)?;
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_nodelay(true);

    let req_head = format!(
        "POST /mcp HTTP/1.1\r\n\
         Host: 127.0.0.1:{port}\r\n\
         Content-Type: application/json\r\n\
         Accept: application/json, text/event-stream\r\n\
         Authorization: Bearer {token}\r\n\
         Content-Length: {}\r\n\
         Connection: close\r\n\
         \r\n",
        payload.len()
    );
    stream.write_all(req_head.as_bytes())?;
    stream.write_all(payload)?;
    stream.flush()?;

    let mut reader = BufReader::new(stream);
    let mut status_line = String::new();
    let n = reader.read_line(&mut status_line)?;
    if n == 0 {
        return Err(io::Error::new(
            io::ErrorKind::UnexpectedEof,
            "Empty HTTP response",
        ));
    }
    let status: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "Malformed HTTP status line"))?;

    let mut content_length: Option<usize> = None;
    let mut is_chunked = false;
    let mut header_line = String::new();
    loop {
        header_line.clear();
        let read = reader.read_line(&mut header_line)?;
        if read == 0 || header_line == "\r\n" || header_line == "\n" {
            break;
        }
        if let Some((k, v)) = header_line.split_once(':') {
            let key = k.trim().to_ascii_lowercase();
            let val = v.trim();
            if key == "content-length" {
                if let Ok(len) = val.parse::<usize>() {
                    content_length = Some(len);
                }
            } else if key == "transfer-encoding"
                && val.to_ascii_lowercase().contains("chunked")
            {
                is_chunked = true;
            }
        }
    }

    let body = if status == 202 || status == 204 {
        Vec::new()
    } else if is_chunked {
        read_chunked_body(&mut reader, MAX_HTTP_RESPONSE_BYTES)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?
    } else if let Some(len) = content_length {
        if len > MAX_HTTP_RESPONSE_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "HTTP response too large",
            ));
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
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "HTTP response too large",
            ));
        }
        buf
    };

    Ok(HttpResponse { status, body })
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
            "JSON-RPC line exceeded 256 KB limit.",
        ));
    }
    let s = String::from_utf8(buf)
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidData, "Input line must be UTF-8."))?;
    Ok(Some(s))
}

fn extract_request_id(raw_line: &str) -> Option<Value> {
    let val: Value = serde_json::from_str(raw_line).ok()?;
    val.as_object()?.get("id").cloned()
}

fn write_jsonrpc_line<W: Write>(writer: &mut W, payload: &Value) -> io::Result<()> {
    let text = serde_json::to_string(payload)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
    writer.write_all(text.as_bytes())?;
    writer.write_all(b"\n")?;
    writer.flush()
}

fn write_error_if_request<W: Write>(
    writer: &mut W,
    id: Option<Value>,
    code: i64,
    message: &str,
) -> io::Result<()> {
    let Some(req_id) = id else {
        return Ok(());
    };
    write_jsonrpc_line(
        writer,
        &json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": {
                "code": code,
                "message": message
            }
        }),
    )
}

fn forward_line(
    disc_path: &PathBuf,
    cached: &mut Option<DiscoveryFile>,
    line: &[u8],
) -> Result<Option<Value>, (i64, String)> {
    let current = match cached.clone() {
        Some(d) => d,
        None => {
            let d = load_discovery(disc_path).map_err(|m| (-32000, m))?;
            *cached = Some(d.clone());
            d
        }
    };

    let mut resp = match post_loopback_http(current.port, &current.token, line) {
        Ok(r) => r,
        Err(_) => {
            // Port may have changed after restart; reload discovery once.
            *cached = None;
            let fresh = load_discovery(disc_path).map_err(|m| (-32000, m))?;
            *cached = Some(fresh.clone());
            post_loopback_http(fresh.port, &fresh.token, line)
                .map_err(|_| (-32000, SERVER_UNAVAILABLE_MSG.to_string()))?
        }
    };

    if resp.status == 401 {
        // Token rotated live — reload discovery once and retry.
        *cached = None;
        let fresh = load_discovery(disc_path).map_err(|m| (-32000, m))?;
        *cached = Some(fresh.clone());
        resp = post_loopback_http(fresh.port, &fresh.token, line)
            .map_err(|_| (-32000, SERVER_UNAVAILABLE_MSG.to_string()))?;
    }

    if resp.status == 202 || resp.status == 204 || resp.body.is_empty() {
        return Ok(None);
    }

    if let Ok(parsed) = serde_json::from_slice::<Value>(&resp.body) {
        if (200..300).contains(&resp.status) {
            return Ok(Some(parsed));
        }
        if parsed.get("jsonrpc").is_some() {
            return Ok(Some(parsed));
        }
        let msg = parsed
            .get("error")
            .and_then(|v| v.as_str())
            .unwrap_or(SERVER_UNAVAILABLE_MSG)
            .to_string();
        return Err((-32000, msg));
    }

    Err((
        -32000,
        format!("myOKR HTTP MCP server returned unexpected HTTP {}.", resp.status),
    ))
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
        let req_id = extract_request_id(trimmed);
        match forward_line(disc_path, &mut cached, trimmed.as_bytes()) {
            Ok(Some(val)) => write_jsonrpc_line(writer, &val)?,
            Ok(None) => {}
            Err((code, msg)) => write_error_if_request(writer, req_id, code, &msg)?,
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
    use std::net::TcpListener;
    use std::sync::{Arc, Mutex};
    use std::thread;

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

    #[test]
    fn proxies_requests_skips_202_handles_chunked_and_reloads_rotated_token() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let dir = env::temp_dir().join(format!("myokr-stdio-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let disc_path = dir.join(DISCOVERY_FILENAME);

        let token = Arc::new(Mutex::new("oldtoken1234567890".to_string()));
        fs::write(
            &disc_path,
            serde_json::to_vec(&json!({ "version": 1, "port": port, "token": *token.lock().unwrap() })).unwrap(),
        )
        .unwrap();

        let token_srv = token.clone();
        let disc_srv = disc_path.clone();
        let server_thread = thread::spawn(move || {
            for (idx, stream) in listener.incoming().take(4).enumerate() {
                let mut s = stream.unwrap();
                let mut r = BufReader::new(s.try_clone().unwrap());
                let mut line = String::new();
                let mut auth = String::new();
                let mut content_len = 0usize;
                loop {
                    line.clear();
                    if r.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                        break;
                    }
                    let lower = line.to_ascii_lowercase();
                    if let Some(rest) = lower.strip_prefix("authorization:") {
                        auth = rest.trim().to_string();
                    } else if let Some(rest) = lower.strip_prefix("content-length:") {
                        content_len = rest.trim().parse().unwrap_or(0);
                    }
                }
                let mut body = vec![0u8; content_len];
                r.read_exact(&mut body).unwrap();
                let expected = format!("bearer {}", token_srv.lock().unwrap());
                if auth != expected {
                    let resp = "HTTP/1.1 401 Unauthorized\r\nContent-Length: 23\r\n\r\n{\"error\":\"Unauthorized\"}";
                    s.write_all(resp.as_bytes()).unwrap();
                    continue;
                }
                let parsed: Value = serde_json::from_slice(&body).unwrap();
                if parsed.get("id").is_none() {
                    s.write_all(b"HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n").unwrap();
                    continue;
                }
                let id = parsed["id"].clone();
                let payload = serde_json::to_string(&json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "result": { "ok": true, "seq": idx }
                }))
                .unwrap();
                if id == 1 {
                    // Rotate token right after request 1 succeeds so request 3 triggers 401 -> reload -> retry.
                    let new_tok = "newtoken9876543210".to_string();
                    *token_srv.lock().unwrap() = new_tok.clone();
                    fs::write(
                        &disc_srv,
                        serde_json::to_vec(&json!({ "version": 1, "port": port, "token": new_tok })).unwrap(),
                    )
                    .unwrap();
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{}\r\n0\r\n\r\n",
                        payload.len(),
                        payload
                    );
                    s.write_all(resp.as_bytes()).unwrap();
                } else {
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{}",
                        payload.len(),
                        payload
                    );
                    s.write_all(resp.as_bytes()).unwrap();
                }
            }
        });

        let input = concat!(
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
            "\n",
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
            "\n",
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/list","params":{}}"#,
            "\n"
        );
        let mut reader = BufReader::new(input.as_bytes());
        let mut out = Vec::new();
        run_proxy_loop(&mut reader, &mut out, &disc_path).unwrap();
        let _ = server_thread.join();

        let text = String::from_utf8(out).unwrap();
        let lines: Vec<&str> = text.lines().collect();
        assert_eq!(lines.len(), 2);
        let r1: Value = serde_json::from_str(lines[0]).unwrap();
        let r3: Value = serde_json::from_str(lines[1]).unwrap();
        assert_eq!(r1["id"], 1);
        assert_eq!(r1["result"]["ok"], true);
        assert_eq!(r3["id"], 3);
        assert_eq!(r3["result"]["ok"], true);

        let _ = fs::remove_dir_all(&dir);
    }
}
