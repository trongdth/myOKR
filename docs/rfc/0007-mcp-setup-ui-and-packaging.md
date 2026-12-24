# RFC 0007: MCP Setup UI in Settings & Desktop Packaging

## 1. Status & goal

**Status:** Built, superseded by [RFC 0008](./0008-local-streamable-http-mcp-server.md) for zero-sidecar in-app HTTP execution and `myokr-mcp-stdio` proxy packaging (Desktop-only; `mobile/` is out of scope; depends on [RFC 0005](./0005-local-mcp-server-readonly.md) and [RFC 0006](./0006-local-mcp-write-bridge.md))

> Parts of this RFC are history. The Bun-compiled sidecar and its scripts no longer exist, and the access token now lives in the OS keychain, where Settings can reveal, copy and rotate it at any time. RFC 0008 describes what ships today, how it is built and how the saved choices work.

This RFC adds a clean **AI & MCP** tab inside `Settings` so personal OKR users can connect Claude Desktop, Cursor, Google Antigravity or another MCP client without hunting for file paths. The TypeScript MCP server ships with the desktop app as a self-contained sidecar, so setup does not depend on the user's Node installation or shell `PATH`.

## 2. Why

Even a great MCP server will sit unused if connecting it requires cloning a repo, finding `~/Library/Application Support/com.trongdth.myokr/myokr-data.automerge`, generating a bearer token by hand, editing JSON from scratch and installing the right Node version for a GUI client that may not see the shell `PATH`.

At the same time, RFC 0006's local write bridge needs a clear home for enabling writes, granting delete access, checking activity and rotating the token without breaking the frozen sidebar (`docs/design-system.md`).

## 3. How it works

`Settings` (`src/components/SettingsApp.tsx`) adds a third tab alongside `Session defaults` and `Cloud sync`. The sidebar stays untouched.

```mermaid
flowchart LR
  User["User opens Settings > AI & MCP"] --> Copy["Copy the myokr entry"]
  Copy --> Client["Add it inside mcpServers in an AI client"]
  Client --> Read["AI reads myOKR data from disk"]
  User --> Toggle["Enable the local write bridge"]
  Toggle --> Bridge["Rust listens on 127.0.0.1:0"]
  Bridge --> Write["Writes flow through the running WebView and updateQueue"]
  Bridge --> Status["Settings polls bridge status"]
```

### Flow & module boundaries

1. **Settings navigation**: extend `SettingsTab` in `src/lib/navigation.ts`, the tab strip and dynamic header in `src/components/settings/SettingsTabStrip.tsx`, and the lazy-rendered content in `src/components/SettingsApp.tsx`. The MCP tab uses the existing Settings shell, semantic tokens and 900px re-stacking. `navigateToSection('mcp')` opens it without navigating away from Settings.

2. **One runtime, one launch descriptor**: Tauri bundles `mcp-server/dist/sidecar.mjs` as a Bun-compiled executable through `bundle.externalBin`. `scripts/build-mcp-sidecar.mjs` writes the target-triple-named binary; the Tauri dev/build hooks run it and the release workflow installs Bun. `mcp_get_runtime_info` in `src-tauri/src/mcp_bridge.rs` returns a DTO with `platform`, server availability, `serverPath`, `dataPath` and an optional `launch = { command, args, env }` descriptor. The descriptor already includes the exact command and `MYOKR_DATA_PATH`, so the UI never reconstructs a command or guesses platform paths. The app only reports paths; it does not spawn the sidecar or grant shell permission to the WebView. A compiled executable has no Node prerequisite.

3. **Bridge state is a single controller**: `src/lib/mcp-bridge-controller.ts` owns bootstrap, runtime info, bridge actions and the session preference. `App.tsx` calls `initMcpBridgeController()` once. StrictMode and late Settings mounts share that promise, and the WebView Channel is registered before any auto-start. Rust remains the source of truth for `running`, `deleteEnabled` and `lastRequestEpochMs`; `localStorage` only remembers the user's choices. The controller serializes actions, handles failures without optimistic state, and stops stale status responses overwriting an action result.

4. **Client setup is copy-only**: `src/lib/mcp-setup-config.ts` creates one merge-ready `"myokr": { command, args, env }` entry. The user adds it inside their existing `mcpServers` object; myOKR never rewrites another app's config. The four presets are Claude Desktop, Cursor, Google Antigravity and Generic MCP JSON. Claude Desktop and Antigravity file locations came from their current documentation. Cursor's public docs currently redirect to another product surface, so Cursor intentionally shows settings-UI guidance and no guessed local path. The copied entry is identical when the bridge is on or off and never contains a token. `src/lib/clipboard.ts` uses the Tauri clipboard plugin's write-only permission.

