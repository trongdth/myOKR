# RFC 0009: Mobile CRDT Core, In-Place Writes & Foreign-Merge Sync

## 1. Status & goal

**Status:** Built (Mobile port foundation; precedes [RFC 0010](./0010-mobile-schema-normalizers-and-core-domain.md) through [RFC 0021](./0021-mobile-settings-help-and-walkthrough.md))

This RFC rebuilds the Flutter/Rust Automerge persistence and Dropbox sync layer in `mobile/` to match all 11 rules in [docs/automerge-localstorage-rules.md](../automerge-localstorage-rules.md). It fixes two-way string corruption with Desktop, replaces whole-list overwrites with atomic in-place mutations and incremental saves, adds foreign-history merge folding and chunk recovery, and fixes live sync bugs in `DropboxService` and Android release builds.

## 2. Why

Desktop (`@automerge/automerge` v3) and Mobile (`automerge = "0.10.0"` via `flutter_rust_bridge` 2.12) share one `myokr-data.automerge` document through Dropbox. Today the mobile persistence layer has six bugs that corrupt or lose data when both apps sync:

- **Desktop strings decode as character arrays on mobile (`mobile/rust/src/api/simple.rs:134-140`):** Desktop writes every JS string as `ObjType::Text`, but mobile's `read_value` puts `ObjType::Text` in the same match arm as `ObjType::List` and emits a JSON array of single-character strings. Dart normalizers reject non-`String` values and wipe fields to empty strings.
- **Mobile strings write as `ScalarValue::Str` and overwrite whole root keys (`simple.rs:88-101`):** Every save replaces `ROOT[key]` with a brand-new `ObjType::List` or `ObjType::Map` and stores scalar strings (read as `ImmutableString` proxies on Desktop). Concurrent edits from Desktop are orphaned on merge (tracked in [RFC 0002](./0002-drift-nudge-and-quick-rescue.md) §4 and Rule 11).
- **No in-memory handle, no incremental saves, no write queue (`okr_storage.dart`, `pomodoro_storage.dart`):** Every read or write loads the entire binary from disk, ships the full `Vec<u8>` synchronously across FFI on the UI isolate, parses full history, and calls full `doc.save()`. `StorageProvider.loadAllData()` parses the file 8 times on launch, and concurrent saves or syncs race freely on disk.
- **Plain merge hits the "merge lottery" (`simple.rs:36-45`):** `merge_automerge_binaries` calls `local_doc.merge(&mut remote_doc)` even when the two docs share no history (first sync after local edits, or after Desktop compaction), re-litigating every root key with an unpredictable winner (Rule 6 limit (e)).
- **No backup, corrupt stash, chunk recovery, or compaction:** `load_or_new` silently drops corrupt bytes without stashing `.corrupt` or recovering `.bak`, and history grows unbounded without 2 MB compaction.
- **Live sync and OAuth bugs:** `dropbox_service.dart:140` checks `statusCode == 409 || body.contains('path/not_found')` (so any HTTP 409 wipes cloud data); `storage_provider.dart:260` disconnects and deletes Keychain tokens on any transient 5xx access-token error; the 50 MB cap is checked only after buffering the whole download into RAM; a failed upload after a successful merge never reloads the merged doc into memory; `AndroidManifest.xml` omits `android.permission.INTERNET` (breaking release sync); and OAuth omits `redirect_uri` while `connectDropbox` rejects responses with `state == null`.

## 3. How it works

A single injectable `AutomergeStore` in Dart owns a serial write queue, an opaque Rust `AutomergeDocHandle`, and the in-memory `persistedBuffer` mirror of disk. Heavy CRDT work runs asynchronously on the FRB worker pool so the Flutter UI isolate never stalls.

```mermaid
flowchart TD
  UI["StorageProvider / OkrStorage / PomodoroStorage"] --> Queue["AutomergeStore (injectable)\nSerial write queue + persistedBuffer + requiresFullSave"]
  Queue -->|"Async FRB calls\n(in-place mutations / read_all_state)"| Handle["Rust AutomergeDocHandle\nMutex<automerge::Automerge> + transact_with"]
  Handle -->|"Local edit: save_incremental()\nMerge/Compact: save()"| Disk["Atomic .tmp -> rename\nmyokr-data.automerge\n(.bak / .pre-fold.bak / .corrupt)"]
  Sync["DropboxService\n(streamed 50MB cap, PKCE+state OAuth)"] -->|"download remote bytes"| Queue
  Queue -->|"shares_history()?"| Check{"Shared history?"}
  Check -->|"Yes"| Merge["Automerge::merge() -> full save()"]
  Check -->|"No (and hasPersistedDoc)"| Fold["Write .pre-fold.bak\nfold_local_into_remote() -> full save()"]
  Check -->|"Fresh install (!hasPersistedDoc)"| Adopt["Validate & adopt remote directly"]
  Merge --> Upload["Upload to Dropbox\n(always reload UI even if upload fails)"]
  Fold --> Upload
  Adopt --> Upload
```

