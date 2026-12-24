# RFC 0008: Local Streamable HTTP MCP Server (Zero-Sidecar In-App Architecture)

## 1. Status & goal

**Status:** Built (Desktop-only; extends [RFC 0005](./0005-local-mcp-server-readonly.md), [RFC 0006](./0006-local-mcp-write-bridge.md), and supersedes Bun sidecar packaging in [RFC 0007](./0007-mcp-setup-ui-and-packaging.md))

Many modern MCP clients expect a Streamable HTTP endpoint (`http://127.0.0.1:<port>/mcp`) rather than a stdio binary command, and copying partial `"myokr": { ... }` JSON fragments breaks when users paste them into empty config files. Previously, shipping a Bun-compiled `myokr-mcp` sidecar inflated `myOKR.app` to **~70 MB** on macOS (**~122 MB** Windows, **~108 MB** Linux) because it embedded the entire Bun runtime (`56–111 MiB`) plus a duplicate `automerge_wasm_bg.wasm` (`~3.5 MiB`).

This RFC runs the hardened **Local Streamable HTTP MCP Server** (`http://127.0.0.1:47821/mcp`, user-configurable port) directly **in-process inside the `myOKR` desktop app** via a lazy-loaded WebView MCP engine (**~112 KB gzipped**, **0 KB loaded at startup**) and ships a tiny standalone console-subsystem Rust stdio proxy (`myokr-mcp-stdio`) for **Claude Desktop** with **zero Bun**, **zero Node.js**, and **zero duplicate WASM** (~90% smaller desktop bundle).

## 2. Architecture

```mermaid
flowchart LR
  Clients["AI Clients\n(Antigravity, Cursor, Claude Code, Codex)"] -->|"Streamable HTTP\nPOST /mcp"| Rust["Rust HTTP Front Door\nsrc-tauri/src/mcp_http.rs\n127.0.0.1:47821/mcp"]
  Claude["Claude Desktop (stdio)"] -->|"stdin/stdout JSON-RPC"| Proxy["myokr-mcp-stdio\n(tiny pure-Rust proxy,\nzero Tauri/AppKit/Node)"]
  Proxy -->|"reads 0600 mcp-http.json\nchecks GET /v1/hello, then POST /mcp"| Rust
  Rust -->|"tauri::ipc::Channel\n(deadline + readEnabled + deleteEnabled)"| WebView["Lazy In-App MCP Engine\nsrc/lib/mcp-inapp-server.ts\nWebStandardStreamableHTTP + 30 tools"]
  WebView -->|"Direct in-memory reads\n& Rule-11 Automerge writes"| CRDT["Live AppState + mcp-write-handler\n(1 copy of Automerge WASM)"]
```

- **Host-agnostic shared MCP tools (`mcp-server/src/host.ts`):** All 30 tools and 3 prompts accept `McpToolHost` (`loadState`, `readLiveFocus`, `executeWrite`) with zero `node:*` imports. The standalone Node CLI (`mcp-server/src/node-host.ts` + `dist/index.mjs`) continues to pass all 32 Node/CLI/HTTP tests without tool duplication.
- **Lazy in-app WebView MCP engine (`src/lib/mcp-inapp-server.ts`):** Dynamically imports `createMyOkrMcpServer`, `McpHostError`, and `@modelcontextprotocol/sdk`'s `WebStandardStreamableHTTPServerTransport` only on the first incoming HTTP MCP request. Reads live Automerge state directly in memory (`normalizeAppState(await getAutomergeDoc())`) and routes live Day plan reads + all writes through `executeBridgeEnvelopeInMemory` (preserving Rule-11 queue serialization, 10-minute idempotency, `BridgeDiskPersistError` caching, and live UI sync events).
- **Hardened Rust front door (`src-tauri/src/mcp_http.rs`):** Owns the public `127.0.0.1:<port>` listener, holds macOS App Nap suppression (`mcp_bridge::app_nap`) while running (even in read-only mode), enforces `Host` (`127.0.0.1:<port>` / `localhost:<port>`), rejects browser cross-origin headers (`Origin`, `Referer`, `Sec-Fetch-Site/Dest/User`, permitting bare `Sec-Fetch-Mode: cors` from Node/Bun `undici fetch()`), blocks framing smuggling headers, caps request bodies at `256 KB` (`413`), limits concurrent connections (`32`), rate-limits post-auth traffic (`120` calls/min, where every call in a batch counts), enforces Read/Write/Delete gates (including destructive sub-ops via `requires_delete_permission`), and dispatches to the WebView over a Tauri `Channel` (`12s` deadline / `15s` timeout).
- **Batches run whole or not at all:** one call that Settings block refuses the batch. Nothing in it runs, and every id gets an answer with the reason.
- **Changes in Settings apply at once:** the token and the permissions are checked again after the whole request has arrived, so a write still being sent when the user presses stop, turns edits off or rotates the token does not run. The write bridge checks again in the same way. A write the WebView already has may still finish. Its client is told to check myOKR before retrying.
- **Private HTTP discovery file (`mcp-http.json`):** Written atomically with `0600` (`O_NOFOLLOW`) inside `com.trongdth.myokr[.dev].bridge/mcp-http.json` (`{ version, port, pid, token }`) on start, atomically refreshed on rotate, and removed if owned by current PID on stop/shutdown.
- **Tiny pure-Rust Claude Desktop proxy (`src-tauri/mcp-stdio/`):** Console-subsystem binary with **zero Tauri, AppKit, WebKit, tokio, hyper, or TLS dependencies** (only `std`, `serde`/`serde_json`, and `hmac`, `sha2` and `getrandom` for the proof in section 3). Reads `mcp-http.json`, proxies NDJSON stdin/stdout to `http://127.0.0.1:<port>/mcp`, skips HTTP `202` notifications, handles `Transfer-Encoding: chunked`, retries once after reloading `mcp-http.json` on `401` (live token rotation) or when nothing was sent yet, never resends a request that may have run, answers a failed request by its id, and emits `"Open myOKR and turn on Run local MCP server in Settings > AI & MCP."` when the app or HTTP server is stopped.

