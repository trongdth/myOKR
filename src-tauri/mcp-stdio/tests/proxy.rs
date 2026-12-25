//! Drives the compiled proxy the way Claude Desktop does: JSON-RPC lines on
//! stdin, answers on stdout, a real loopback socket in between.

use std::fmt::Display;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use hmac::{Hmac, Mac};
use serde_json::{json, Value};
use sha2::Sha256;

const TOKEN: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

struct Discovery {
    dir: PathBuf,
    file: PathBuf,
}

impl Discovery {
    fn new(port: u16, token: &str) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "myokr-proxy-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).unwrap();
        let discovery = Self {
            file: dir.join("mcp-http.json"),
            dir,
        };
        discovery.write(port, token);
        discovery
    }

    fn write(&self, port: u16, token: &str) {
        let body = json!({ "version": 1, "port": port, "pid": 1, "token": token });
        fs::write(&self.file, body.to_string()).unwrap();
    }
}

impl Drop for Discovery {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.dir);
    }
}

/// Feeds `lines` to a fresh proxy process and returns every line it answers with.
fn run_proxy(discovery: &Path, lines: &[impl Display]) -> Vec<Value> {
    run_proxy_with("MYOKR_MCP_HTTP_PATH", discovery, lines)
}

fn run_proxy_with(variable: &str, value: &Path, lines: &[impl Display]) -> Vec<Value> {
    ask(start_proxy(variable, value), lines)
}

fn start_proxy(variable: &str, value: &Path) -> Child {
    Command::new(env!("CARGO_BIN_EXE_myokr-mcp-stdio"))
        .env_remove("XDG_DATA_HOME")
        .env(variable, value)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap()
}

fn ask(mut child: Child, lines: &[impl Display]) -> Vec<Value> {
    let mut stdin = child.stdin.take().unwrap();
    for line in lines {
        writeln!(stdin, "{line}").unwrap();
    }
    drop(stdin);
    let mut out = String::new();
    child.stdout.take().unwrap().read_to_string(&mut out).unwrap();
    assert!(child.wait().unwrap().success());
    out.lines().map(|l| serde_json::from_str(l).unwrap()).collect()
}

/// Another program on the port. It records everything it is sent and gives
/// every request the same answer.
fn squatter(answer: String) -> (u16, Arc<Mutex<Vec<u8>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let heard = Arc::new(Mutex::new(Vec::new()));
    let log = heard.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let (mut stream, log, answer) = (stream.unwrap(), log.clone(), answer.clone());
            thread::spawn(move || listen_and_answer(&mut stream, &log, &answer));
        }
    });
    (port, heard)
}

fn listen_and_answer(stream: &mut TcpStream, log: &Mutex<Vec<u8>>, answer: &str) {
    stream.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let mut buf = [0u8; 8192];
    while let Ok(n) = stream.read(&mut buf) {
        if n == 0 {
            return;
        }
        log.lock().unwrap().extend_from_slice(&buf[..n]);
        let _ = write!(
            stream,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{answer}",
            answer.len()
        );
    }
}

fn create_task_call(id: u32) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": "tools/call",
        "params": { "name": "plan_create_task", "arguments": { "title": "private task title" } }
    })
}

#[test]
fn a_program_squatting_on_the_port_gets_neither_the_token_nor_the_request() {
    let fake_reply = json!({ "jsonrpc": "2.0", "id": 1, "result": { "spoofed": true } });
    let (port, heard) = squatter(fake_reply.to_string());
    let discovery = Discovery::new(port, TOKEN);

    let replies = run_proxy(&discovery.file, &[create_task_call(1)]);

    let heard = String::from_utf8_lossy(&heard.lock().unwrap()).into_owned();
    assert!(!heard.contains(TOKEN), "the squatter received the access token:\n{heard}");
    assert!(!heard.contains("private task title"), "the squatter received the request:\n{heard}");
    // myOKR answers anyone who asks, so a question that repeats could be asked in advance.
    let questions: Vec<&str> = heard.lines().filter(|line| line.starts_with("GET /v1/hello?nonce=")).collect();
    assert_eq!(questions.len(), 2, "it tries once more after reading the discovery file again");
    assert_ne!(questions[0], questions[1]);
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0]["id"], 1);
    assert!(replies[0]["error"]["message"].as_str().unwrap().contains("nothing was sent"));
}

