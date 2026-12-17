# RFC 0007: MCP Setup UI in Settings & Desktop Packaging

## 1. Status & goal

**Status:** Draft (Desktop-only; `mobile/` is out of scope; depends on [RFC 0005](./0005-local-mcp-server-readonly.md) and [RFC 0006](./0006-local-mcp-write-bridge.md))

This RFC adds a clean **AI & MCP** tab inside `Settings` so personal OKR users can connect Claude Desktop, Cursor, or Antigravity with one-click config copy instead of hunting for file paths. It also defines how the TypeScript MCP server is packaged alongside the `myOKR` desktop app so everyday users can set it up reliably.

## 2. Why

Even a great MCP server will sit unused if connecting it requires cloning a repo, finding `~/Library/Application Support/com.trongdth.myokr/myokr-data.automerge`, generating a secret token by hand, and editing JSON from scratch.

At the same time, security controls from RFC 0006 (turning the local write bridge on or off, rotating the bearer token, and checking connection status) need a clear home in the desktop app without breaking the frozen sidebar (`docs/design-system.md`).

## 3. How it works

`Settings` (`src/components/SettingsApp.tsx`) currently has two tabs (`Session defaults` and `Cloud sync`). Adding a third tab (`AI & MCP`) inside the existing `SettingsTabStrip` keeps the sidebar untouched and mirrors the exact pattern used by `SyncApp.tsx`.

```mermaid
flowchart LR
  User["User opens<br/>Settings -> AI & MCP"] --> Toggle["Enable local write bridge<br/>(off by default; read-only always ready)"]
  Toggle -->|"Starts 127.0.0.1 bridge &<br/>writes 0600 runtime file"| Bridge["src-tauri starts<br/>127.0.0.1 bridge"]
  User --> Pick["Pick AI client preset<br/>(Claude Desktop / Cursor / Generic JSON)"]
  Pick --> Copy["Click Copy config<br/>(resolved binary + data path; no bearer token)"]
  Copy --> Paste["User pastes into AI client<br/>and restarts client"]
  Paste --> Live["Status updates to Connected<br/>when first request arrives"]
```

### Flow & module boundaries

1. **Extend `Settings` tab strip (`src/lib/navigation.ts`, `src/components/SettingsApp.tsx`, `src/components/settings/SettingsTabStrip.tsx`):**
   - Extend `SettingsTab = 'session-defaults' | 'sync' | 'mcp'`.
   - Render a new `McpSettingsApp.tsx` component inside the existing `.settings-shell` layout (zero sidebar changes, zero layout jump per `docs/design-system.md`).
2. **Settings UI controls (`src/components/McpSettingsApp.tsx`):**
   - **Status row:** Shows current mode (`Read-only ready` when bridge is off; `Local bridge listening` with last-request timestamp when enabled).
   - **Local write bridge toggle (opt-in, default off):** Calls `mcp_bridge_start` / `mcp_bridge_stop` (persisting `myokr_mcp_bridge_enabled`). Rust generates an ephemeral 256-bit CSPRNG token per bridge start in memory and writes the discovery + token file (`mcp-bridge.json`) atomically (`0700`/`0600` + `O_NOFOLLOW` on POSIX; `%LOCALAPPDATA%` user-profile ACLs + `share_mode(0)` lock on Windows) in a sibling directory outside WebView's `AppData` scope. A nested `"Allow AI to delete items"` checkbox (default off, `myokr_mcp_allow_delete`) calls `mcp_set_delete_enabled` to gate destructive delete tools and destructive sub-operations (`todoOps.removeIds`, `commentOps.removeIds`, `reset_auto`, and empty `set_plan { taskIds: [] }`).
   - **Client config snippet & one-click copy:** Selector for `Claude Desktop`, `Cursor`, or `Generic MCP JSON`. Copies the resolved executable path and optional `MYOKR_DATA_PATH` to the clipboard without embedding any bearer token (the MCP server reads the live token directly from the `0600` runtime discovery file), and shows a 2-second `Copied` confirmation.
   - **Rotate token button:** Opens `ConfirmModal` explaining active write sessions will seamlessly re-authenticate from the refreshed `0600` runtime file (while any older cached token is immediately invalidated in Rust).
3. **Packaging the TypeScript MCP server:**
   - Bundle `mcp-server/` into a single minified JS entry (`mcp-server/dist/index.mjs`) during `npm run build` and ship it inside Tauri's bundled `resources` directory (or package as a standalone sidecar binary via Tauri `externalBin` — see Open Questions).
   - Expose a Tauri command `mcp_get_paths()` returning the resolved OS-specific `dataPath` and bundled `serverPath` so the Settings UI never guesses paths.

### Screen sketch (`Settings -> AI & MCP`)

