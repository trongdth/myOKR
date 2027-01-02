# Automerge + localStorage: Development Rules

Rules for touching the persistence layer. Written after the 2026-07-13 data-loss
incident; every rule here traces to a real bug or near-miss. **Read this before
modifying `src/lib/automerge-storage.ts`, `src/lib/dropbox-service.ts`, or any
code that persists data.**

## Architecture in one minute

All user data lives in **one Automerge CRDT document** (`AppState`), persisted
to a single binary file and optionally synced to Dropbox:

```
UI components
    │  load*/save* helpers (okr-storage, pomodoro-storage, habit-storage)
    ▼
automerge-storage.ts
    ├─ currentDoc        in-memory Automerge doc (THE source of truth at runtime)
    ├─ persistedBuffer   in-memory mirror of the on-disk bytes
    ├─ updateQueue       serial queue — ALL doc mutations go through it
    ▼
myokr-data.automerge    (Tauri AppData; snapshot + appended incremental chunks)
    ├─ .bak              the file before the last compaction or sync merge (each one rewrites it)
    ├─ .pre-fold.bak     the local file before a remote with no shared history was folded in (rule 6)
    └─ .corrupt          stash of an unloadable main file (written by recovery)
    ▼
Dropbox /myokr-data.automerge   (merge-based sync every 15 min + 5 s after start)
```

`localStorage` is **only** for device-local ephemera (prefs, tokens, flags) —
never user data. Current keys:

| Key                                                            | Owner                               | Purpose                                                                                                        |
| -------------------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `myokr_active_section`                                         | App.tsx                             | last visited section                                                                                           |
| `myokr_timer_state`                                            | pomodoro-storage                    | live Pomodoro timer state (the `AppState.timerState` field is a migration leftover — live persistence is here) |
| `myokr_today_plan`                                             | today-focus                         | today's locked plan, self-expires by date                                                                      |
| `myokr_day_plan_prompt`                                        | prompt-store                        | the Day plan prompt slot's record of today's prompt and its weekly backoff (RFC 0002)                         |
| `myokr_drift_nudge_dismissed`                                  | prompt-store                        | the per-key-result "Not today" snooze ladder, pruned only on write (RFC 0002)                                  |
| `myokr_review_nudge_state`                                     | prompt-store                        | the weekly review prompt's target week, shown days, "Not this week", and the hidden One change week (RFC 0003) |
| `myokr_first_win_state`                                        | prompt-store                        | First-Win setup done, the cold-start prompt's shown days and "Not this cycle" for one cycle month, the first zero sighting and the first-progress line (RFC 0004). Device-local, parsed field by field, never in the Automerge doc |
| `myokr_mcp_http_enabled`                                       | mcp-bridge-controller               | whether to start the local MCP HTTP server on the next launch (RFC 0008)                                       |
| `myokr_mcp_http_port`                                          | mcp-bridge-controller               | the port that server listens on; 47821 when missing or outside 1024-65535                                      |
| `myokr_mcp_allow_read`                                         | mcp-bridge-controller               | the saved "Allow AI reads" choice, on when missing (RFC 0008)                                                  |
| `myokr_mcp_bridge_enabled`                                     | mcp-bridge-controller               | the saved "Allow AI edits" choice, off when missing. Every start of the HTTP server uses it; with that server off, it starts the write bridge alone at launch (RFC 0007, RFC 0008). MCP delete access is session-only and never stored here |
| `myokr_mcp_allow_url_token`                                    | mcp-bridge-controller               | the saved "Allow token in URL query" choice, off when missing. The token itself stays in the OS keychain, never here |
| `myokr_force_sync_overwrite`                                   | automerge-storage / dropbox-service | see "Compaction contract" below                                                                                |
| `dropbox_client_id`, `dropbox_refresh_token`, `last_sync_time` | SyncApp / App.tsx                   | Dropbox credentials + status                                                                                   |
| `mock_fs_*`                                                    | src/mocks/fs.ts                     | **tests only** — base64 file contents standing in for Tauri fs                                                 |