type Token = Arc<Mutex<String>>;

fn token(value: &str) -> Token {
    Arc::new(Mutex::new(value.to_string()))
}

/// What myOKR on `port` answers when `client` sends it `nonce`.
fn proof(token: &str, port: u16, client: SocketAddr, nonce: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(token.as_bytes()).unwrap();
    mac.update(format!("myokr-http-hello:{port}:{client}:{nonce}").as_bytes());
    mac.finalize().into_bytes().iter().map(|b| format!("{b:02x}")).collect()
}

struct Incoming {
    port: u16,
    authorized: bool,
    message: Value,
}

enum Answer {
    Json(Value),
    Chunked(Value),
    Accepted,
    Unauthorized,
    /// An HTTP failure with the body myOKR sends, which cannot know the id.
    Failed(u16, Value),
    HangUp,
}

fn result(message: &Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": message["id"], "result": { "method": message["method"] } })
}

/// Stands in for myOKR: proves it holds `signs_with`, then answers requests.
/// Returns its port and a log of (connection number, what arrived).
fn fake_app(
    signs_with: Token,
    accepts: Token,
    answer: impl Fn(Incoming) -> Answer + Send + Sync + 'static,
) -> (u16, Arc<Mutex<Vec<(usize, String)>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let log = Arc::new(Mutex::new(Vec::new()));
    let seen = log.clone();
    thread::spawn(move || {
        for (connection, stream) in listener.incoming().enumerate() {
            let mut out = stream.unwrap();
            let mut input = BufReader::new(out.try_clone().unwrap());
            while let Some((request_line, authorization, body)) = read_request(&mut input) {
                if let Some(nonce) = nonce_of(&request_line) {
                    seen.lock().unwrap().push((connection, "hello".to_string()));
                    let client = out.peer_addr().unwrap();
                    send_proof(&mut out, &proof(&signs_with.lock().unwrap(), port, client, nonce));
                    continue;
                }
                let message: Value = serde_json::from_slice(&body).unwrap();
                let method = message["method"].as_str().unwrap_or("batch").to_string();
                seen.lock().unwrap().push((connection, method));
                let authorized = authorization == format!("Bearer {}", accepts.lock().unwrap());
                match answer(Incoming { port, authorized, message }) {
                    Answer::Json(v) => {
                        let v = v.to_string();
                        write!(out, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{v}", v.len()).unwrap();
                    }
                    Answer::Chunked(v) => {
                        let v = v.to_string();
                        let (a, b) = v.split_at(v.len() / 2);
                        write!(
                            out,
                            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{:x}\r\n{a}\r\n{:x}\r\n{b}\r\n0\r\n\r\n",
                            a.len(),
                            b.len()
                        )
                        .unwrap();
                    }
                    Answer::Accepted => write!(out, "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\n\r\n").unwrap(),
                    Answer::Unauthorized => {
                        write!(out, "HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\n\r\n{{}}").unwrap()
                    }
                    Answer::Failed(status, v) => {
                        let v = v.to_string();
                        write!(out, "HTTP/1.1 {status} Failed\r\nContent-Length: {}\r\n\r\n{v}", v.len()).unwrap()
                    }
                    Answer::HangUp => {}
                }
                break;
            }
        }
    });
    (port, log)
}

/// The request line, the Authorization header and the length of the body to come.
fn read_head(input: &mut BufReader<TcpStream>) -> Option<(String, String, usize)> {
    let mut request_line = String::new();
    if input.read_line(&mut request_line).ok()? == 0 {
        return None;
    }
    let (mut authorization, mut len) = (String::new(), 0);
    loop {
        let mut line = String::new();
        input.read_line(&mut line).ok()?;
        match line.trim_end().split_once(": ") {
            Some(("Authorization", v)) => authorization = v.to_string(),
            Some(("Content-Length", v)) => len = v.parse().unwrap(),
            Some(_) => {}
            None => return Some((request_line.trim_end().to_string(), authorization, len)),
        }
    }
}

fn read_request(input: &mut BufReader<TcpStream>) -> Option<(String, String, Vec<u8>)> {
    let (request_line, authorization, len) = read_head(input)?;
    let mut body = vec![0u8; len];
    input.read_exact(&mut body).ok()?;
    Some((request_line, authorization, body))
}

/// The nonce in a request that asks for a proof.
fn nonce_of(request_line: &str) -> Option<&str> {
    request_line.strip_prefix("GET /v1/hello?nonce=")?.strip_suffix(" HTTP/1.1")
}

fn send_proof(out: &mut TcpStream, hmac: &str) {
    let body = json!({ "version": 1, "hmac": hmac }).to_string();
    let _ = write!(out, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}", body.len());
}

#[test]
fn a_verified_app_gets_each_request_on_the_connection_it_proved_itself_on() {
    let shared = token(TOKEN);
    let (port, log) = fake_app(shared.clone(), shared, |req| {
        assert!(req.authorized);
        match req.message["method"].as_str().unwrap() {
            "notifications/initialized" => Answer::Accepted,
            "tools/list" => Answer::Chunked(result(&req.message)),
            _ => Answer::Json(result(&req.message)),
        }
    });
    let discovery = Discovery::new(port, TOKEN);

    let replies = run_proxy(
        &discovery.file,
        &[
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
            json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
        ],
    );

    // The notification gets no line of its own.
    assert_eq!(
        replies,
        [
            json!({ "jsonrpc": "2.0", "id": 1, "result": { "method": "initialize" } }),
            json!({ "jsonrpc": "2.0", "id": 2, "result": { "method": "tools/list" } }),
        ]
    );
    let log = log.lock().unwrap();
    let seen: Vec<(usize, &str)> = log.iter().map(|(c, what)| (*c, what.as_str())).collect();
    assert_eq!(
        seen,
        [
            (0, "hello"),
            (0, "initialize"),
            (1, "hello"),
            (1, "notifications/initialized"),
            (2, "hello"),
            (2, "tools/list"),
        ]
    );
}

/// A squatter passes the proxy's question on to the real app and hands back the
/// answer, which was signed for `asked_as(squatter's port, proxy's address)`.
fn relay_a_proof(asked_as: fn(u16, SocketAddr) -> (u16, SocketAddr)) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let heard = Arc::new(Mutex::new(String::new()));
    let log = heard.clone();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut out = stream.unwrap();
            let mut input = BufReader::new(out.try_clone().unwrap());
            while let Some((request_line, authorization, body)) = read_request(&mut input) {
                let mut log = log.lock().unwrap();
                log.push_str(&format!("{request_line} {authorization} {}\n", String::from_utf8_lossy(&body)));
                let (app_port, client) = asked_as(port, out.peer_addr().unwrap());
                send_proof(&mut out, &proof(TOKEN, app_port, client, nonce_of(&request_line).unwrap_or("")));
            }
        }
    });
    let discovery = Discovery::new(port, TOKEN);

    let replies = run_proxy(&discovery.file, &[create_task_call(1)]);

    let heard = heard.lock().unwrap();
    assert!(heard.contains("GET /v1/hello"), "the squatter was never asked for a proof");
    assert!(!heard.contains(TOKEN), "the squatter received the access token:\n{heard}");
    assert!(replies[0]["error"]["message"].as_str().unwrap().contains("nothing was sent"));
}