5. **Status without sticky connection claims**: the tab shows server availability from the runtime check, bridge state from Rust, and either `Waiting for a request` or the timestamp of the latest authenticated request. It never shows an MCP `Connected` chip. While the tab is mounted, visible and the bridge is running, the controller polls `mcp_bridge_status` every 2 seconds without overlapping requests and marks the value stale after a failed poll. A new bridge start resets the activity baseline to zero.

6. **Delete permission is per bridge session**: `mcp_bridge_start` takes no delete preference and always starts with delete OFF. `mcp_set_delete_enabled(true)` is rejected while the bridge is off; stopping drops delete access. Stopping also revokes new requests on loopback connections that were already accepted; requests already authorised before the stop may finish. `localStorage` has no delete key, and bootstrap removes the legacy `myokr_mcp_allow_delete` value from older builds. The controller and UI read the live status only. Rust forwards the current authority as `deleteEnabled` in every `BridgeEnvelope`; the WebView's second line of defence checks that value rather than a browser preference.

7. **Token rotation**: the token card never reads, renders or copies a token, and neither does `mcp_get_runtime_info`. `Rotate token` is disabled while the bridge is off and opens a non-danger `ConfirmModal` when it is available. After confirmation the Rust command replaces the in-memory token and atomically refreshes the private discovery file. AI clients can reload the file and retry; requests already in progress are not cancelled.

### Screen sketch

```text
Settings
[ Session defaults ]  [ Cloud sync ]  [ AI & MCP ]
------------------------------------------------------------------
Local MCP server                               Server available

Connect Claude Desktop, Cursor, Antigravity or another MCP client
to your local myOKR data. Read-only tools work when myOKR is closed.

Write bridge listening
Waiting for a request

Allow AI edits (local write bridge)                              [ On ]
Allow AI to delete items                                         [ Off ]

Client setup                                     Copy only
  [ Claude Desktop v ]
  Open Settings > Developer > Edit Config, then merge this entry
  inside mcpServers. Keep your other servers and restart.
  Common config location: ~/Library/.../claude_desktop_config.json

  Add this entry inside mcpServers                 [ Copy config ]
  "myokr": {
    "command": "/Applications/myOKR.app/Contents/MacOS/myokr-mcp",
    "args": [],
    "env": { "MYOKR_DATA_PATH": ".../myokr-data.automerge" }
  }

Access token                                       Local only
  The token is never shown or copied. Rotating changes new requests
  without editing client config.                       [ Rotate token ]
```

## 4. Data

- **Automerge CRDT (`AppState`):** zero schema changes. Never store MCP tokens or local machine paths in `AppState`; they would upload to Dropbox and break across machines.
- **OS keychain (`keyring`):** still reserved exclusively for Dropbox credentials. Bridge tokens remain ephemeral in Rust memory and the private runtime file.
- **Runtime discovery (unchanged from RFC 0006):** `com.trongdth.myokr.bridge/mcp-bridge.json` contains version, port, pid, instanceId, token and deleteEnabled. It is device-local, written with private permissions, and removed on exit. A bridge's `deleteEnabled` starts false and can change only through an authenticated Tauri command while it is running.
- **`localStorage`:** `myokr_mcp_bridge_enabled` is `'true' | 'false'` and defaults to false. It is the saved `Allow AI edits` choice: it starts the write bridge at launch when the HTTP server is off, and sets the edits permission each time that server starts (RFC 0008). There is no persisted delete permission.
- **Client config:** only the merge-ready myOKR entry built from the runtime launch descriptor. It contains a command, arguments and data path, never a bearer token or bridge discovery path.
- **Mobile (`mobile/`):** out of scope; no shared shape or behavior changes.

## 5. Safety

- **Zero secret disclosure:** neither the DOM, the copied entry, `mcp_get_runtime_info`, logs nor `localStorage` receives the bearer token. The Settings card describes token lifecycle without reading the file.
- **Zero credential or keychain leak:** no new keychain keys; bridge tokens stay in Rust memory and the private companion file. The runtime directory stays outside the WebView's AppData scope.
- **Delete access cannot be pre-armed:** a new bridge always starts OFF even if a previous session allowed deletes. The UI cannot enable it while off; the backend rejects the same call. Revoking it while the bridge runs affects subsequent requests, including requests sent on a connection accepted before the stop. Any request already authorised may finish, which is stated in the rotate copy too.
- **One primary action:** `Copy config` is the only solid primary CTA on the tab. Copy failure never claims success; success lasts 2 seconds. Presets are guidance only and never write other files.
- **No hidden runtime dependency:** the sidecar is self-contained. If the executable is missing, the UI reports `Server not found`, hides the broken preview and disables setup until a recheck succeeds. The bridge's actual state remains independent.
- **Design-system compliance:** frozen sidebar, sentence case, semantic tokens only, no new shortcuts, no amber except streak usage, and no full-width prose em dashes. Responsive behavior follows `docs/design-system.md`.
- **Platform coverage:** the Tauri release matrix builds macOS, Windows and Linux. The Bun-compiled sidecar is built in the same target-triple build and covered by tests that run with Node missing from `PATH`.