## Hard rules

### 1. Every doc mutation goes through `updateAutomergeDoc`

Never assign `currentDoc`, `persistedBuffer`, or `isUpdating` directly, and
never call `Automerge.change` on `currentDoc` outside the queue. The queue
serializes writes; bypassing it corrupts the incremental baseline (the
`persistedBuffer`-mirrors-disk invariant). The only sanctioned backdoor is
`getQueueInfoForTesting`, which is dev-only and test-only.

### 2. A queued task must always settle

Every code path inside a queued task must `resolve` or `reject`. A task that
never settles stalls the queue forever — every later save silently hangs.

### 3. The UI must never block on persistence

Act on user intent first (close the dialog, update the state), then persist
with `.catch(console.error)`. Incident: "Get Started" awaited
`saveWalkthroughState` before hiding the overlay; when storage was broken the
overlay became undismissable. Worst case of save-after-act is re-showing
something once — strictly better than a dead UI.

### 4. Never persist a merge as appended chunks

After `Automerge.merge`, persist with a full `Automerge.save()` snapshot (one
document chunk). **This was the root cause of the 2026-07-13 data loss**: a
merge that pulled in a large foreign history was appended as ~215 change
chunks, and one-shot `Automerge.load` of that file exhausts WASM memory even
though each chunk applies fine individually. `saveIncremental` appends are only
for ordinary local edits.

### 5. Corrupt bytes must never become the baseline

If `Automerge.load(buffer)` fails at startup:

- stash `buffer` to `myokr-data.automerge.corrupt` (it is usually recoverable — see playbook);
- recover from `.bak` or `Automerge.init()`, then persist a fresh `save()` snapshot as the new main file;
- **never** set `persistedBuffer = buffer`, never let `buffer` reach the compaction path (it would overwrite the good `.bak`), and abort (`throw`) rather than continue if the stash write fails.

### 6. The compaction contract

Compaction (`compactDoc`) rebuilds the doc with a **fresh actor id and no
history**. Consequences you must preserve:

- `.bak` is written from the verified pre-compaction buffer _before_ the main file is overwritten. Keep it reversible.
- A compacted doc must **never CRDT-merge** with a remote written before the compaction: with no shared history, every root key is re-decided as a conflict with an unpredictable winner. This silently reverts user data (observed live — "the merge lottery").
- Therefore compaction sets `FORCE_SYNC_OVERWRITE_FLAG`; while set, `syncWithDropbox` **replaces** the remote instead of merging, then clears the flag only after a successful upload.
- In `syncWithDropbox`, read the flag **after** `await getAutomergeBinary()` — that await guarantees init (and any compaction) has finished setting it.
- This force-overwrite assumes a **single device**: with another one it replaces whatever that device uploaded since (see the limits below).
- The same lottery hits any merge of docs that share no history, not only after compaction: a new device's first sync (its doc is only its own migration), or a remote another device rebuilt by compaction. On both desktop (`src/lib/foreign-merge.ts`) and mobile (`mobile/rust/src/foreign_merge.rs`, RFC 0009), `mergeExternalBinary` therefore never plain-merges them. It detects the case (`sharesHistory` / `shares_history`), keeps the local file as `.pre-fold.bak`, and instead adopts the remote doc and pushes the local items into its lists in place (`foldLocalIntoRemote` / `fold_local_into_remote`). No item is lost, except that a week keeps one review: items are told apart by id (a non-blank string), or by content when they have none, and a root key it does not know is folded too. Tasks are matched more closely: one with no id, a placeholder or a repeated id counts as the `legacy-<hash of its content>` id the mobile app derives for it (RFC 0009 §3, "Records with no id"). The phone gives both sides' tasks that id before folding, and fails the fold if it cannot; `foreign-merge.ts` derives the same one without writing it (`src/lib/legacy-ids.ts`, held in step by the vectors in `mobile/rust/tests/fixtures/legacy_id_vectors.json`). Where both sides have the same thing the remote's stays: the remote version of an item, its settings and its walkthrough state. The exceptions: `timerState` stays this device's; a week keeps one review, and a finished one replaces a draft (as `saveCompletedReview` does); a local cycle for a month the remote has is adopted by the remote's cycle, with its goals and reviews moved under it; and on a day both have, the sessions are united and the totals are never lower than either side's. Every lookup reads a plain copy of the remote, because legacy pre-RFC-0009 mobile docs could hold scalar strings, which the JS doc returns as `ImmutableString` objects, not strings. The result extends the remote's history with a fresh actor id, so later syncs are ordinary merges. Keep this path a pure function, persist it as one full snapshot (rule 4), and let it throw, with a clear message and nothing changed, rather than fall back to a plain merge (a value JSON cannot copy, such as a 64-bit integer, makes it throw).
- Limits of that path. (a) The pushes are in place, so another device or legacy write path that overwrites the same list as a whole (rule 11: desktop bulk `saveTasks`, `saveCycles`, `saveObjectives`, ... still do when called directly) orphans them, as in any sync. (b) The force-overwrite above still assumes a single device. After another device's compaction replaced the remote, an edit to an item both sides have (a habit tick, a pomodoro count) is lost, even if it had been uploaded, and an item the compacting device deleted comes back, because the fold cannot tell "deleted there" from "new here". (c) Two devices folding at once into a remote that lacks a root key, or a month, each create their own list or cycle (on shared-history merges, mobile's `reconcile_root_collection_conflicts` collapses concurrent root-list creations safely). (d) A fold that throws throws again at every sync until the data changes, and the background sync only logs it. (e) Mobile (`mobile/rust/src/api/automerge_ops.rs` + `mobile/rust/src/foreign_merge.rs`) now writes `ObjType::Text` strings, mutates entities in place, folds disjoint histories instead of plain-merging, and checks `shares_history_with_remote` before acting on the compaction force-overwrite flag so a stale or unremoved flag never overwrites a remote that already shares history.