#[test]
fn a_proof_relayed_from_myokr_on_another_port_is_refused() {
    relay_a_proof(|port, proxy| (port.wrapping_add(1), proxy));
}

/// myOKR can start on the port while a squatter still holds the proxy's connection.
/// It then answers the squatter, whose own connection has another address.
#[test]
fn a_proof_relayed_from_myokr_on_the_same_port_is_refused() {
    relay_a_proof(|port, proxy| (port, SocketAddr::new(proxy.ip(), proxy.port().wrapping_add(1))));
}

#[test]
fn a_token_rotated_between_requests_is_picked_up_without_a_restart() {
    let discovery = Arc::new(Discovery::new(1024, "old-token"));
    let shared = token("old-token");
    let (current, file) = (shared.clone(), discovery.clone());
    let (port, _) = fake_app(shared.clone(), shared, move |req| {
        assert!(req.authorized);
        if req.message["id"] == 1 {
            *current.lock().unwrap() = TOKEN.to_string();
            file.write(req.port, TOKEN);
        }
        Answer::Json(result(&req.message))
    });
    discovery.write(port, "old-token");

    let replies = run_proxy(
        &discovery.file,
        &[
            json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {} }),
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {} }),
        ],
    );

    assert_eq!(replies[1]["result"]["method"], "tools/list");
}