## 6. Settled decisions (from `/grilling` and implementation review)

1. **Distribution:** ship a self-contained MCP sidecar through Tauri `externalBin`, built from the existing MCP bundle. Do not use the user's Node or `nodeAvailable`. A one-time packaging gate checks the compiled binary on all release OSes. If Bun compilation cannot meet that gate, fall back to bundling a pinned Node runtime plus the JS entry under resources for all OSes; no branch returns to asking the user to install Node.
2. **Client scope:** Claude Desktop, Cursor, Google Antigravity and Generic MCP JSON. Only claim support or locations verified against current official guidance; Cursor uses settings-UI guidance without a guessed path.
3. **Clipboard contract:** copy one merge-ready `"myokr"` entry, never a whole config file. Preserve all other servers. Payload is identical for read-only and write-enabled modes.
4. **Status semantics:** factual server and bridge state plus last request time. No persistent `Connected` label and no claim that a client is configured when only the bridge is running.
5. **Delete permission lifetime:** separate opt-in, usable only while running, reset on every bridge stop/start and app launch; never persisted.
6. **Auto-start:** if the write bridge was enabled, myOKR starts it again next launch with delete OFF. Turning it off stops the bridge and clears that preference. A bridge that fails to start at launch does not clear it.
7. **No auto-install:** v1 never writes Claude Desktop, Cursor or Antigravity config files. The "Write to config" flow remains future work.
8. **Platforms:** macOS, Windows and Linux, matching the release workflow.
9. **Runtime contract:** replace the draft's `mcp_get_paths` idea with the richer launch descriptor; `mcp_bridge_start` no longer accepts a delete flag; delete authority travels in each WebView envelope.
10. **Tauri compatibility:** pin the clipboard plugin to the release line compatible with the repository's locked Tauri runtime so adding copy support does not silently upgrade the desktop runtime.

## 7. Build steps

1. **Package the runtime** (`mcp-server/src/sidecar.ts`, `mcp-server/build.mjs`, `scripts/build-mcp-sidecar.mjs`, `package.json`, `src-tauri/tauri.conf.json`, `.github/workflows/release.yml`): build the sidecar entry, compile with Bun, wire Tauri external binaries and hooks, and pin Bun in release CI.
2. **Expose runtime and permission invariants** (`src-tauri/src/mcp_bridge.rs`, `src-tauri/src/lib.rs`): add `mcp_get_runtime_info` and its DTO, make start/stop/delete obey per-session deletion, add `deleteEnabled` to the BridgeEnvelope, and register the command. Add Rust tests for descriptors, missing binaries, rejected pre-arming and stop reset.
3. **Add the typed frontend seam** (`src/lib/mcp-bridge-controller.ts`, `src/lib/mcp-setup-config.ts`, `src/lib/clipboard.ts`): one bootstrap/controller store, auto-start preference, status polling, platform-aware preset guidance, merge-ready config builder and write-only clipboard adapter.
4. **Build the tab** (`src/components/McpSettingsApp.tsx`, Settings navigation and styles, `App.tsx` bootstrap, Tauri mocks and clipboard mock): status, switches, presets, preview, copy, rotate confirmation/errors, deep link, responsive styles and legacy-key cleanup.
5. **Verify** (`tests/mcp-setup.spec.ts`, `tests/mcp-setup-config.spec.ts`, existing bridge/UI suites, `mcp-server/test/sidecar-artifact.test.mjs`): state transitions and failures, no-secret assertions, polling, repeat restart behavior, compiled-binary no-Node MCP smoke, Rust tests, full Playwright, typecheck and production build.

## 8. Verification

- `npm run mcp:typecheck`, `npm run mcp:test`, `npx tsc --noEmit`, `npx playwright test`, and Rust `cargo test` cover the real bridge boundary, config builder and Tauri-mocked UI flows.
- The sidecar's own checks went away with it. RFC 0008 lists the ones for the stdio proxy that replaced it.