### 7. No `undefined` enters the doc

Automerge throws on `undefined` properties. Anything built from app objects
must pass through `sanitizeForAutomerge` (or be constructed without optional
holes) before being written into a change callback.

### 8. localStorage discipline

- No user data (tasks, KRs, history, reviews, habits) in localStorage — it isn't synced, isn't backed up, and diverges from the doc.
- No Dropbox tokens inside the Automerge doc — the doc gets uploaded; tokens would leak into the cloud copy.
- Wrap writes in try/catch (quota/privacy modes); a failed pref write must not crash a flow.

### 9. Heavy WASM work yields first

`Automerge.load`/`merge` on a multi-MB doc freezes the UI thread for seconds.
Follow the existing `yieldToIdle()` pattern before synchronous WASM work in
background paths (sync merge), so in-flight clicks are processed first.

### 10. Shutdown flushes the queue

The Tauri `window-close-requested` handler calls `flushAutomergeQueue(5000)` before hiding the window, and app termination paths — Tray `Quit` (`"tray-quit"`), macOS custom App Menu `Quit` / `Cmd+Q` (`"app-quit"` via `.enable_macos_default_menu(false)` + custom menu item rather than Cocoa `PredefinedMenuItem::quit`), macOS Dock `Quit` (`applicationShouldTerminate:`), and `RunEvent::ExitRequested` — all emit `app-quit-requested` (`flushAutomergeQueue(5000)` -> `quit_app`, guarded by a `5.5s` watchdog) before `app.exit(0)` / `RunEvent::Exit`. Anything that changes shutdown behavior must keep a bounded-time flush — no unbounded awaits, no skipping the flush.

### 11. In-place element updates over root-array overwrites

When mutating a single item (e.g. completing a pomodoro on an active task, toggling a todo), modify the target item in-place inside `updateAutomergeDoc` (e.g. `d.tasks[idx] = ...`) rather than overwriting `d.tasks` with a snapshot from React component state (`d.tasks = reactState`). Incident: `handleSessionComplete` closed over a stale `tasks` state array and called `saveTasks(updatedTasks)`, which executed `d.tasks = ...` and wiped out all tasks created while the timer was running.