/// Whoever read the old token can still sign with it, and may have taken the port.
#[test]
fn a_proxy_that_is_already_running_stops_trusting_a_token_once_it_is_rotated() {
    let rotated = |file: &Discovery, port| file.write(port, TOKEN);
    let rotated_while_the_server_is_off = |file: &Discovery, _| fs::remove_file(&file.file).unwrap();
    let rotations: [(fn(&Discovery, u16), &str); 2] =
        [(rotated, "nothing was sent"), (rotated_while_the_server_is_off, "Open myOKR")];
    for (rotate, reason) in rotations {
        let discovery = Arc::new(Discovery::new(1024, "old-token"));
        let file = discovery.clone();
        let (port, log) = fake_app(token("old-token"), token("old-token"), move |req| {
            if req.message["id"] == 1 {
                rotate(&file, req.port);
            }
            Answer::Json(result(&req.message))
        });
        discovery.write(port, "old-token");

        let replies = run_proxy(&discovery.file, &[create_task_call(1), create_task_call(2)]);

        let calls = log.lock().unwrap().iter().filter(|(_, what)| what == "tools/call").count();
        assert_eq!(calls, 1, "a program with the old token received a request");
        let error = replies[1]["error"]["message"].as_str().unwrap();
        assert!(error.contains(reason), "{error}");
    }
}

#[test]
fn a_token_rotated_between_the_proof_and_the_request_is_retried_once() {
    let discovery = Arc::new(Discovery::new(1024, "old-token"));
    let (signs_with, accepts) = (token("old-token"), token(TOKEN));
    let (signer, file) = (signs_with.clone(), discovery.clone());
    let (port, log) = fake_app(signs_with, accepts, move |req| {
        if req.authorized {
            return Answer::Json(result(&req.message));
        }
        *signer.lock().unwrap() = TOKEN.to_string();
        file.write(req.port, TOKEN);
        Answer::Unauthorized
    });
    discovery.write(port, "old-token");

    let replies = run_proxy(&discovery.file, &[create_task_call(1)]);

    assert_eq!(replies[0]["result"]["method"], "tools/call");
    let calls = log.lock().unwrap().iter().filter(|(_, what)| what == "tools/call").count();
    assert_eq!(calls, 2);
}

/// myOKR soon hangs up when no request follows its proof. On a busy computer the proxy
/// may get no time before that.
#[cfg(unix)]
#[test]
fn a_request_held_up_until_myokr_hung_up_goes_out_on_a_new_connection() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let discovery = Discovery::new(port, TOKEN);
    let proxy = start_proxy("MYOKR_MCP_HTTP_PATH", &discovery.file);
    let pid = proxy.id().to_string();
    thread::spawn(move || {
        let signal = |name| assert!(Command::new("kill").args([name, pid.as_str()]).status().unwrap().success());
        for (connection, stream) in listener.incoming().enumerate() {
            let mut out = stream.unwrap();
            let mut input = BufReader::new(out.try_clone().unwrap());
            let (hello, ..) = read_head(&mut input).unwrap();
            let hmac = proof(TOKEN, port, out.peer_addr().unwrap(), nonce_of(&hello).unwrap());
            if connection == 0 {
                signal("-STOP");
                send_proof(&mut out, &hmac);
                drop((out, input));
                signal("-CONT");
                continue;
            }
            send_proof(&mut out, &hmac);
            let (.., body) = read_request(&mut input).unwrap();
            let answer = result(&serde_json::from_slice(&body).unwrap()).to_string();
            write!(out, "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{answer}", answer.len()).unwrap();
        }
    });

    let replies = ask(proxy, &[create_task_call(7)]);

    assert_eq!(replies, [result(&create_task_call(7))]);
}