### Flow & module boundaries

1. **Opaque Rust handle (`mobile/rust/src/api/automerge_ops.rs`):**
   - Replace stateless `simple.rs` functions (and remove the template `greet` demo) with an opaque handle `#[frb(opaque)] pub struct AutomergeDocHandle` wrapping `Mutex<automerge::Automerge>` (not `AutoCommit`).
   - Every mutation runs inside `doc.transact_with(...)` so any validation or write error rolls back atomically with zero partial mutations left in memory.
   - All FFI methods are async (running on FRB's worker threadpool, mirroring Rule 9 `yieldToIdle`), return `Result<T, String>`, and eliminate all `.unwrap()` panics across the FFI boundary.
   - Expose `read_all_state()` returning the full root document as JSON in **one** FFI call instead of 8 sequential disk reads.

2. **`ObjType::Text` interoperability (`automerge 0.10.0`):**
   - **Read:** Decode `ObjType::Text` via `doc.text(&id)` into a JSON string. Continue reading legacy `ScalarValue::Str`, `Int`, `Uint`, `F64`, `Boolean`, `Null`, `Counter`, and `Timestamp` cleanly. Match element IDs across both `ObjType::Text` and `ScalarValue::Str` (mirroring Desktop's `plainId`/`plainStr`).
   - **Write (split by field semantics):**
     - **String list elements** (such as `habit.ticks` sorted inserts): `insert_object(&list_id, at, ObjType::Text)` + `splice_text(&text_id, 0, 0, value)`.
     - **IDs, enums, dates, timestamps** (`id`, `status`, `bucket`, `confidence`, `keyResultId`, `dueDate`, `updatedAt`, `walkthroughState`): always replace via `put_object(obj, prop, ObjType::Text)` + `splice_text(..., 0, 0, value)` so concurrent edits resolve by last-write-wins to a valid token (never `update_text`, which would splice two enum values into garbage).
     - **Prose fields** (`task.description`, `task.title`, `review.reflection`, `prompt.answer`): if the existing property is already `ObjType::Text`, call `update_text(&existing_id, new_str)` so concurrent character edits merge; otherwise replace via `put_object(..., ObjType::Text)` + `splice_text`.

3. **Complete Rule-11 in-place mutation surface (`automerge_ops.rs`):**
   - **Tasks:** `append_task`, `update_task_in_place` (granular `todoOps`: add/toggle/update/remove/reorder, `commentOps`: add/update/remove, optional `expectedUpdatedAt` conflict check for Notes), `apply_tasks_diff_in_place`, `toggle_tasks_completion_in_place`, `delete_task_in_place` (with logged-history guard), `assign_task_key_results_in_place`.
   - **OKRs & cycles:** `ensure_cycles_exist`, `ensure_cycle_for_month`, `create_goal_atomic` (cycle + objective + key result + optional habit), `append_key_result`, `create/update/delete_objective_in_place` (cascades child key results and clears `task.keyResultId` atomically), `create/update/delete_key_result_in_place` (rejects manual `currentValue` writes on derived modes, clears `task.keyResultId` on delete), `delete_cycle_in_place` (guarded against non-future, non-empty, active-today, or review-referenced cycles), `append_cloned_cycle_atomic`, `copy_goals_to_month_atomic`.
   - **Habits:** `add_habit`, `set_habit_tick_in_place` (idempotent sorted insert/remove), `set_habit_status`, `update_habit_in_place`, `delete_habit_atomic` (deletes habit and converts linked `habit`-mode key results to `manual` with `unit: "%"` preserving current cycle count in one transaction).
   - **Reviews, history, settings, walkthrough & bulk replace:** `merge_review_draft_in_place` (3 dirty sets + `requireExisting` external-deletion check), `save_completed_review_atomic`, `reopen_review_in_place`, `delete_review_draft_in_place`, `apply_review_repairs_in_place`, `sync_key_results_from_reviews_in_place`, `complete_pomodoro_atomic`, `record_session_in_history`, `patch_settings_fields`, `set_walkthrough_state`, and `replace_all_data_atomic` (updates all 9 synced root keys inside one transaction on the **existing** doc so Clear/Import keeps shared history with Dropbox and does not trigger a resurrecting fold).

4. **Rule-6 foreign-merge protection (`mobile/rust/src/foreign_merge.rs`):**
   - Port [src/lib/foreign-merge.ts](../../src/lib/foreign-merge.ts) using the actual `automerge 0.10.0` APIs (`get_heads()`, `stats().num_changes`, `get_changes_meta(&[])`, and `get_change_meta_by_hash(&hash)` — note `has_heads` does not exist in Rust `automerge 0.10.0`). Preserve vacuous empty-doc `shares_history` semantics.
   - `fold_local_into_remote` copies directly from `automerge::Value`, fails closed (`Err`) on unrepresentable types rather than converting to `null`, and enforces every Desktop rule: `foldCycles` (`beats`: goals -> oldest `createdAt` -> lowest `id`, remapping local objectives/reviews, keeping local twins when remote lacks the month), `foldReviews` (week-keyed, finished replaces draft with `swapId`), `foldHistory` (O(N) date map, session dedup by `startedAt|endedAt|type|taskId`, non-shrinking totals using RFC 3339 timestamp parsing via `time` or a minimal parser), local `timerState` kept, remote `settings`/`walkthroughState` kept, generic `foldOther` for unknown future keys, and sorted-key `contentKey` for items lacking non-blank IDs.

5. **Rule-4/5/6 recovery, compaction & injectable Dart `AutomergeStore` (`mobile/lib/src/storage/automerge_store.dart`):**
   - **Startup state machine:** If `myokr-data.automerge` does not exist on a fresh install, hold an empty in-memory doc with `hasPersistedDoc = false` (no disk write on read). First sync when `!hasPersistedDoc` validates `remoteBinary` by loading it into Rust, persists one atomic `save()` snapshot, and sets `hasPersistedDoc = true` without writing `.pre-fold.bak`. Once any local write persists (`hasPersistedDoc = true`), first sync uses `shares_history` -> plain merge or `.pre-fold.bak` + `fold_local_into_remote`.
   - **Exact 6-step corruption recovery (`recovery.rs`):** (1) wait 250 ms, re-read file, retry `Automerge::load` once -> (2) stash raw bytes to `.corrupt` (**throw and abort if stash fails**, Rule 5) -> (3) parse chunk headers (`4B magic 85 6F 4A 83` + `4B SHA-256 checksum prefix` + `1B chunk type` + `ULEB128 payload length` + payload) and apply batches via `load_incremental` -> (4) if 0 chunks survive, load `.bak` -> (5) else initialize a fresh doc -> (6) write recovered doc as one atomic `save()` snapshot.
   - **Incremental baseline & compaction:** On load, record `saved_heads` from `doc.get_heads()` (never advancing `saved_heads` until durable disk write succeeds via `commit_saved_heads()`). Ordinary edits call `save_incremental()` (`save_after(&saved_heads)`), append to `persistedBuffer`, and persist via `.tmp` -> rename (setting `requiresFullSave = true` on write error to self-heal with full `save()` next time). If disk size exceeds `2 MB` on load, write `.bak`, compact to a fresh doc, persist full `save()`, and set `myokr_force_sync_overwrite = '1'` in `SharedPreferences` (with in-process `compactionGeneration`, `rollbackLeftStaleFlag`, and `prefs.reload()` recovery if `remove()`/`setString()` fails).
   - **Serialization & lifecycle flush:** Every read-modify-write and sync merge runs on `_writeQueue`. `main.dart` triggers idempotent `flushQueue(timeout: 5s)` on both `AppLifecycleState.inactive` and `paused` (iOS can freeze the isolate quickly after `paused`).
   - **Backward-compatible constructors:** Keep `OkrStorage({Directory? testDirectory, AutomergeStore? store})` and `PomodoroStorage({Directory? testDirectory, AutomergeStore? store})` (scoping a local store when omitted) so existing isolated tests keep working, while `main.dart` injects one shared `AutomergeStore`.

6. **Dropbox sync & Android release fixes (`dropbox_service.dart`, `storage_provider.dart`, `AndroidManifest.xml`):**
   - Fix `409 || path/not_found` -> `409 && body.contains('path/not_found')`.
   - Disconnect Dropbox only on HTTP `401` or `400` containing `invalid_grant` (never on 5xx or network timeouts).
   - Stream downloads with `http.Client.send` checking `Content-Length` upfront and aborting mid-stream above `50 MB`; raise cellular timeout from `10s` to `45s`.
   - Read `myokr_force_sync_overwrite` **after** `AutomergeStore` init/compaction finishes; clear it only after upload succeeds.
   - Reload in-memory state into `StorageProvider` whenever a merge persisted to disk, **even if the subsequent upload throws**.
   - Add debounced foreground sync-on-resume in `resumeSync()` (keeping the 15-minute timer paused while backgrounded).
   - Add `<uses-permission android:name="android.permission.INTERNET" />` to `mobile/android/app/src/main/AndroidManifest.xml`.
   - Fix BYOK Dropbox OAuth by passing `redirect_uri` identically to both `/oauth2/authorize` and `/oauth2/token` (see §6).

### Records with no id

Docs written by older builds hold tasks, subtasks and comments with no id (or a blank, repeated or `missing-*` placeholder one). Everything on mobile finds records by id, so those are given one instead of being matched by content at every write.

- **Backfill (`mobile/rust/src/legacy_ids.rs`):** after load, chunk recovery, merge, foreign-history fold, adopting a remote, root-conflict reconciliation and import, each such record gets `legacy-<hash of its content>`, with `-1`, `-2` for identical ones. The id is derived from content so two devices that backfill the same record on their own arrive at the same id. Nothing is written when nothing needs an id.
- **Desktop:** shows such a record under the same id (`src/lib/legacy-ids.ts`, pinned with the Rust side to `mobile/rust/tests/fixtures/legacy_id_vectors.json`), so ids on screen are unique and do not move when the list does. Its first write to tasks stores the ids on every record that lacked one, as the mobile backfill does, and it refuses a write when a `legacy-` id no longer names anything. The first-sync fold matches on the same ids without writing them.
- **Diff writes:** `apply_tasks_diff_in_place` refuses (`MISSING_ID`) a change to a record with no id rather than guessing which one it is.
- **Task Details** writes only what the user changed (`StorageProvider.updateTask` → `update_task_in_place` with `todoOps`/`commentOps`), so what sync brings in while it is open stays.
- **Pomodoro count:** the diff applies how far `completedPomodoros` moved to what the doc holds, not the screen's number.
- **Reorder** keeps the longest run already in order and moves only the rest, in O(n log n).

## 4. Data

- **Automerge CRDT (`AppState`):** Zero schema changes. All 10 root keys match `src/lib/domain-types.ts`.
- **Files in app documents directory:**
  - `myokr-data.automerge` (atomic `.tmp` -> rename writes)
  - `myokr-data.automerge.bak` (pre-compaction and pre-merge backup)
  - `myokr-data.automerge.pre-fold.bak` (local snapshot before foreign-history fold; untouched by ordinary merges)
  - `myokr-data.automerge.corrupt` (stashed unloadable file before recovery)
- **Device-local storage:**
  - `FlutterSecureStorage`: `dropbox_client_id`, `dropbox_refresh_token` (never inside the Automerge doc, Rule 8).
  - `SharedPreferences`: `myokr_force_sync_overwrite`, `last_sync_time`, plus existing `myokr_timer_state` / `myokr_timer_state_migrated` (ADR-0002).

## 5. Safety

- **Persistence Rules 1–11:** Serialized queue with guaranteed settlement (Rules 1–2), non-blocking UI callers (Rule 3), full snapshot after every merge (Rule 4), corrupt stash abort-on-failure (Rule 5), fail-closed foreign-merge fold (Rule 6), no `undefined`/`null` holes or unsafe prototype keys (Rule 7), token isolation (Rule 8), off-UI-isolate async FRB (Rule 9), bounded `inactive`/`paused` flush (Rule 10), in-place item mutations with `Text`+`ScalarValue::Str` ID matching (Rule 11).
- **Atomic rollback:** `Automerge::transact_with` ensures a failed multi-key write (`create_goal_atomic`, `delete_habit_atomic`) leaves the in-memory handle unchanged.
- **No `FakeAsync` test deadlocks:** Widget tests running inside `testWidgets` inject an in-memory fake `AutomergeStore` or drive real async FFI through `tester.runAsync`, pumping between short runs when the work waits on writes a widget started (`runAsync` alone deadlocks; see `task_details_sheet_test.dart`). Rust/storage integration tests run in regular `test(...)` against the freshly built debug shared library.
- **Cross-platform binary verification:** Commit a Desktop-generated `@automerge/automerge` v3 fixture containing `ObjType::Text` strings and verify two-way round-trips (Desktop -> Mobile Rust -> Desktop) with zero corruption or `ImmutableString` regressions.

## 6. Settled decisions (formerly open questions)

1. **Dropbox BYOK OAuth redirect flow — Settled (`flutter_web_auth_2` + `myokr://oauth/dropbox`):**
   - Uses `flutter_web_auth_2` (ASWebAuthenticationSession on iOS, Chrome Custom Tabs on Android) with `redirect_uri=myokr://oauth/dropbox` sent identically to **both** `/oauth2/authorize` and `/oauth2/token`, Android `CallbackActivity` intent filter + iOS URL scheme, and `minSdk = 30` (Android 11+ OS-level StrandHogg mitigation alongside `flutter_web_auth_2` #113; explicitly approved by product/release sign-off, dropping Android 7–10).
2. **Foreground resume sync cooldown — Settled:** Minimum `60s` between automatic resume syncs (manual `Sync now` always bypasses cooldown).
3. **Focus history of records that had no id — Settled (history is not rewritten):** older desktop builds recorded their sessions under `missing-task-N`. No task goes by such a name now, on desktop or mobile, so those sessions no longer count toward their task and focus-derived key result progress can drop. Sessions recorded from now on name the id the task keeps. Rewriting `history[].sessions[].taskId` would change how both apps' folds de-duplicate sessions, where a mistake counts a session twice.
4. **Known limitation — a desktop edit concurrent with a mobile reorder:** a reorder deletes and reinserts the records it moves, so a record the desktop edited meanwhile can come back as two after the merge.

## 7. Build steps

1. **Red-first cross-platform fixture:** Generate a Desktop `@automerge/automerge` v3 fixture binary containing `ObjType::Text` fields across all collections and add a Rust test proving current `simple.rs` fails to decode strings.
2. **Rust opaque handle & `ObjType::Text` engine:** Implement `AutomergeDocHandle` (`Automerge` + `transact_with`), `read_all_state`, `Text` R/W (`insert_object` / `put_object` / `update_text`), and the complete Rule-11 in-place mutation surface in `mobile/rust/src/api/automerge_ops.rs`.
3. **Rust `foreign_merge.rs` & `recovery.rs`:** Implement `shares_history` (`get_change_meta_by_hash`), fail-closed `fold_local_into_remote`, chunk-framed recovery, and 2 MB compaction with unit tests covering every Desktop `first-sync-fold.spec.ts` case.
4. **FRB codegen & library build:** Run `cd mobile && flutter_rust_bridge_codegen generate` and `cd mobile/rust && cargo test && cargo build` (rebuilding `librust_lib_myokr_mobile.dylib`/`.so` for Dart FFI tests) and support Linux `.so` loading in FFI tests.
5. **Dart `AutomergeStore`:** Implement injectable `AutomergeStore` (serial queue, `persistedBuffer`, `save_incremental`, `hasPersistedDoc`, atomic `.tmp` rename, `.bak`/`.pre-fold.bak`/`.corrupt`, `inactive`/`paused` flush) and wire `OkrStorage` and `PomodoroStorage` onto it with backward-compatible optional `store` constructors.
6. **Dropbox sync & Android manifest fixes:** Fix `409 && path/not_found`, 5xx non-disconnect, streamed 50 MB cap, 45s timeout, post-merge UI reload on upload failure, debounced `resumeSync()`, OAuth `redirect_uri` flow, and add `INTERNET` permission to `AndroidManifest.xml`.
7. **Legacy test migration:** Update `automerge_test.dart`, `automerge_sync_test.dart`, `okr_storage_test.dart`, `pomodoro_storage_test.dart`, `storage_provider_test.dart`, `dropbox_service_test.dart`, and `dropbox_test.dart` (regenerate `dropbox_test.mocks.dart`) so `cargo test && cargo build && flutter analyze && flutter test` pass 100%.