Finding an element by id inside a change goes through `plainId(el)` (`automerge-storage.ts`), never `typeof el.id === 'string'` or `el.id === id`: legacy pre-RFC-0009 mobile docs stored scalar strings, which JS reads back as `ImmutableString` objects, so both tests would be false for older phone-written entities (twin cycles, creates that vanish, a copy that says its source is gone). `tests/okr-writes-in-place.spec.ts` rewrites a doc's ids that way. (RFC 0009 mobile writes now emit `ObjType::Text`, matching Desktop v3.)

A task, subtask or comment stored with no usable id (none, a `missing-*` placeholder, or one another record has) is **shown under the `legacy-<hash>` id the mobile app gives it** (`src/lib/legacy-ids.ts`). Read the task list through `withShownIds` wherever tasks are shown or matched with history, the MCP reads included. **Every write that touches `tasks` starts with `storeShownIds(d.tasks, before.tasks)`**, which stores those ids on all the records that lack them: changing a record alters what its id was made from, and removing one of two alike alters the other's. It reads `before` (the doc as it was, the updater's second argument), so it costs nothing when every record has its id; reading the list through the draft takes seconds on a large one. A write whose `legacy-` id names nothing refuses as a whole — never appends a second copy. Never show or store a position placeholder as a task's id: positions move, and a screen then writes to its neighbour.

## Testing rules

- Browser tests run against mocks wired in `vite.screenshots.config.ts`:
  Tauri fs → `src/mocks/fs.ts` (files live in localStorage as base64 under
  `mock_fs_*`), stores → `src/mocks/store.ts` (seeded, `walkthroughState:
'dismissed'`).
- Data-layer hooks (`window.__getAutomergeDoc`, `__updateAutomergeDoc`,
  `__mergeExternalBinary`, `__getQueueInfoForTesting`, …) are exposed in
  `src/main.tsx` **inside `if (import.meta.env.DEV)` only**. Never expose them
  unconditionally; declare new ones in `src/vite-env.d.ts`.
- A bug fix in this layer needs a regression test proven **red on the old
  code, green on the new** (stash the fix, run, restore). Existing coverage:
  `tests/data-corruption.spec.ts` (rules 4–5), `tests/automerge-queue.spec.ts`
  (rules 1–2, 10), `tests/pomodoro-storage.spec.ts`, `tests/habit-storage.spec.ts` and
  `tests/habit-writes-in-place.spec.ts` and `tests/okr-writes-in-place.spec.ts`
  (rule 11, including merges with another
  device's edits), `tests/sync-upload-failure.spec.ts` (a failed upload after a
  merge still reloads views), `tests/first-sync-merge.spec.ts` and
  `tests/first-sync-fold.spec.ts` (rule 6: a doc with no shared history keeps
  the items of both sides), `tests/migration.spec.ts`,
  `tests/walkthrough.spec.ts` (rule 3).
- Playwright specs run in Node, so they can `import * as Automerge from
'@automerge/automerge'` directly to build fixture binaries and decode what
  the app persisted.

## Incident playbook (data looks lost or app boots empty)

1. **Do not let the app write.** Quit it first. Recovery scripts run only
   while the app is closed — its in-memory doc rewrites the file on any save.
2. Check `~/Library/Application Support/com.trongdth.myokr/` for
   `myokr-data.automerge.corrupt`, `.bak` and `.pre-fold.bak` (the file as it was
   before a first sync folded another device's doc into it), and copy everything
   somewhere safe before experimenting.
3. An "unloadable" file is usually recoverable: Automerge files are chunks
   delimited by magic bytes `85 6F 4A 83`. Load the first (document) chunk
   with `Automerge.load`, then apply each following chunk with
   `Automerge.loadIncremental` one at a time — this succeeds where one-shot
   load OOMs. Re-persist with a single `Automerge.save()`.
4. The Dropbox copy and its version history are additional fallbacks.