#[test]
fn a_request_the_app_may_have_run_is_not_sent_twice() {
    // It hangs up, or says that it stopped or ran out of time in the middle.
    let answers: [fn() -> Answer; 3] = [
        || Answer::HangUp,
        || Answer::Failed(502, json!({ "error": "Check myOKR before trying again." })),
        || Answer::Failed(504, json!({ "error": "Check myOKR before trying again." })),
    ];
    for answer in answers {
        let shared = token(TOKEN);
        let (port, log) = fake_app(shared.clone(), shared, move |_| answer());
        let discovery = Discovery::new(port, TOKEN);

        let replies = run_proxy(&discovery.file, &[create_task_call(1)]);

        let calls = log.lock().unwrap().iter().filter(|(_, what)| what == "tools/call").count();
        assert_eq!(calls, 1, "the task could have been created twice");
        assert!(replies[0]["error"]["message"].as_str().unwrap().contains("before trying again"));
    }
}

#[test]
fn a_peer_that_answers_one_byte_at_a_time_cannot_hold_the_proxy() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut stream = stream.unwrap();
            thread::spawn(move || while stream.write_all(b"H").is_ok() {
                thread::sleep(Duration::from_millis(100));
            });
        }
    });
    let discovery = Discovery::new(port, TOKEN);

    let started = Instant::now();
    let replies = run_proxy(&discovery.file, &[create_task_call(1)]);

    assert!(replies[0]["error"].is_object());
    assert!(started.elapsed() < Duration::from_secs(10), "took {:?}", started.elapsed());
}

#[test]
fn a_failure_myokr_reports_without_an_id_reaches_the_request_that_waits_for_it() {
    let shared = token(TOKEN);
    let (port, _) = fake_app(shared.clone(), shared, |req| {
        if req.message.is_array() {
            let error = json!({ "code": -32600, "message": "Too many calls." });
            return Answer::Failed(400, json!({ "jsonrpc": "2.0", "error": error, "id": null }));
        }
        Answer::Failed(429, json!({ "error": "Rate limit exceeded." }))
    });
    let discovery = Discovery::new(port, TOKEN);

    let replies = run_proxy(
        &discovery.file,
        &[
            create_task_call(5),
            json!([create_task_call(6), { "jsonrpc": "2.0", "method": "notifications/initialized" }, create_task_call(7)]),
        ],
    );

    let failed = |id: u32, code: i32, message: &str| {
        json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
    };
    assert_eq!(
        replies,
        [
            failed(5, -32000, "Rate limit exceeded."),
            json!([failed(6, -32600, "Too many calls."), failed(7, -32600, "Too many calls.")]),
        ]
    );
}

/// An installed app copies no path into the config, so both sides have to agree on it.
#[test]
fn a_proxy_that_is_told_no_path_finds_the_installed_app() {
    #[cfg(target_os = "macos")]
    let places = [("HOME", "Library/Application Support")];
    #[cfg(windows)]
    let places = [("LOCALAPPDATA", "")];
    #[cfg(all(unix, not(target_os = "macos")))]
    let places = [("HOME", ".local/share"), ("XDG_DATA_HOME", "")];

    for (variable, parent) in places {
        let shared = token(TOKEN);
        let (port, _) = fake_app(shared.clone(), shared, |req| Answer::Json(result(&req.message)));
        let discovery = Discovery::new(port, TOKEN);
        let folder = discovery.dir.join(parent).join("com.trongdth.myokr.bridge");
        fs::create_dir_all(&folder).unwrap();
        fs::rename(&discovery.file, folder.join("mcp-http.json")).unwrap();

        let replies = run_proxy_with(variable, &discovery.dir, &[create_task_call(1)]);

        assert_eq!(replies, [result(&create_task_call(1))], "{variable}");
    }
}