```text
Settings
[ Session defaults ]  [ Cloud sync ]  [ AI & MCP ]
------------------------------------------------------------------
Local MCP server                                  Read-only ready

Connect Claude Desktop, Cursor, or Antigravity to your local
myOKR data. Everything stays on this computer.

  Allow AI edits (local write bridge)                      [ Off ]
  When off, AI clients can read goals and reviews but cannot
  create or edit data.

Client setup
  [ Claude Desktop v ]                      [ Copy config ]

  +------------------------------------------------------------+
  | {                                                          |
  |   "mcpServers": {                                          |
  |     "myokr": {                                             |
  |       "command": "...",                                    |
  |       "args": [".../myokr-mcp.mjs"]                        |
  |     }                                                      |
  |   }                                                        |
  | }                                                          |
  +------------------------------------------------------------+

Access token
  Ephemeral per bridge session in the 0600 runtime file. Never synced to Dropbox.
                                            [ Rotate token ]
```

## 4. Data

- **Automerge CRDT (`AppState`):** Zero schema changes. Never store MCP tokens or local machine paths inside `AppState` (they would upload to Dropbox and leak or break across machines).
- **OS Keychain (`keyring` via `src-tauri`):** Reserved exclusively for Dropbox credentials (`secure_get`/`secure_set`/`secure_delete` restricted to `DROPBOX_KEYS`). MCP bridge tokens are ephemeral per bridge session and live only in Rust memory + the `0600` sibling runtime file (`com.trongdth.myokr.bridge/mcp-bridge.json`).
- **`localStorage`:** Device-local preference keys, wrapped in `try/catch` (Persistence Rule 8):
  - `myokr_mcp_bridge_enabled`: `'true' | 'false'` (controls whether `App.tsx` auto-starts the local write bridge on launch; default `'false'`).
  - `myokr_mcp_allow_delete`: `'true' | 'false'` (controls whether `*_delete_*` tools are allowed by the bridge; default `'false'`).
- **Mobile (`mobile/`):** Out of scope.

## 5. Safety

- **Zero secret disclosure in UI or copied snippets:** Never render or embed the raw bearer token in DOM text or the copied AI client JSON config (whether the write bridge is enabled or disabled); `mcp-server` reads the ephemeral token directly from the `0600` runtime discovery file at call time.
- **Zero Dropbox credential or keychain leak (Persistence Rule 8):** Ephemeral bridge tokens live strictly in Rust memory + the `0600` runtime discovery file outside WebView `AppData` — never in `AppState`, OS keychain (reserved exclusively for `DROPBOX_KEYS`), `localStorage`, or AI client config JSON.
- **Safe destructive confirmation:** `Rotate token` uses `ConfirmModal` before invalidating existing clients.
- **Graceful missing-runtime feedback:** If using a Node-based bundle and `node` is not found on `PATH`, `mcp_get_paths()` reports `nodeAvailable: false` and the Settings UI shows a plain-English hint instead of generating a broken config.
- **Design-system compliance:** Flat architectural card inside existing `.settings-shell`, semantic tokens only (`--color-primary` for the single primary `Copy config` button, `--color-success` for active status), sentence case everywhere, zero prose em-dashes in UI copy, frozen sidebar, and no new keyboard shortcuts (ADR-0011).

## 6. Open questions

1. **Distribution format (Node bundle vs standalone sidecar binary):** Should v1 ship the bundled `mcp-server/dist/index.mjs` run with the user's installed `node` (tiny app bundle overhead, great for developers already running Claude/Cursor), or compile a standalone Node/Bun sidecar binary via Tauri `externalBin` (zero Node prerequisite for non-technical users, adds ~30–50 MB to installer size)?
2. **Token passing to MCP server (Resolved per RFC 0006):** The MCP server reads the live ephemeral token directly from the `0600` runtime discovery file (`mcp-bridge.json`), so the user never pastes a secret into another app's JSON config and token rotation works without restarting AI clients.
3. **Auto-install button for Claude Desktop / Cursor:** Keep v1 strictly copy-to-clipboard (never modifying another app's config files on disk), or add an optional `"Write to Claude Desktop config"` button later?

## 7. Build steps

1. **Add Tauri commands for MCP status, paths, and token rotation (`src-tauri/src/lib.rs`, `src-tauri/src/mcp_bridge.rs`):** Expose `mcp_get_paths` alongside `mcp_bridge_status`, `mcp_bridge_start`, `mcp_bridge_stop`, `mcp_rotate_token`, and `mcp_set_delete_enabled` using `AppData`/sibling runtime path resolution (ephemeral `mcp-bridge.json` token, keeping OS `keyring` strictly for Dropbox credentials).
2. **Wire `mcp-server/` build artifact into Tauri bundle (`package.json`, `src-tauri/tauri.conf.json`):** Build `mcp-server/dist/index.mjs` during `npm run build` and include it in bundle resources (or `externalBin` if sidecar is chosen in Open Question 1).
3. **Add `AI & MCP` tab to `Settings` (`src/lib/navigation.ts`, `src/components/SettingsApp.tsx`, `src/components/settings/SettingsTabStrip.tsx`, `src/components/McpSettingsApp.tsx`):** Build status row, write-bridge toggle, client preset selector, one-click `Copy config`, and `ConfirmModal`-gated `Rotate token`.
4. **Add mocked Tauri tests & Playwright coverage:** Mock the new Tauri commands in `src/mocks/tauri-api.ts`, verify clipboard payload differences between read-only and write-enabled modes, token rotation confirmation, and clean layout in `Settings`.