## 3. Authentication & permission separation

- **Persistent bearer token (`mcp_http_token`):** Generated with 256-bit CSPRNG entropy and stored strictly via Rust-only `keyring::Entry::new("myokr", "mcp_http_token")`. `src-tauri/src/lib.rs`'s `ALLOWED_KEYCHAIN_KEYS` remains Dropbox-only. When the OS keychain is missing or cannot be read, falls back to an in-memory session token with a Settings warning, and leaves a saved token as it is.
- **The stdio proxy checks who is listening before it sends anything:** `GET /v1/hello?nonce=<hex>` returns `HMAC-SHA256(token, "myokr-http-hello:<port>:<client ip:port>:<nonce>")`. Only a server that holds the token can answer. The port and the client's address name that one connection, so another program cannot pass the question on over a connection of its own. The proxy sends the token and the request on that same connection only if the proof is right.
- **Accepted risk, clients that connect over HTTP:** Cursor, Claude Code, Codex and Antigravity send the token straight to the port and cannot check the proof. While myOKR is closed, another program on the same computer can take port 47821 and read the token from their next request. If myOKR reports that its port is in use and you do not know the program using it, close that program and press `Rotate token`. macOS and Windows can let two programs listen on one port without an error, so myOKR first tries to connect to the port, and does not start if something answers.
- **Accepted risk, the token in a command line:** while a command runs, other programs on the computer can read its arguments. The token is in them for a moment in `claude mcp add`, and for as long as `mcp-remote` runs if the token is in the URL.
- **Rotation is all or nothing:** it replaces the token in the keychain, `mcp-http.json` and the running server. If one of them fails, all three keep the token they had and Settings shows the error. A computer without a keychain can still rotate, for the current session only.
- **Header auth (default) & opt-in `?token=` query auth:** Constant-time SHA-256 comparison; `?token=` rejected unless explicitly enabled.
- **Independent permission toggles:**
  - `Run local MCP server` (default OFF, persisted in `myokr_mcp_http_enabled`).
  - `Allow AI reads` (default ON, persisted in `myokr_mcp_allow_read`).
  - `Allow AI edits (write bridge)` (default OFF, persisted in `myokr_mcp_bridge_enabled`).
  - `Allow AI to delete items` (default OFF, **session-only — OFF at launch and whenever the write bridge starts, never persisted**).