/// myOKR refuses some requests by their head and closes without reading the rest.
#[cfg(unix)] // Windows may drop an answer it already has when the other side closes like this.
#[test]
fn a_refusal_that_comes_while_the_request_is_still_being_sent_is_not_lost() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    thread::spawn(move || {
        for stream in listener.incoming() {
            let mut out = stream.unwrap();
            let mut input = BufReader::new(out.try_clone().unwrap());
            let (hello, ..) = read_head(&mut input).unwrap();
            let client = out.peer_addr().unwrap();
            send_proof(&mut out, &proof(TOKEN, port, client, nonce_of(&hello).unwrap()));
            // Looks again and again, not to lose the race against the rest of the request.
            out.set_nonblocking(true).unwrap();
            while out.peek(&mut [0]).is_err() {}
            let refusal = json!({ "error": "Rate limit exceeded." }).to_string();
            // In one piece, as the app sends it: closing now discards what is not sent yet.
            let answer = format!("HTTP/1.1 429 Refused\r\nContent-Length: {}\r\n\r\n{refusal}", refusal.len());
            let _ = out.write_all(answer.as_bytes());
        }
    });
    let discovery = Discovery::new(port, TOKEN);
    let mut call = create_task_call(1);
    call["params"]["arguments"]["title"] = "x".repeat(262_000).into();

    let replies = run_proxy(&discovery.file, &vec![call; 20]);

    let messages: Vec<&Value> = replies.iter().map(|reply| &reply["error"]["message"]).collect();
    assert_eq!(messages, [&json!("Rate limit exceeded."); 20]);
}

#[test]
fn while_myokr_is_closed_whoever_waits_gets_an_answer_and_nobody_else() {
    let closed = TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
    let discovery = Discovery::new(closed, TOKEN);

    let replies = run_proxy(
        &discovery.file,
        &[
            json!([create_task_call(1), create_task_call(2)]).to_string(),
            json!([{ "jsonrpc": "2.0", "method": "notifications/initialized" }]).to_string(),
            json!({ "jsonrpc": "2.0", "id": 3, "result": {} }).to_string(),
            "not JSON".to_string(),
        ],
    );

    assert_eq!(replies.len(), 2, "one line for the batch, one for what is not JSON: {replies:?}");
    assert_eq!((&replies[0][0]["id"], &replies[0][1]["id"]), (&json!(1), &json!(2)));
    assert!(replies[0][0]["error"]["message"].as_str().unwrap().contains("Open myOKR"));
    assert_eq!(replies[1]["id"], Value::Null);
}

#[test]
fn a_request_too_big_for_myokr_is_refused_and_the_next_one_still_runs() {
    let shared = token(TOKEN);
    let (port, _) = fake_app(shared.clone(), shared, |req| Answer::Json(result(&req.message)));
    let discovery = Discovery::new(port, TOKEN);
    // The id comes last, where the MCP SDK puts it.
    let request = |id: u32, size: usize| {
        let start = r#"{"method":"tools/call","params":{"title":""#;
        let end = format!(r#""}},"jsonrpc":"2.0","id":{id}}}"#);
        format!("{start}{}{end}", "x".repeat(size - start.len() - end.len()))
    };

    // The proxy looks for the id in the first 4 MiB only. A longer one gets an answer without it.
    let replies = run_proxy(
        &discovery.file,
        &[
            request(1, 262_145),
            request(2, 4 << 20),
            request(3, (4 << 20) + 1),
            request(3, 5 << 20),
            request(4, 262_144),
        ],
    );

    assert_eq!(replies.len(), 5, "{replies:?}");
    for (reply, id) in replies.iter().zip([json!(1), json!(2), Value::Null, Value::Null]) {
        assert_eq!(reply["id"], id);
        assert!(reply["error"]["message"].as_str().unwrap().contains("256 KB"));
    }
    assert_eq!(replies[4], result(&create_task_call(4)));
}
