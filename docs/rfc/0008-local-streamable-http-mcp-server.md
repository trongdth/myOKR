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
  Proxy -->|"reads 0600 mcp-http.json\nPOST 127.0.0.1:<port>/mcp"| Rust
  Rust -->|"tauri::ipc::Channel\n(deadline + deleteEnabled)"| WebView["Lazy In-App MCP Engine\nsrc/lib/mcp-inapp-server.ts\nWebStandardStreamableHTTP + 30 tools"]
  WebView -->|"Direct in-memory reads\n& Rule-11 Automerge writes"| CRDT["Live AppState + mcp-write-handler\n(1 copy of Automerge WASM)"]
```

- **Host-agnostic shared MCP tools (`mcp-server/src/host.ts`):** All 30 tools and 3 prompts accept `McpToolHost` (`loadState`, `readLiveFocus`, `executeWrite`) with zero `node:*` imports. The standalone Node CLI (`mcp-server/src/node-host.ts` + `dist/index.mjs`) continues to pass all 32 Node/CLI/HTTP tests without tool duplication.
- **Lazy in-app WebView MCP engine (`src/lib/mcp-inapp-server.ts`):** Dynamically imports `createMyOkrMcpServer`, `McpHostError`, and `@modelcontextprotocol/sdk`'s `WebStandardStreamableHTTPServerTransport` only on the first incoming HTTP MCP request. Reads live Automerge state directly in memory (`normalizeAppState(await getAutomergeDoc())`) and routes live Day plan reads + all writes through `executeBridgeEnvelopeInMemory` (preserving Rule-11 queue serialization, 10-minute idempotency, `BridgeDiskPersistError` caching, and live UI sync events).
- **Hardened Rust front door (`src-tauri/src/mcp_http.rs`):** Owns the public `127.0.0.1:<port>` listener, holds macOS App Nap suppression (`mcp_bridge::app_nap`) while running (even in read-only mode), enforces `Host` (`127.0.0.1:<port>` / `localhost:<port>`), rejects browser cross-origin headers (`Origin`, `Referer`, `Sec-Fetch-Site/Dest/User`, permitting bare `Sec-Fetch-Mode: cors` from Node/Bun `undici fetch()`), blocks framing smuggling headers, caps request bodies at `256 KB` (`413`), limits concurrent connections (`32`), rate-limits post-auth traffic (`120` req/min), enforces Read/Write/Delete gates (including destructive sub-ops via `requires_delete_permission`), and dispatches to the WebView over a Tauri `Channel` (`12s` deadline / `15s` timeout).
- **Private HTTP discovery file (`mcp-http.json`):** Written atomically with `0600` (`O_NOFOLLOW`) inside `com.trongdth.myokr[.dev].bridge/mcp-http.json` (`{ version, port, pid, token }`) on start, atomically refreshed on rotate, and removed if owned by current PID on stop/shutdown.
- **Tiny pure-Rust Claude Desktop proxy (`src-tauri/mcp-stdio/`):** Console-subsystem binary with **zero Tauri, AppKit, WebKit, tokio, hyper, or TLS dependencies** (only `std` + `serde`/`serde_json`). Reads `mcp-http.json`, proxies NDJSON stdin/stdout to `http://127.0.0.1:<port>/mcp`, skips HTTP `202` notifications, handles `Transfer-Encoding: chunked`, retries once after reloading `mcp-http.json` on `401` (live token rotation), and emits `"Open myOKR and turn on Run local MCP server in Settings > AI & MCP."` when the app or HTTP server is stopped.

## 3. Authentication & permission separation

- **Persistent bearer token (`mcp_http_token`):** Generated with 256-bit CSPRNG entropy and stored strictly via Rust-only `keyring::Entry::new("myokr", "mcp_http_token")`. `src-tauri/src/lib.rs`'s `ALLOWED_KEYCHAIN_KEYS` remains Dropbox-only. When the OS keychain is unavailable, falls back to an in-memory session token with a Settings warning.
- **Header auth (default) & opt-in `?token=` query auth:** Constant-time SHA-256 comparison; `?token=` rejected unless explicitly enabled.
- **Independent permission toggles:**
  - `Run local MCP server` (default OFF, persisted in `myokr_mcp_http_enabled`).
  - `Allow AI reads` (default ON, persisted in `myokr_mcp_allow_read`).
  - `Allow AI edits (write bridge)` (default OFF, persisted in `myokr_mcp_bridge_enabled`).
  - `Allow AI to delete items` (default OFF, **session-only — resets to OFF on every start and launch, never persisted**).
- **Built-in self-test:** `mcp_http_test_connection` probes `initialize` + `tools/list` over loopback directly against `127.0.0.1:<port>/mcp`.

## 4. Client setup contract

- **Google Antigravity** (`~/.gemini/config/mcp_config.json`), **Cursor** (`~/.cursor/mcp.json`), **Claude Code** (CLI + `.mcp.json` / `~/.claude.json`), **Codex CLI** (`~/.codex/config.toml`), and **Generic MCP JSON**: Streamable HTTP `url` with masked `<YOUR_TOKEN>` preview (real token injected only on `Copy config` / `Copy URL`).
- **Claude Desktop** (`claude_desktop_config.json`): verified in the installed Claude Desktop binary (`app.asar`) that `url`-only entries in `claude_desktop_config.json` are skipped and Connectors block `localhost`/IPs/HTTP. Therefore Claude Desktop defaults to **Stdio proxy (Claude Desktop)** launching `myokr-mcp-stdio` with `args: []` and no `env` secret (with `npx -y mcp-remote` shown as secondary option).

## 5. Verification

- Node host-agnostic MCP tests: `npm run mcp:typecheck && npm run mcp:test`
- Tiny stdio proxy tests & release build: `cargo test --manifest-path src-tauri/mcp-stdio/Cargo.toml && npm run mcp:stdio:build`
- Rust front door, WebView channel dispatch, discovery file, delete sub-op gate & live rotation tests: `cargo test --manifest-path src-tauri/Cargo.toml`
- Frontend lazy chunk check (`dist/index.html` must not preload `server-*.js` / `webStandardStreamableHttp-*.js`): `npm run build`
- E2E Playwright tests (including in-app 30-tool engine round-trip): `tests/mcp-setup-config.spec.ts`, `tests/mcp-setup.spec.ts`, `tests/mcp-write-bridge.spec.ts`, `tests/settings-revamp.spec.ts`
- Release bundle size verification: `npm run tauri build` (`myOKR.app` ~6.7–7.5 MB vs ~70 MB prior).