- **One saved copy of the permissions and the port:** only a click changes them, never a status read from Rust or a failed start. Every start uses them. Starting with edits off also closes a write bridge that was open. `Run local MCP server` is saved before the server starts or stops, so that a page that reloads meanwhile acts on it. If that fails, what really happened is saved instead: a server that cannot start at launch stays off until the user turns it on again. A page that finds the server running leaves the write bridge as the server has it.
- **Edits without reads:** a write answers only that it happened and the id of the item it created or changed, and refusals name items by id. The WebView learns this from `readEnabled` in each envelope, and a missing flag counts as off.
- **A new item needs an unused id:** a create or an added todo or comment whose id is taken is refused (`CONFLICT`), and so is a new task that gives two todos the same id, because an `ok` would say that all of it was created. The same call sent again with its `idempotencyKey` still gets its first answer.
- **Reads are refused twice:** Rust refuses a read tool by its name, and any `tools/call` in which it finds no name. The engine checks `readEnabled` again when a tool asks for stored data, because its JSON library can find a name where Rust finds none.
- **What the reads switch does not cover:** the Node CLI (`mcp-server/dist/index.mjs`). It opens the data file on disk with the user's own file access, and reads the live Day plan through the write bridge while that is on.
- **Built-in self-test:** `mcp_http_test_connection` probes `initialize` + `tools/list` over loopback directly against `127.0.0.1:<port>/mcp`.

## 4. Client setup contract

- **Google Antigravity** (`~/.gemini/config/mcp_config.json`), **Cursor** (`~/.cursor/mcp.json`), **Claude Code** (CLI + `.mcp.json` / `~/.claude.json`), **Codex CLI** (`~/.codex/config.toml`, TOML in both modes), and **Generic MCP JSON**: Streamable HTTP `url` with masked `<YOUR_TOKEN>` preview (real token injected only on `Copy config` / `Copy URL`). The commands for Claude Code first remove its earlier `myokr` entry, because `claude mcp add` refuses a name that is already there, and a rotated token would not get in. Codex reads its token from `MYOKR_MCP_TOKEN`. The tab offers an `export` line for it, or `setx` on Windows.
- **Claude Desktop** (`claude_desktop_config.json`): verified in the installed Claude Desktop binary (`app.asar`) that `url`-only entries in `claude_desktop_config.json` are skipped and Connectors block `localhost`/IPs/HTTP. Therefore Claude Desktop defaults to **Stdio proxy (Claude Desktop)** launching `myokr-mcp-stdio` with `args: []` and no `env` secret (with `npx -y mcp-remote` shown as secondary option). Claude Desktop on Windows breaks an argument that has a space, so `mcp-remote` gets the header value from `env`.
- **Development builds** publish `mcp-http.json` in their own folder, where the proxy does not look. A config copied from one carries that path in `MYOKR_MCP_HTTP_PATH`. So does one copied on Linux where `XDG_DATA_HOME` moves the data folder, because clients start the proxy without that variable.
- The stdio proxy works with the desktop app only. The Node CLI's `--http` host has no `/v1/hello`.

## 5. Verification

- Node host-agnostic MCP tests: `npm run mcp:typecheck && npm run mcp:test`
- Tiny stdio proxy tests & release build: `cargo test --manifest-path src-tauri/mcp-stdio/Cargo.toml && npm run mcp:stdio:build`. The tests drive the real binary over real pipes and sockets; CI runs them on Linux, macOS and Windows.
- Rust front door, WebView channel dispatch, discovery file, delete sub-op gate & rotation tests: `cargo test --manifest-path src-tauri/Cargo.toml`. Run `npm run mcp:stdio:build` first: the app does not compile without the proxy it bundles, and one test sends a request through it. CI runs the tests on Linux and macOS, and compiles the app on Windows.
- Both ends of the `Channel` replay `tests/fixtures/mcp-http-wire.json`, so a message changed on one side only fails a test. Both also try every tool in `tests/fixtures/mcp-tools.json`, which lists the reads, the writes and the deletes. The status that Settings read is held to `tests/fixtures/mcp-http-status.json` on both sides.
- Frontend lazy chunk check (`dist/index.html` must not preload `server-*.js` / `webStandardStreamableHttp-*.js`): `npm run build`
- E2E Playwright tests (including in-app 30-tool engine round-trip): `tests/mcp-setup-config.spec.ts`, `tests/mcp-setup.spec.ts`, `tests/mcp-inapp-engine.spec.ts`, `tests/mcp-write-bridge.spec.ts`, `tests/settings-revamp.spec.ts`
- By hand, because no test runs the whole app: open it, turn the server on and press `Test connection`. That goes through HTTP, the `Channel` and the engine, and changes nothing.
- Release bundle size verification: `npm run tauri build` (`myOKR.app` ~6.7–7.5 MB vs ~70 MB prior).
