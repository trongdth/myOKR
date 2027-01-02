//! Async FFI facade (`flutter_rust_bridge` 2.12) exposing the stateful opaque
//! `AutomergeDocHandle` and complete Rule-11 in-place mutation surface.
//!
//! All methods are plain Rust `pub fn` (not `async fn`, not `#[frb(sync)]`) so
//! FRB 2.12 dispatches them onto its OS blocking `SimpleThreadPool` off the
//! Flutter UI isolate without starving Tokio workers.

use std::sync::{Arc, Mutex};

use automerge::{Automerge, ChangeHash, ROOT};
use flutter_rust_bridge::frb;
use serde_json::Value as JsonValue;

use crate::doc_codec::{
    err, put_json_field, read_map_to_json, read_root_prop_to_json, run_tx, EntityKind,
};
use crate::foreign_merge::{
    fold_local_into_remote, reconcile_root_collection_conflicts, shares_history,
};
use crate::legacy_ids::{backfill, backfill_or_keep};
use crate::mutations_habits_reviews as mut_hr;
use crate::mutations_okr as mut_okr;
use crate::mutations_tasks as mut_tasks;
use crate::recovery::{compact_doc, recover_from_chunks};

#[frb(init)]
pub fn init_app() {
    flutter_rust_bridge::setup_default_user_utils();
}

struct DocState {
    doc: Automerge,
    saved_heads: Vec<ChangeHash>,
}

#[frb(opaque)]
#[derive(Clone)]
pub struct AutomergeDocHandle {
    inner: Arc<Mutex<DocState>>,
}

#[frb(non_opaque)]
pub struct ChunkRecoveryOutput {
    pub handle: AutomergeDocHandle,
    pub chunks_recovered: u32,
    pub applied_changes: u64,
    pub chunks_skipped: u32,
}

#[frb(non_opaque)]
pub struct CompactCandidate {
    pub handle: AutomergeDocHandle,
    pub full_snapshot: Vec<u8>,
}

#[frb(non_opaque)]
pub struct MergeCandidate {
    /// One of `"adopted"`, `"merged"`, or `"folded"`.
    pub mode: String,
    pub handle: AutomergeDocHandle,
    pub full_snapshot: Vec<u8>,
}

impl AutomergeDocHandle {
    fn from_doc(doc: Automerge, saved_heads: Vec<ChangeHash>) -> Self {
        Self {
            inner: Arc::new(Mutex::new(DocState { doc, saved_heads })),
        }
    }

    fn lock_state(&self) -> Result<std::sync::MutexGuard<'_, DocState>, String> {
        self.inner
            .lock()
            .map_err(|_| err("HANDLE_POISONED", "Automerge document lock was poisoned"))
    }

    // ===== Lifecycle, I/O, Recovery, Compaction & Sync =====

    pub fn new_empty() -> AutomergeDocHandle {
        Self::from_doc(Automerge::new(), Vec::new())
    }

    pub fn load_bytes(bytes: Vec<u8>) -> Result<AutomergeDocHandle, String> {
        if bytes.is_empty() {
            return Err(err("EMPTY_BINARY", "Local Automerge file is empty"));
        }
        let mut doc = Automerge::load(&bytes)
            .map_err(|e| err("LOAD_ERROR", format!("Failed to load Automerge binary: {e}")))?;
        // The heads the disk holds: the backfill below is a change it lacks, so
        // the next save has to carry it.
        let heads = doc.get_heads();
        backfill_or_keep(&mut doc);
        Ok(Self::from_doc(doc, heads))
    }

    pub fn recover_chunks(bytes: Vec<u8>) -> Result<ChunkRecoveryOutput, String> {
        let mut res = recover_from_chunks(&bytes);
        backfill_or_keep(&mut res.doc);
        Ok(ChunkRecoveryOutput {
            handle: Self::from_doc(res.doc, Vec::new()),
            chunks_recovered: res.chunks_recovered,
            applied_changes: res.applied_changes,
            chunks_skipped: res.chunks_skipped,
        })
    }

    pub fn has_unsaved_changes(&self) -> Result<bool, String> {
        let state = self.lock_state()?;
        Ok(state.doc.get_heads() != state.saved_heads)
    }

    pub fn save_full(&self) -> Result<Vec<u8>, String> {
        let state = self.lock_state()?;
        Ok(state.doc.save())
    }

    pub fn save_incremental(&self) -> Result<Vec<u8>, String> {
        let state = self.lock_state()?;
        let current_heads = state.doc.get_heads();
        if current_heads == state.saved_heads {
            return Ok(Vec::new());
        }
        Ok(state.doc.save_after(&state.saved_heads))
    }

    /// Marks the current document heads as durably persisted on disk.
    /// Must be called ONLY AFTER atomic file rename succeeds.
    pub fn commit_saved_heads(&self) -> Result<(), String> {
        let mut state = self.lock_state()?;
        state.saved_heads = state.doc.get_heads();
        Ok(())
    }

    /// Rebuilds a compacted doc candidate without mutating `self`. Dart commits
    /// the handle swap only after atomic disk write succeeds.
    pub fn compact(&self) -> Result<CompactCandidate, String> {
        let snapshot_doc = {
            let state = self.lock_state()?;
            compact_doc(&state.doc)?
        };
        let full_snapshot = snapshot_doc.save();
        let heads = snapshot_doc.get_heads();
        Ok(CompactCandidate {
            handle: Self::from_doc(snapshot_doc, heads),
            full_snapshot,
        })
    }

    fn load_remote_doc(remote_bytes: &[u8]) -> Result<Automerge, String> {
        if remote_bytes.is_empty() {
            return Err(err("REMOTE_CORRUPT", "Remote Automerge binary is empty"));
        }
        Automerge::load(remote_bytes).map_err(|e| {
            err(
                "REMOTE_CORRUPT",
                format!("Remote Automerge file is corrupted or invalid: {e}"),
            )
        })
    }

    /// Validates `remote_bytes` ONCE and produces a `MergeCandidate` (`adopted`,
    /// `merged`, or `folded`) without mutating `self`. Dart writes `.bak` /
    /// `.pre-fold.bak` and atomically renames `myokr-data.automerge` before
    /// swapping in `candidate.handle`.
    pub fn prepare_remote_merge(
        &self,
        remote_bytes: Vec<u8>,
        has_persisted_doc: bool,
    ) -> Result<MergeCandidate, String> {
        let mut remote_doc = Self::load_remote_doc(&remote_bytes)?;

        let (mode, mut next_doc) = {
            let state = self.lock_state()?;
            // Only adopt remote verbatim when there is neither a persisted local
            // doc nor any unsaved local in-memory changes (e.g. failed first write).
            if !has_persisted_doc && state.doc.get_heads().is_empty() {
                ("adopted".to_owned(), remote_doc)
            } else if shares_history(&state.doc, &remote_doc) {
                let mut merged = state.doc.clone();
                merged.merge(&mut remote_doc).map_err(|e| {
                    err("MERGE_ERROR", format!("Failed to merge remote Automerge doc: {e}"))
                })?;
                reconcile_root_collection_conflicts(&mut merged)?;
                ("merged".to_owned(), merged)
            } else {
                // The fold matches records by id, so the remote copy of a
                // legacy record needs the id this device already gave it. A
                // remote that cannot be given ids fails the merge: folded as it
                // is, its copy would come back as a second record.
                backfill(&mut remote_doc).map_err(|e| err("FOREIGN_MERGE_UNREPRESENTABLE", e))?;
                let folded = fold_local_into_remote(&state.doc, &remote_doc)?;
                ("folded".to_owned(), folded)
            }
        };

        backfill_or_keep(&mut next_doc);
        let full_snapshot = next_doc.save();
        let heads = next_doc.get_heads();
        Ok(MergeCandidate {
            mode,
            handle: Self::from_doc(next_doc, heads),
            full_snapshot,
        })
    }

    /// Returns `true` when `self` and `remote_bytes` share at least one Automerge
    /// change (common ancestor, one ahead of the other, or either doc is empty).
    /// Rejects empty or unparseable remote payloads with `REMOTE_CORRUPT`.
    pub fn shares_history_with_remote(&self, remote_bytes: Vec<u8>) -> Result<bool, String> {
        let remote_doc = Self::load_remote_doc(&remote_bytes)?;
        let state = self.lock_state()?;
        Ok(shares_history(&state.doc, &remote_doc))
    }

    pub fn read_all_state(&self) -> Result<String, String> {
        let state = self.lock_state()?;
        let val = read_map_to_json(&state.doc, &ROOT)?;
        serde_json::to_string(&val).map_err(|e| err("ENCODE_ERROR", e))
    }

    pub fn get_property(&self, key: String) -> Result<String, String> {
        let state = self.lock_state()?;
        let val = read_root_prop_to_json(&state.doc, &key)?;
        serde_json::to_string(&val).map_err(|e| err("ENCODE_ERROR", e))
    }

    /// Compatibility / hostile-fixture helper writing a root key inside `transact_with`
    /// using `ObjType::Text` for all strings.
    pub fn set_root_property(&self, key: String, value_json: String) -> Result<bool, String> {
        let val: JsonValue =
            serde_json::from_str(&value_json).map_err(|e| err("INVALID_INPUT", e))?;
        let mut state = self.lock_state()?;
        let (_, changed) = run_tx(&mut state.doc, &format!("Set root {key}"), |tx| {
            put_json_field(tx, &ROOT, &key, &val, EntityKind::Root, 0)
        })?;
        Ok(changed)
    }

    // ===== Tasks & History (Rule 11) =====

    pub fn append_task(&self, task_json: String) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_tasks::append_task(&mut state.doc, &task_json)
    }

    pub fn create_task_in_place(
        &self,
        input_json: String,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_tasks::create_task_in_place(&mut state.doc, &input_json, &now_iso)
    }

    pub fn update_task_in_place(
        &self,
        task_id: String,
        patch_json: String,
        expected_updated_at: Option<String>,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_tasks::update_task_in_place(
            &mut state.doc,
            &task_id,
            &patch_json,
            expected_updated_at.as_deref(),
            &now_iso,
        )
    }

    pub fn apply_tasks_diff_in_place(
        &self,
        prev_tasks_json: String,
        next_tasks_json: String,
    ) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_tasks::apply_tasks_diff_in_place(&mut state.doc, &prev_tasks_json, &next_tasks_json)
    }

    pub fn toggle_tasks_completion_in_place(
        &self,
        task_ids: Vec<String>,
        completed: bool,
        now_iso: String,
    ) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_tasks::toggle_tasks_completion_in_place(&mut state.doc, &task_ids, completed, &now_iso)
    }

    pub fn delete_task_in_place(
        &self,
        task_id: String,
        refuse_with_history: bool,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_tasks::delete_task_in_place(&mut state.doc, &task_id, refuse_with_history)
    }

    pub fn assign_task_key_results_in_place(
        &self,
        assignments_json: String,
        only_unlinked_for_cycle_id: Option<String>,
        strict: bool,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_tasks::assign_task_key_results_in_place(
            &mut state.doc,
            &assignments_json,
            only_unlinked_for_cycle_id.as_deref(),
            strict,
            &now_iso,
        )
    }

    pub fn complete_pomodoro_atomic(
        &self,
        task_id: Option<String>,
        session_json: String,
        date_key: String,
        focus_minutes: i64,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_tasks::complete_pomodoro_atomic(
            &mut state.doc,
            task_id.as_deref(),
            &session_json,
            &date_key,
            focus_minutes,
            &now_iso,
        )
    }

    pub fn record_session_in_history(
        &self,
        session_json: String,
        date_key: String,
        focus_minutes: i64,
    ) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_tasks::record_session_in_history(
            &mut state.doc,
            &session_json,
            &date_key,
            focus_minutes,
        )
    }

    // ===== OKRs & Cycles (Rule 11) =====

    pub fn ensure_cycles_exist(&self, defaults_json: String) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_okr::ensure_cycles_exist(&mut state.doc, &defaults_json)
    }

    pub fn ensure_cycle_for_month(
        &self,
        month: i32,
        year: i32,
        requested_id: Option<String>,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_okr::ensure_cycle_for_month(
            &mut state.doc,
            month,
            year,
            requested_id.as_deref(),
            &now_iso,
        )
    }

    pub fn create_goal_atomic(
        &self,
        input_json: String,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_okr::create_goal_atomic(&mut state.doc, &input_json, &now_iso)
    }

    pub fn append_key_result(&self, kr_json: String) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_okr::append_key_result(&mut state.doc, &kr_json)
    }

    pub fn create_objective_in_place(
        &self,
        input_json: String,
        now_iso: String,
        validate_parent: bool,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_okr::create_objective_in_place(&mut state.doc, &input_json, &now_iso, validate_parent)
    }

    pub fn update_objective_in_place(
        &self,
        objective_id: String,
        patch_json: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_okr::update_objective_in_place(&mut state.doc, &objective_id, &patch_json)
    }

    pub fn delete_objective_in_place(
        &self,
        objective_id: String,
        cascade_key_results: bool,
        clear_task_links: bool,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_okr::delete_objective_in_place(
            &mut state.doc,
            &objective_id,
            cascade_key_results,
            clear_task_links,
            &now_iso,
        )
    }

    pub fn create_key_result_in_place(
        &self,
        input_json: String,
        now_iso: String,
        validate_parent: bool,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_okr::create_key_result_in_place(
            &mut state.doc,
            &input_json,
            &now_iso,
            validate_parent,
        )
    }

    pub fn update_key_result_in_place(
        &self,
        kr_id: String,
        patch_json: String,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_okr::update_key_result_in_place(&mut state.doc, &kr_id, &patch_json, &now_iso)
    }

    pub fn delete_key_result_in_place(
        &self,
        kr_id: String,
        clear_task_links: bool,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_okr::delete_key_result_in_place(&mut state.doc, &kr_id, clear_task_links, &now_iso)
    }

    pub fn delete_cycle_in_place(
        &self,
        cycle_id: String,
        today_iso: String,
        enforce_today_cycle_guard: bool,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_okr::delete_cycle_in_place(
            &mut state.doc,
            &cycle_id,
            &today_iso,
            enforce_today_cycle_guard,
        )
    }

    pub fn append_cloned_cycle_atomic(
        &self,
        built_json: String,
        allow_empty_objectives: bool,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_okr::append_cloned_cycle_atomic(&mut state.doc, &built_json, allow_empty_objectives)
    }

    pub fn copy_goals_to_month_atomic(
        &self,
        source_cycle_id: String,
        target_month: i32,
        target_year: i32,
        target_cycle_id: String,
        id_prefix: String,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_okr::copy_goals_to_month_atomic(
            &mut state.doc,
            &source_cycle_id,
            target_month,
            target_year,
            &target_cycle_id,
            &id_prefix,
            &now_iso,
        )
    }

    // ===== Habits, Reviews, Settings, Walkthrough & Bulk Replace =====

    pub fn add_habit(&self, habit_json: String, refuse_used_id: bool) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_hr::add_habit(&mut state.doc, &habit_json, refuse_used_id)
    }

    pub fn set_habit_tick_in_place(
        &self,
        habit_id: String,
        date_iso: String,
        ticked: bool,
        now_iso: String,
    ) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_hr::set_habit_tick_in_place(&mut state.doc, &habit_id, &date_iso, ticked, &now_iso)
    }

    pub fn set_habit_status(
        &self,
        habit_id: String,
        status: String,
        now_iso: String,
    ) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_hr::set_habit_status(&mut state.doc, &habit_id, &status, &now_iso)
    }

    pub fn update_habit_in_place(
        &self,
        habit_id: String,
        name: Option<String>,
        status: Option<String>,
        now_iso: String,
    ) -> Result<Option<String>, String> {
        let mut state = self.lock_state()?;
        mut_hr::update_habit_in_place(
            &mut state.doc,
            &habit_id,
            name.as_deref(),
            status.as_deref(),
            &now_iso,
        )
    }

    pub fn delete_habit_atomic(
        &self,
        habit_id: String,
        today_iso: String,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_hr::delete_habit_atomic(&mut state.doc, &habit_id, &today_iso, &now_iso)
    }

    pub fn merge_review_draft_in_place(
        &self,
        draft_json: String,
        dirty_entry_ids: Option<Vec<String>>,
        dirty_prompt_ids: Option<Vec<String>>,
        dirty_derived_entry_ids: Option<Vec<String>>,
        require_existing: bool,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_hr::merge_review_draft_in_place(
            &mut state.doc,
            &draft_json,
            dirty_entry_ids,
            dirty_prompt_ids,
            dirty_derived_entry_ids,
            require_existing,
        )
    }

    pub fn save_completed_review_atomic(
        &self,
        review_json: String,
        now_iso: String,
    ) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_hr::save_completed_review_atomic(&mut state.doc, &review_json, &now_iso)
    }

    pub fn reopen_review_in_place(&self, week_start: String) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_hr::reopen_review_in_place(&mut state.doc, &week_start)
    }

    pub fn delete_review_draft_in_place(&self, week_start: String) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_hr::delete_review_draft_in_place(&mut state.doc, &week_start)
    }

    pub fn delete_review_by_id_in_place(
        &self,
        review_id: String,
        now_iso: String,
    ) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_hr::delete_review_by_id_in_place(&mut state.doc, &review_id, &now_iso)
    }

    pub fn apply_review_repairs_in_place(
        &self,
        repaired_reviews_json: String,
        now_iso: String,
    ) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_hr::apply_review_repairs_in_place(&mut state.doc, &repaired_reviews_json, &now_iso)
    }

    pub fn sync_key_results_from_reviews_in_place(
        &self,
        now_iso: String,
    ) -> Result<String, String> {
        let mut state = self.lock_state()?;
        mut_hr::sync_key_results_from_reviews_in_place(&mut state.doc, &now_iso)
    }

    pub fn patch_settings_fields(&self, patch_json: String) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_hr::patch_settings_fields(&mut state.doc, &patch_json)
    }

    pub fn set_walkthrough_state(&self, state_val: String) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_hr::set_walkthrough_state(&mut state.doc, &state_val)
    }

    pub fn replace_all_data_atomic(
        &self,
        payload_json: String,
        clear_missing: bool,
    ) -> Result<bool, String> {
        let mut state = self.lock_state()?;
        mut_hr::replace_all_data_atomic(&mut state.doc, &payload_json, clear_missing)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::doc_codec::{canonicalize_id, MAX_ID_CHARS};
    use serde_json::json;
    use std::collections::HashSet;

    const NOW: &str = "2026-08-10T10:00:00.000Z";

    fn desktop_fixture() -> Vec<u8> {
        include_bytes!("../../tests/fixtures/desktop_v3_fixture.automerge").to_vec()
    }

    #[test]
    fn decodes_desktop_v3_fixture_strings_cleanly_in_one_call() {
        let handle = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();
        assert!(!handle.has_unsaved_changes().unwrap());
        let state: JsonValue = serde_json::from_str(&handle.read_all_state().unwrap()).unwrap();

        assert_eq!(state["walkthroughState"], "seen");
        assert_eq!(state["cycles"][0]["name"], "August 2026");
        assert_eq!(state["objectives"][0]["title"], "Ship Mobile CRDT Core 🍅🚀");
        assert_eq!(
            state["objectives"][0]["description"],
            "Hoàn thành tài liệu và đồng bộ 2 chiều với Desktop"
        );
        assert_eq!(
            state["tasks"][0]["description"],
            "Line 1\nHoàn thành tài liệu 👨‍👩‍👧‍👦"
        );
        assert_eq!(state["tasks"][1]["description"], "");
        assert_eq!(state["settings"]["ambientPreset"], "rain");
        assert_eq!(state["settings"]["customTheme"], "obsidian");
        assert_eq!(state["habits"][0]["ticks"], json!(["2026-08-01", "2026-08-03"]));
        assert_eq!(state["futureNotes"][0]["id"], "fn-1");
    }

    #[test]
    fn empty_binary_rejected_by_load_and_prepare_merge() {
        let err_load = AutomergeDocHandle::load_bytes(vec![]).err().unwrap();
        assert!(err_load.contains("EMPTY_BINARY"));

        let h = AutomergeDocHandle::new_empty();
        let err_merge = h.prepare_remote_merge(vec![], false).err().unwrap();
        assert!(err_merge.contains("REMOTE_CORRUPT"));
    }

    #[test]
    fn incremental_save_emits_only_new_changes_and_tracks_unsaved_flag() {
        let handle = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();
        assert!(!handle.has_unsaved_changes().unwrap());
        assert!(handle.save_incremental().unwrap().is_empty());

        handle
            .set_habit_tick_in_place(
                "habit-1".to_owned(),
                "2026-08-02".to_owned(),
                true,
                NOW.to_owned(),
            )
            .unwrap();
        assert!(handle.has_unsaved_changes().unwrap());
        let inc = handle.save_incremental().unwrap();
        assert!(!inc.is_empty());
        // saved_heads MUST stay uncommitted until durable disk write calls commit_saved_heads.
        assert!(handle.has_unsaved_changes().unwrap());
        handle.commit_saved_heads().unwrap();
        assert!(!handle.has_unsaved_changes().unwrap());

        // Appending inc onto original fixture bytes loads cleanly!
        let mut combined = desktop_fixture();
        combined.extend_from_slice(&inc);
        let reloaded = AutomergeDocHandle::load_bytes(combined).unwrap();
        let state: JsonValue = serde_json::from_str(&reloaded.read_all_state().unwrap()).unwrap();
        assert_eq!(
            state["habits"][0]["ticks"],
            json!(["2026-08-01", "2026-08-02", "2026-08-03"])
        );
    }

    #[test]
    fn concurrent_in_place_edits_merge_cleanly_with_desktop_fixture() {
        let base = desktop_fixture();
        let mobile = AutomergeDocHandle::load_bytes(base.clone()).unwrap();
        let desktop = AutomergeDocHandle::load_bytes(base).unwrap();

        // Mobile ticks habit-1 and updates task notes + reorders todos
        mobile
            .set_habit_tick_in_place(
                "habit-1".to_owned(),
                "2026-08-05".to_owned(),
                true,
                NOW.to_owned(),
            )
            .unwrap();
        mobile
            .update_task_in_place(
                "task-1".to_owned(),
                json!({
                    "notes": "Line 1\nHoàn thành tài liệu 👨‍👩‍👧‍👦\nMobile line 3",
                    "todoOps": {
                        "add": [{ "id": "todo-2", "text": "Second todo" }],
                        "reorder": { "movingId": "todo-2", "targetId": "todo-1" }
                    }
                })
                .to_string(),
                Some("2026-08-05T10:00:00.000Z".to_owned()),
                NOW.to_owned(),
            )
            .unwrap();

        // Desktop concurrently renames habit-1 and adds a new task
        desktop
            .update_habit_in_place(
                "habit-1".to_owned(),
                Some("Read 30 pages".to_owned()),
                None,
                NOW.to_owned(),
            )
            .unwrap();
        desktop
            .append_task(
                json!({
                    "id": "task-desktop",
                    "title": "Desktop concurrent task",
                    "estimatedPomodoros": 2,
                    "completedPomodoros": 0,
                    "isCompleted": false,
                    "createdAt": NOW,
                })
                .to_string(),
            )
            .unwrap();

        let desktop_bytes = desktop.save_full().unwrap();
        let candidate = mobile.prepare_remote_merge(desktop_bytes, true).unwrap();
        assert_eq!(candidate.mode, "merged");

        let state: JsonValue =
            serde_json::from_str(&candidate.handle.read_all_state().unwrap()).unwrap();
        assert_eq!(state["habits"][0]["name"], "Read 30 pages");
        assert_eq!(
            state["habits"][0]["ticks"],
            json!(["2026-08-01", "2026-08-03", "2026-08-05"])
        );
        assert_eq!(state["tasks"][0]["todos"][0]["id"], "todo-2");
        assert_eq!(state["tasks"][0]["todos"][1]["id"], "todo-1");
        let task_ids: Vec<&str> = state["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].as_str().unwrap())
            .collect();
        assert!(task_ids.contains(&"task-desktop"));
    }

    fn assert_guard_rollback<F>(handle: &AutomergeDocHandle, op: F, expected_err: &str)
    where
        F: FnOnce() -> Result<(), String>,
    {
        handle.commit_saved_heads().unwrap();
        let before = handle.read_all_state().unwrap();
        let err = op().unwrap_err();
        assert!(
            err.contains(expected_err),
            "expected error containing {expected_err}, got: {err}"
        );
        assert_eq!(handle.read_all_state().unwrap(), before);
        assert!(!handle.has_unsaved_changes().unwrap());
    }

    #[test]
    fn guards_and_atomic_rollback_protect_doc_integrity() {
        let handle = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();

        // 1. Deleting task with logged Pomodoro history is refused
        assert_guard_rollback(
            &handle,
            || handle.delete_task_in_place("task-1".to_owned(), true).map(|_| ()),
            "TASK_HAS_HISTORY",
        );

        // 2. Writing currentValue on derived KR is refused
        assert_guard_rollback(
            &handle,
            || {
                handle
                    .update_key_result_in_place(
                        "kr-1".to_owned(),
                        json!({ "currentValue": 99 }).to_string(),
                        NOW.to_owned(),
                    )
                    .map(|_| ())
            },
            "DERIVED_KR_READONLY",
        );

        // 3. Clearing non-empty Notes without allowClearNotes is refused
        assert_guard_rollback(
            &handle,
            || {
                handle
                    .update_task_in_place(
                        "task-1".to_owned(),
                        json!({ "notes": "" }).to_string(),
                        None,
                        NOW.to_owned(),
                    )
                    .map(|_| ())
            },
            "CLEAR_NOTES_GUARD",
        );

        // 4. Clearing already-empty Notes succeeds without allowClearNotes
        handle
            .update_task_in_place(
                "task-empty-desc".to_owned(),
                json!({ "notes": "" }).to_string(),
                None,
                NOW.to_owned(),
            )
            .unwrap();

        // 5. Deleting objective without cascade when KRs exist is refused
        assert_guard_rollback(
            &handle,
            || {
                handle
                    .delete_objective_in_place("obj-1".to_owned(), false, true, NOW.to_owned())
                    .map(|_| ())
            },
            "OBJECTIVE_HAS_KRS",
        );

        // 6. Deleting current cycle is refused
        assert_guard_rollback(
            &handle,
            || {
                handle
                    .delete_cycle_in_place(
                        "cycle-2026-08".to_owned(),
                        "2026-08-10".to_owned(),
                        true,
                    )
                    .map(|_| ())
            },
            "CYCLE_NOT_FUTURE",
        );

        // 7. Deleting habit atomically converts linked KR kr-2 to manual with preserved count (2 ticks <= 2026-08-10 in Aug 2026)
        let del_res: JsonValue = serde_json::from_str(
            &handle
                .delete_habit_atomic(
                    "habit-1".to_owned(),
                    "2026-08-10".to_owned(),
                    NOW.to_owned(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(del_res["deleted"], true);
        assert_eq!(del_res["convertedKrIds"], json!(["kr-2"]));
        let state: JsonValue = serde_json::from_str(&handle.read_all_state().unwrap()).unwrap();
        assert!(state["habits"].as_array().unwrap().is_empty());
        assert_eq!(state["keyResults"][1]["completionMode"], "manual");
        assert_eq!(state["keyResults"][1]["unit"], "%");
        assert_eq!(state["keyResults"][1]["currentValue"], 2);
        assert!(state["keyResults"][1].get("habitId").is_none());
    }

    #[test]
    fn complete_pomodoro_atomic_and_replace_all_data_preserve_invariants() {
        let handle = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();

        // Complete pomodoro on task-1 (estimated 3, completed 1 -> 2, not auto-completed yet)
        handle
            .complete_pomodoro_atomic(
                Some("task-1".to_owned()),
                json!({
                    "startedAt": "2026-08-10T09:00:00.000Z",
                    "endedAt": "2026-08-10T09:25:00.000Z",
                    "type": "focus",
                    "taskId": "task-1",
                    "completed": true
                })
                .to_string(),
                "2026-08-10".to_owned(),
                25,
                NOW.to_owned(),
            )
            .unwrap();

        // Complete pomodoro for a deleted task -> still records history!
        handle
            .complete_pomodoro_atomic(
                Some("task-deleted".to_owned()),
                json!({
                    "startedAt": "2026-08-10T10:00:00.000Z",
                    "endedAt": "2026-08-10T10:25:00.000Z",
                    "type": "focus",
                    "taskId": "task-deleted",
                    "completed": true
                })
                .to_string(),
                "2026-08-10".to_owned(),
                25,
                NOW.to_owned(),
            )
            .unwrap();

        let state: JsonValue = serde_json::from_str(&handle.read_all_state().unwrap()).unwrap();
        assert_eq!(state["tasks"][0]["completedPomodoros"], 2);
        let aug10 = state["history"]
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["date"] == "2026-08-10")
            .unwrap();
        assert_eq!(aug10["completedPomodoros"], 2);
        assert_eq!(aug10["totalFocusMinutes"], 50);

        // replace_all_data_atomic(clear_missing: true) clears 9 keys while preserving unknown root keys & shared history
        let heads_before = handle.save_full().unwrap();
        handle
            .replace_all_data_atomic("{}".to_owned(), true)
            .unwrap();
        let after_clear = handle.save_full().unwrap();
        let cleared_state: JsonValue =
            serde_json::from_str(&handle.read_all_state().unwrap()).unwrap();
        assert!(cleared_state["tasks"].as_array().unwrap().is_empty());
        assert_eq!(cleared_state["walkthroughState"], "not_seen");
        assert_eq!(cleared_state["futureNotes"][0]["id"], "fn-1");

        // Verify shared history preserved (so Dropbox sync merges instead of resurrecting via fold!)
        let doc_before = Automerge::load(&heads_before).unwrap();
        let doc_after = Automerge::load(&after_clear).unwrap();
        assert!(shares_history(&doc_before, &doc_after));
    }

    #[test]
    fn save_completed_review_preserves_desktop_prompts_and_reflection() {
        let handle = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();
        handle
            .save_completed_review_atomic(
                json!({
                    "weekStartDate": "2026-08-03",
                    "weekEndDate": "2026-08-09",
                    "cycleId": "cycle-2026-08",
                    "completedAt": NOW,
                    "reflection": null,
                    "entries": [
                        { "keyResultId": "kr-1", "previousValue": 1, "currentValue": 5, "confidence": "at_risk" }
                    ]
                })
                .to_string(),
                NOW.to_owned(),
            )
            .unwrap();

        let state: JsonValue = serde_json::from_str(&handle.read_all_state().unwrap()).unwrap();
        assert_eq!(state["reviews"][0]["prompts"][0]["id"], "prompt-one-change");
        assert_eq!(
            state["reviews"][0]["reflection"],
            "Strong momentum all week 👨‍👩‍👧‍👦"
        );
        assert_eq!(state["keyResults"][0]["currentValue"], 5);
        assert_eq!(state["keyResults"][0]["confidence"], "at_risk");
    }

    #[test]
    fn patch_settings_preserves_unknown_sibling_keys_and_handles_hostile_root() {
        let handle = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();
        handle
            .patch_settings_fields(json!({ "focusDuration": 45 }).to_string())
            .unwrap();
        let s: JsonValue = serde_json::from_str(&handle.get_property("settings".to_owned()).unwrap()).unwrap();
        assert_eq!(s["focusDuration"], 45);
        assert_eq!(s["customTheme"], "obsidian");

        // Hostile non-map root settings is cleanly replaced with a map on patch
        handle
            .set_root_property("settings".to_owned(), "[1,2,3]".to_owned())
            .unwrap();
        handle
            .patch_settings_fields(json!({ "focusDuration": 30 }).to_string())
            .unwrap();
        let s2: JsonValue = serde_json::from_str(&handle.get_property("settings".to_owned()).unwrap()).unwrap();
        assert_eq!(s2["focusDuration"], 30);
    }

    #[test]
    fn rust_mutated_binary_round_trips_back_to_desktop_v3_with_zero_immutable_strings() {
        let handle = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();
        handle
            .update_task_in_place(
                "task-1".to_owned(),
                json!({
                    "title": "Updated from Mobile Rust 🍅🚀",
                    "notes": "Line 1\nHoàn thành tài liệu 👨‍👩‍👧‍👦\nAdded on Mobile",
                    "todoOps": { "add": [{ "id": "todo-m", "text": "Mobile todo" }] },
                    "commentOps": { "add": [{ "id": "cm-m", "text": "Mobile comment" }] }
                })
                .to_string(),
                None,
                NOW.to_owned(),
            )
            .unwrap();
        handle
            .set_habit_tick_in_place("habit-1".to_owned(), "2026-08-06".to_owned(), true, NOW.to_owned())
            .unwrap();
        handle
            .patch_settings_fields(json!({ "ambientPreset": "cafe" }).to_string())
            .unwrap();

        let bytes = handle.save_full().unwrap();
        let tmp_path = std::env::temp_dir().join("myokr_rfc0009_roundtrip_verify.automerge");
        std::fs::write(&tmp_path, &bytes).unwrap();

        // Verify via Node @automerge/automerge v3 if node is on PATH
        let script = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests/fixtures/generate_desktop_v3_fixture.mjs");
        if let Ok(output) = std::process::Command::new("node")
            .arg(&script)
            .arg("--verify")
            .arg(&tmp_path)
            .output()
        {
            let _ = std::fs::remove_file(&tmp_path);
            assert!(
                output.status.success(),
                "Desktop v3 --verify failed: stdout={} stderr={}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
        } else {
            let _ = std::fs::remove_file(&tmp_path);
        }
    }

    #[test]
    fn unsaved_fresh_install_edits_fold_instead_of_being_wiped_on_prepare_remote_merge() {
        let local = AutomergeDocHandle::new_empty();
        local
            .append_task(
                json!({
                    "id": "local-unsaved",
                    "title": "First offline task",
                    "estimatedPomodoros": 1,
                    "completedPomodoros": 0,
                    "isCompleted": false
                })
                .to_string(),
            )
            .unwrap();
        // Simulate save_full followed by failed disk write (has_persisted_doc remains false).
        let _ = local.save_full().unwrap();
        assert!(local.has_unsaved_changes().unwrap());

        let remote = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();
        let remote_bytes = remote.save_full().unwrap();

        let candidate = local.prepare_remote_merge(remote_bytes, false).unwrap();
        assert_eq!(
            candidate.mode, "folded",
            "must fold unsaved local edits rather than adopting & wiping"
        );
        let state: JsonValue =
            serde_json::from_str(&candidate.handle.read_all_state().unwrap()).unwrap();
        let ids: Vec<&str> = state["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["id"].as_str())
            .collect();
        assert!(ids.contains(&"local-unsaved"));
        assert!(ids.contains(&"task-1"));
    }

    #[test]
    fn lis_reorder_preserves_concurrent_edits_and_synthetic_task_still_logs_history() {
        let base = AutomergeDocHandle::new_empty();
        for id in ["t1", "t2", "t3"] {
            base.append_task(
                json!({
                    "id": id,
                    "title": format!("Title {id}"),
                    "estimatedPomodoros": 1,
                    "completedPomodoros": 0,
                    "isCompleted": false
                })
                .to_string(),
            )
            .unwrap();
        }
        let base_bytes = base.save_full().unwrap();

        let mobile = AutomergeDocHandle::load_bytes(base_bytes.clone()).unwrap();
        let desktop = AutomergeDocHandle::load_bytes(base_bytes).unwrap();

        // Mobile moves t3 to front ([t3, t1, t2]) -> LIS keeps [t1, t2] untouched!
        let prev_json = mobile.get_property("tasks".to_owned()).unwrap();
        let mut arr: Vec<JsonValue> = serde_json::from_str(&prev_json).unwrap();
        let t3 = arr.pop().unwrap();
        arr.insert(0, t3);
        mobile
            .apply_tasks_diff_in_place(prev_json, serde_json::to_string(&arr).unwrap())
            .unwrap();

        // Desktop concurrently edits untouched t1 and t2!
        desktop
            .update_task_in_place(
                "t1".to_owned(),
                json!({ "title": "Desktop Edited t1" }).to_string(),
                None,
                NOW.to_owned(),
            )
            .unwrap();
        desktop
            .update_task_in_place(
                "t2".to_owned(),
                json!({ "notes": "Desktop notes on t2" }).to_string(),
                None,
                NOW.to_owned(),
            )
            .unwrap();

        let merged = mobile
            .prepare_remote_merge(desktop.save_full().unwrap(), true)
            .unwrap();
        let state: JsonValue =
            serde_json::from_str(&merged.handle.read_all_state().unwrap()).unwrap();
        let tasks = state["tasks"].as_array().unwrap();
        assert_eq!(tasks[0]["id"], "t3");
        let t1 = tasks.iter().find(|t| t["id"] == "t1").unwrap();
        let t2 = tasks.iter().find(|t| t["id"] == "t2").unwrap();
        assert_eq!(t1["title"], "Desktop Edited t1");
        assert_eq!(t2["description"], "Desktop notes on t2");

        // Completing a pomodoro with a synthetic missing-task-0 ID must STILL record history!
        merged
            .handle
            .complete_pomodoro_atomic(
                Some("missing-task-0".to_owned()),
                json!({
                    "startedAt": "2026-08-12T09:00:00.000Z",
                    "endedAt": "2026-08-12T09:25:00.000Z",
                    "type": "focus",
                    "taskId": "missing-task-0",
                    "completed": true
                })
                .to_string(),
                "2026-08-12".to_owned(),
                25,
                NOW.to_owned(),
            )
            .unwrap();
        let after: JsonValue =
            serde_json::from_str(&merged.handle.read_all_state().unwrap()).unwrap();
        let hist = after["history"].as_array().unwrap();
        assert_eq!(hist.len(), 1);
        assert_eq!(hist[0]["completedPomodoros"], 1);
    }

    #[test]
    fn shares_history_with_remote_distinguishes_compacted_shared_and_corrupt_remotes() {
        let original = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();
        let pre_compact_remote = original.save_full().unwrap();

        // Compact creates a fresh actor with zero shared history against pre-compaction remote.
        let compacted = original.compact().unwrap().handle;
        assert!(
            !compacted
                .shares_history_with_remote(pre_compact_remote.clone())
                .unwrap(),
            "compacted doc must not share history with pre-compaction remote"
        );

        // Once the compacted doc lands on cloud and Desktop edits on top of it,
        // local compacted doc and remote MUST share history!
        let desktop_after_compact =
            AutomergeDocHandle::load_bytes(compacted.save_full().unwrap()).unwrap();
        desktop_after_compact
            .patch_settings_fields(json!({ "focusDuration": 42 }).to_string())
            .unwrap();
        assert!(
            compacted
                .shares_history_with_remote(desktop_after_compact.save_full().unwrap())
                .unwrap(),
            "compacted doc must share history with remote derived from it"
        );

        // Pre-compaction doc (e.g. compaction rollback) still shares history with remote.
        assert!(original
            .shares_history_with_remote(pre_compact_remote)
            .unwrap());

        // Empty and corrupt remote binaries fail closed with REMOTE_CORRUPT.
        assert!(compacted
            .shares_history_with_remote(vec![])
            .unwrap_err()
            .contains("REMOTE_CORRUPT"));
        assert!(compacted
            .shares_history_with_remote(vec![0xde, 0xad, 0xbe, 0xef])
            .unwrap_err()
            .contains("REMOTE_CORRUPT"));
    }

    #[test]
    fn task_writers_cover_create_toggle_delete_assign_krs_record_session_and_occ_comments() {
        let handle = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();

        // 1. create_task_in_place: happy path + duplicate ID rollback + missing KR rollback
        let created: JsonValue = serde_json::from_str(
            &handle
                .create_task_in_place(
                    json!({
                        "id": "task-created",
                        "title": "Created task",
                        "notes": "Initial note",
                        "keyResultId": "kr-1",
                        "todos": [{ "id": "td-1", "text": "Step 1" }]
                    })
                    .to_string(),
                    NOW.to_owned(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(created["id"], "task-created");
        assert_eq!(created["keyResultId"], "kr-1");
        assert_eq!(created["todos"][0]["id"], "td-1");

        assert_guard_rollback(
            &handle,
            || {
                handle
                    .create_task_in_place(
                        json!({ "id": "task-created", "title": "Dup" }).to_string(),
                        NOW.to_owned(),
                    )
                    .map(|_| ())
            },
            "CONFLICT",
        );
        assert_guard_rollback(
            &handle,
            || {
                handle
                    .create_task_in_place(
                        json!({ "id": "task-bad-kr", "title": "Bad", "keyResultId": "kr-missing" })
                            .to_string(),
                        NOW.to_owned(),
                    )
                    .map(|_| ())
            },
            "NOT_FOUND",
        );

        // 2. update_task_in_place: OCC CONFLICT, commentOps add/update/delete, todoOps, allowClearNotes
        assert_guard_rollback(
            &handle,
            || {
                handle
                    .update_task_in_place(
                        "task-created".to_owned(),
                        json!({ "title": "Stale" }).to_string(),
                        Some("2020-01-01T00:00:00.000Z".to_owned()),
                        NOW.to_owned(),
                    )
                    .map(|_| ())
            },
            "CONFLICT",
        );

        let updated: JsonValue = serde_json::from_str(
            &handle
                .update_task_in_place(
                    "task-created".to_owned(),
                    json!({
                        "notes": "",
                        "allowClearNotes": true,
                        "todoOps": {
                            "toggleIds": ["td-1"],
                            "update": [{ "id": "td-1", "text": "Step 1 edited" }]
                        },
                        "commentOps": {
                            "add": [
                                { "id": "cm-1", "text": "First comment" },
                                { "id": "cm-2", "text": "Second comment" }
                            ]
                        }
                    })
                    .to_string(),
                    None,
                    NOW.to_owned(),
                )
                .unwrap(),
        )
        .unwrap();
        assert!(updated.get("description").is_none());
        assert_eq!(updated["todos"][0]["completed"], true);
        assert_eq!(updated["todos"][0]["text"], "Step 1 edited");
        assert_eq!(updated["comments"].as_array().unwrap().len(), 2);

        let updated2: JsonValue = serde_json::from_str(
            &handle
                .update_task_in_place(
                    "task-created".to_owned(),
                    json!({
                        "todoOps": { "removeIds": ["td-1"] },
                        "commentOps": {
                            "update": [{ "id": "cm-1", "text": "First edited" }],
                            "removeIds": ["cm-2"]
                        }
                    })
                    .to_string(),
                    None,
                    NOW.to_owned(),
                )
                .unwrap(),
        )
        .unwrap();
        assert!(updated2["todos"].as_array().unwrap().is_empty());
        assert_eq!(updated2["comments"].as_array().unwrap().len(), 1);
        assert_eq!(updated2["comments"][0]["text"], "First edited");

        // 3. toggle_tasks_completion_in_place
        assert!(!handle
            .toggle_tasks_completion_in_place(vec![], true, NOW.to_owned())
            .unwrap());
        assert!(handle
            .toggle_tasks_completion_in_place(
                vec!["task-created".to_owned()],
                true,
                NOW.to_owned()
            )
            .unwrap());
        let tasks_after_done: JsonValue =
            serde_json::from_str(&handle.get_property("tasks".to_owned()).unwrap()).unwrap();
        let done_task = tasks_after_done
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == "task-created")
            .unwrap();
        assert_eq!(done_task["isCompleted"], true);
        assert_eq!(done_task["completedAt"], NOW);

        assert!(handle
            .toggle_tasks_completion_in_place(
                vec!["task-created".to_owned()],
                false,
                NOW.to_owned()
            )
            .unwrap());
        let tasks_after_reopen: JsonValue =
            serde_json::from_str(&handle.get_property("tasks".to_owned()).unwrap()).unwrap();
        let reopened = tasks_after_reopen
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["id"] == "task-created")
            .unwrap();
        assert_eq!(reopened["isCompleted"], false);
        assert!(reopened.get("completedAt").is_none());

        // 4. assign_task_key_results_in_place: strict vs non-strict + only_unlinked_for_cycle_id + unlink
        let skip_res: JsonValue = serde_json::from_str(
            &handle
                .assign_task_key_results_in_place(
                    json!({
                        "task-created": "kr-2", // already linked to kr-1 in cycle-2026-08
                        "task-missing": "kr-1"
                    })
                    .to_string(),
                    Some("cycle-2026-08".to_owned()),
                    false,
                    NOW.to_owned(),
                )
                .unwrap(),
        )
        .unwrap();
        assert!(skip_res["updatedTaskIds"].as_array().unwrap().is_empty());
        assert_eq!(skip_res["skippedTaskIds"].as_array().unwrap().len(), 2);

        assert!(handle
            .assign_task_key_results_in_place(
                json!({ "task-created": "kr-2" }).to_string(),
                Some("cycle-2026-08".to_owned()),
                true,
                NOW.to_owned(),
            )
            .unwrap_err()
            .contains("ALREADY_LINKED"));

        let unlink_res: JsonValue = serde_json::from_str(
            &handle
                .assign_task_key_results_in_place(
                    json!({ "task-created": null }).to_string(),
                    None,
                    true,
                    NOW.to_owned(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(unlink_res["updatedTaskIds"], json!(["task-created"]));

        // 5. delete_task_in_place: happy path + NOT_FOUND
        let del_ok: JsonValue = serde_json::from_str(
            &handle
                .delete_task_in_place("task-created".to_owned(), true)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(del_ok["deleted"], true);
        assert!(handle
            .delete_task_in_place("task-created".to_owned(), true)
            .unwrap_err()
            .contains("NOT_FOUND"));

        // 6. record_session_in_history: new day focus + break session without bumping focus count
        assert!(handle
            .record_session_in_history(
                json!({
                    "startedAt": "2026-08-15T09:00:00.000Z",
                    "endedAt": "2026-08-15T09:30:00.000Z",
                    "type": "focus",
                    "completed": true
                })
                .to_string(),
                "2026-08-15".to_owned(),
                30,
            )
            .unwrap());
        assert!(handle
            .record_session_in_history(
                json!({
                    "startedAt": "2026-08-15T09:30:00.000Z",
                    "endedAt": "2026-08-15T09:35:00.000Z",
                    "type": "shortBreak",
                    "completed": true
                })
                .to_string(),
                "2026-08-15".to_owned(),
                5,
            )
            .unwrap());
        let hist: JsonValue =
            serde_json::from_str(&handle.get_property("history".to_owned()).unwrap()).unwrap();
        let aug15 = hist
            .as_array()
            .unwrap()
            .iter()
            .find(|d| d["date"] == "2026-08-15")
            .unwrap();
        assert_eq!(aug15["completedPomodoros"], 1);
        assert_eq!(aug15["totalFocusMinutes"], 30);
        assert_eq!(aug15["sessions"].as_array().unwrap().len(), 2);
    }

    #[test]
    fn okr_and_cycle_writers_cover_ensure_create_goal_crud_clone_and_copy_to_month() {
        let handle = AutomergeDocHandle::new_empty();

        // 1. ensure_cycles_exist: seeds when empty, no-op when non-empty
        assert!(handle
            .ensure_cycles_exist(
                json!([{
                    "id": "c-2026-08",
                    "name": "August 2026",
                    "month": 7,
                    "year": 2026,
                    "isActive": true,
                    "createdAt": NOW
                }])
                .to_string()
            )
            .unwrap());
        assert!(!handle
            .ensure_cycles_exist(
                json!([{ "id": "c-ignored", "name": "Ignored", "month": 8, "year": 2026 }])
                    .to_string()
            )
            .unwrap());

        // 2. ensure_cycle_for_month: creates new, idempotent on repeat, rejects colliding ID
        let sep_created: JsonValue = serde_json::from_str(
            &handle
                .ensure_cycle_for_month(8, 2026, Some("c-2026-09".to_owned()), NOW.to_owned())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(sep_created["created"], true);
        assert_eq!(sep_created["cycle"]["id"], "c-2026-09");

        let sep_existing: JsonValue = serde_json::from_str(
            &handle
                .ensure_cycle_for_month(8, 2026, None, NOW.to_owned())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(sep_existing["created"], false);
        assert_eq!(sep_existing["cycle"]["id"], "c-2026-09");

        assert!(handle
            .ensure_cycle_for_month(9, 2026, Some("c-2026-08".to_owned()), NOW.to_owned())
            .unwrap_err()
            .contains("CONFLICT"));

        // 3. create_goal_atomic: creates cycle + objective + habit + habit-linked KR atomically
        let goal_res: JsonValue = serde_json::from_str(
            &handle
                .create_goal_atomic(
                    json!({
                        "month": 9,
                        "year": 2026,
                        "newCycleId": "c-2026-10",
                        "objectiveId": "obj-oct",
                        "keyResultId": "kr-oct-habit",
                        "habitId": "hab-oct",
                        "objective": { "title": "Build stamina", "reward": "Spa day" },
                        "habit": { "name": "Run 5k" },
                        "keyResult": { "title": "Run 12 times", "mode": "habit", "targetValue": 12 }
                    })
                    .to_string(),
                    NOW.to_owned(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(goal_res["cycleCreated"], true);
        assert_eq!(goal_res["cycle"]["id"], "c-2026-10");
        assert_eq!(goal_res["objective"]["id"], "obj-oct");
        assert_eq!(goal_res["habit"]["id"], "hab-oct");
        assert_eq!(goal_res["keyResult"]["habitId"], "hab-oct");

        // 4. append_key_result: returns false on missing parent, appends cleanly when parent exists
        assert!(!handle
            .append_key_result(
                json!({ "id": "kr-orphan", "objectiveId": "missing-obj", "title": "Orphan" })
                    .to_string()
            )
            .unwrap());
        assert!(handle
            .append_key_result(
                json!({
                    "id": "kr-oct-manual",
                    "objectiveId": "obj-oct",
                    "title": "Manual KR",
                    "targetValue": 10,
                    "currentValue": 3,
                    "completionMode": "manual"
                })
                .to_string()
            )
            .unwrap());

        // 5. create_objective_in_place + update_objective_in_place
        assert!(handle
            .create_objective_in_place(
                json!({ "id": "o-bad", "cycleId": "c-missing", "title": "Bad" }).to_string(),
                NOW.to_owned(),
                true,
            )
            .unwrap_err()
            .contains("NOT_FOUND"));
        let created_obj: JsonValue = serde_json::from_str(
            &handle
                .create_objective_in_place(
                    json!({ "id": "obj-aug", "cycleId": "c-2026-08", "title": "Aug goal" })
                        .to_string(),
                    NOW.to_owned(),
                    true,
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(created_obj["order"], 0);

        let updated_obj: JsonValue = serde_json::from_str(
            &handle
                .update_objective_in_place(
                    "obj-aug".to_owned(),
                    json!({
                        "title": "Aug goal updated",
                        "description": "Detailed plan",
                        "reward": "Dinner",
                        "order": 2
                    })
                    .to_string(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(updated_obj["title"], "Aug goal updated");
        assert_eq!(updated_obj["description"], "Detailed plan");
        assert_eq!(updated_obj["order"], 2);

        // 6. create_key_result_in_place + update_key_result_in_place (manual happy path)
        assert!(handle
            .create_key_result_in_place(
                json!({
                    "id": "kr-bad-derived",
                    "objectiveId": "obj-aug",
                    "title": "Bad",
                    "completionMode": "focus_hours",
                    "currentValue": 5
                })
                .to_string(),
                NOW.to_owned(),
                true,
            )
            .unwrap_err()
            .contains("DERIVED_KR_READONLY"));
        let created_kr: JsonValue = serde_json::from_str(
            &handle
                .create_key_result_in_place(
                    json!({
                        "id": "kr-aug-1",
                        "objectiveId": "obj-aug",
                        "title": "Ship PR",
                        "targetValue": 5,
                        "currentValue": 1,
                        "completionMode": "manual"
                    })
                    .to_string(),
                    NOW.to_owned(),
                    true,
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(created_kr["id"], "kr-aug-1");

        let updated_kr: JsonValue = serde_json::from_str(
            &handle
                .update_key_result_in_place(
                    "kr-aug-1".to_owned(),
                    json!({ "currentValue": 4, "confidence": "on_track", "title": "Ship PR v2" })
                        .to_string(),
                    NOW.to_owned(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(updated_kr["currentValue"], 4);
        assert_eq!(updated_kr["confidence"], "on_track");
        assert_eq!(updated_kr["title"], "Ship PR v2");

        // 7. copy_goals_to_month_atomic: source-missing + copies goals resetting progress & keeping habitId
        let missing_copy: JsonValue = serde_json::from_str(
            &handle
                .copy_goals_to_month_atomic(
                    "c-nope".to_owned(),
                    10,
                    2026,
                    "c-2026-11".to_owned(),
                    "nov".to_owned(),
                    NOW.to_owned(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(missing_copy["status"], "source-missing");

        let copy_res: JsonValue = serde_json::from_str(
            &handle
                .copy_goals_to_month_atomic(
                    "c-2026-10".to_owned(),
                    10,
                    2026,
                    "c-2026-11".to_owned(),
                    "nov".to_owned(),
                    NOW.to_owned(),
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(copy_res["status"], "copied");
        assert_eq!(copy_res["cycleCreated"], true);
        assert_eq!(copy_res["copied"], 1);
        let state_after_copy: JsonValue =
            serde_json::from_str(&handle.read_all_state().unwrap()).unwrap();
        let nov_krs: Vec<&JsonValue> = state_after_copy["keyResults"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|k| k["id"].as_str().unwrap().starts_with("nov_kr_"))
            .collect();
        assert_eq!(nov_krs.len(), 2);
        assert!(nov_krs.iter().all(|k| k["currentValue"] == 0 && k["confidence"] == "not_set"));
        assert!(nov_krs.iter().any(|k| k["habitId"] == "hab-oct"));

        // 8. append_cloned_cycle_atomic: refuses empty objectives when disallowed, succeeds when allowed
        let empty_refused: JsonValue = serde_json::from_str(
            &handle
                .append_cloned_cycle_atomic(
                    json!({
                        "cycle": { "id": "c-2026-12", "name": "December 2026", "month": 11, "year": 2026, "isActive": false, "createdAt": NOW },
                        "objectives": [],
                        "keyResults": []
                    })
                    .to_string(),
                    false,
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(empty_refused["status"], "refused");
        assert_eq!(empty_refused["reason"], "nothing-to-copy");

        let empty_allowed: JsonValue = serde_json::from_str(
            &handle
                .append_cloned_cycle_atomic(
                    json!({
                        "cycle": { "id": "c-2026-12", "name": "December 2026", "month": 11, "year": 2026, "isActive": false, "createdAt": NOW },
                        "objectives": [],
                        "keyResults": []
                    })
                    .to_string(),
                    true,
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(empty_allowed["status"], "copied");
        assert_eq!(empty_allowed["cycleCreated"], true);

        // 9. delete_key_result_in_place + delete_objective_in_place (cascade) + delete_cycle_in_place (happy path)
        handle
            .append_task(
                json!({
                    "id": "t-linked",
                    "title": "Linked",
                    "keyResultId": "kr-aug-1",
                    "estimatedPomodoros": 1,
                    "completedPomodoros": 0,
                    "isCompleted": false
                })
                .to_string(),
            )
            .unwrap();
        let del_kr: JsonValue = serde_json::from_str(
            &handle
                .delete_key_result_in_place("kr-aug-1".to_owned(), true, NOW.to_owned())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(del_kr["deleted"], true);
        assert_eq!(del_kr["clearedTaskIds"], json!(["t-linked"]));

        let del_obj: JsonValue = serde_json::from_str(
            &handle
                .delete_objective_in_place("obj-oct".to_owned(), true, true, NOW.to_owned())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(del_obj["deleted"], true);
        assert_eq!(del_obj["deletedKrIds"].as_array().unwrap().len(), 2);

        let del_cyc: JsonValue = serde_json::from_str(
            &handle
                .delete_cycle_in_place("c-2026-12".to_owned(), "2026-08-10".to_owned(), true)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(del_cyc["deleted"], true);
        assert_eq!(del_cyc["cycleId"], "c-2026-12");
    }

    #[test]
    fn habit_review_walkthrough_compact_and_recover_writers_direct_coverage() {
        let handle = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();

        // 1. add_habit: happy path + refuse_used_id CONFLICT
        assert!(handle
            .add_habit(
                json!({
                    "id": "hab-new",
                    "name": "Meditate",
                    "status": "want_to_form",
                    "ticks": [],
                    "createdAt": NOW,
                    "updatedAt": NOW
                })
                .to_string(),
                true,
            )
            .unwrap());
        assert!(handle
            .add_habit(
                json!({ "id": "hab-new", "name": "Dup" }).to_string(),
                true,
            )
            .unwrap_err()
            .contains("CONFLICT"));

        // 2. set_habit_tick_in_place (untick & idempotence) + set_habit_status + update_habit_in_place
        assert!(handle
            .set_habit_tick_in_place("hab-new".to_owned(), "2026-08-04".to_owned(), true, NOW.to_owned())
            .unwrap());
        assert!(!handle
            .set_habit_tick_in_place("hab-new".to_owned(), "2026-08-04".to_owned(), true, NOW.to_owned())
            .unwrap());
        assert!(handle
            .set_habit_tick_in_place("hab-new".to_owned(), "2026-08-04".to_owned(), false, NOW.to_owned())
            .unwrap());
        assert!(handle
            .set_habit_status("hab-new".to_owned(), "in_progress".to_owned(), NOW.to_owned())
            .unwrap());
        assert!(!handle
            .set_habit_status("hab-new".to_owned(), "in_progress".to_owned(), NOW.to_owned())
            .unwrap());
        let upd_hab: JsonValue = serde_json::from_str(
            &handle
                .update_habit_in_place(
                    "hab-new".to_owned(),
                    Some("Meditate 15m".to_owned()),
                    Some("formed".to_owned()),
                    NOW.to_owned(),
                )
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        assert_eq!(upd_hab["name"], "Meditate 15m");
        assert_eq!(upd_hab["status"], "formed");
        assert!(handle
            .update_habit_in_place("hab-missing".to_owned(), Some("X".to_owned()), None, NOW.to_owned())
            .unwrap()
            .is_none());

        // 3. merge_review_draft_in_place: create + require_existing + dirty-set partial merge
        let missing_draft: JsonValue = serde_json::from_str(
            &handle
                .merge_review_draft_in_place(
                    json!({ "id": "draft-2026-08-17", "weekStartDate": "2026-08-17", "entries": [] })
                        .to_string(),
                    None,
                    None,
                    None,
                    true,
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(missing_draft["deletedExternally"], true);

        let created_draft: JsonValue = serde_json::from_str(
            &handle
                .merge_review_draft_in_place(
                    json!({
                        "id": "draft-2026-08-17",
                        "cycleId": "cycle-2026-08",
                        "weekStartDate": "2026-08-17",
                        "weekEndDate": "2026-08-23",
                        "entries": [
                            { "keyResultId": "kr-1", "previousValue": 1, "currentValue": 2, "confidence": "on_track", "note": "Desktop note" },
                            { "keyResultId": "kr-2", "previousValue": 0, "currentValue": 1, "confidence": "at_risk" }
                        ],
                        "prompts": [
                            { "id": "p-1", "text": "Prompt 1", "answer": "Desktop answer" },
                            { "id": "p-2", "text": "Prompt 2", "answer": "Old answer" }
                        ]
                    })
                    .to_string(),
                    None,
                    None,
                    None,
                    false,
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(created_draft["review"]["id"], "draft-2026-08-17");

        // Partial merge: only kr-2 is dirty_derived & p-2 is dirty_prompt -> kr-1 & p-1 stay untouched!
        let partial_draft: JsonValue = serde_json::from_str(
            &handle
                .merge_review_draft_in_place(
                    json!({
                        "id": "draft-2026-08-17",
                        "weekStartDate": "2026-08-17",
                        "entries": [
                            { "keyResultId": "kr-1", "previousValue": 1, "currentValue": 99, "confidence": "off_track", "note": "Stale" },
                            { "keyResultId": "kr-2", "previousValue": 0, "currentValue": 3, "confidence": "on_track" }
                        ],
                        "prompts": [
                            { "id": "p-1", "text": "Prompt 1", "answer": "Stale answer" },
                            { "id": "p-2", "text": "Prompt 2", "answer": "Updated answer" }
                        ]
                    })
                    .to_string(),
                    Some(vec![]),
                    Some(vec!["p-2".to_owned()]),
                    Some(vec!["kr-2".to_owned()]),
                    true,
                )
                .unwrap(),
        )
        .unwrap();
        let rev = &partial_draft["review"];
        assert_eq!(rev["entries"][0]["note"], "Desktop note");
        assert_eq!(rev["entries"][0]["currentValue"], 2);
        assert_eq!(rev["entries"][1]["currentValue"], 3);
        assert_eq!(rev["entries"][1]["confidence"], "at_risk");
        assert_eq!(rev["prompts"][0]["answer"], "Desktop answer");
        assert_eq!(rev["prompts"][1]["answer"], "Updated answer");

        // 4. delete_review_draft_in_place: refuses completed review, deletes draft cleanly
        assert!(handle
            .delete_review_draft_in_place("2026-08-03".to_owned())
            .unwrap_err()
            .contains("REVIEW_COMPLETED"));
        let del_draft: JsonValue = serde_json::from_str(
            &handle
                .delete_review_draft_in_place("2026-08-17".to_owned())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(del_draft["deleted"], true);
        assert_eq!(del_draft["reviewId"], "draft-2026-08-17");

        // 5. apply_review_repairs_in_place + sync_key_results_from_reviews_in_place
        assert!(handle
            .apply_review_repairs_in_place(
                json!([{
                    "id": "rev-2026-08-03",
                    "weekStartDate": "2026-08-03",
                    "entries": [
                        { "keyResultId": "kr-1", "previousValue": 1, "currentValue": 7, "confidence": "on_track" }
                    ]
                }])
                .to_string(),
                NOW.to_owned(),
            )
            .unwrap());
        let state_repaired: JsonValue =
            serde_json::from_str(&handle.read_all_state().unwrap()).unwrap();
        assert_eq!(state_repaired["keyResults"][0]["currentValue"], 7);
        assert_eq!(
            state_repaired["reviews"][0]["prompts"][0]["id"],
            "prompt-one-change",
            "repair must preserve Desktop prompts"
        );

        // Exercise real review-to-KR mutation via sync_key_results_from_reviews_in_place first,
        // then confirm a second call is a 0-op.
        handle
            .create_key_result_in_place(
                json!({
                    "id": "kr-sync",
                    "objectiveId": "obj-1",
                    "title": "Sync target",
                    "targetValue": 10,
                    "currentValue": 1,
                    "completionMode": "manual",
                    "confidence": "not_set"
                })
                .to_string(),
                NOW.to_owned(),
                true,
            )
            .unwrap();
        handle
            .set_root_property(
                "reviews".to_owned(),
                json!([{
                    "id": "rev-2026-08-03",
                    "weekStartDate": "2026-08-03",
                    "weekEndDate": "2026-08-09",
                    "cycleId": "cycle-2026-08",
                    "completedAt": "2026-08-10T09:00:00.000Z",
                    "entries": [
                        { "keyResultId": "kr-1", "previousValue": 1, "currentValue": 7, "confidence": "on_track" },
                        { "keyResultId": "kr-sync", "previousValue": 1, "currentValue": 9, "confidence": "at_risk" }
                    ],
                    "prompts": [
                        { "id": "prompt-one-change", "type": "one_change", "text": "Q", "answer": "A" }
                    ]
                }])
                .to_string(),
            )
            .unwrap();
        let sync_applied: JsonValue = serde_json::from_str(
            &handle
                .sync_key_results_from_reviews_in_place(NOW.to_owned())
                .unwrap(),
        )
        .unwrap();
        assert_eq!(sync_applied["updatedKeyResultIds"], json!(["kr-sync"]));
        let krs_synced: JsonValue =
            serde_json::from_str(&handle.get_property("keyResults".to_owned()).unwrap()).unwrap();
        let kr_sync = krs_synced
            .as_array()
            .unwrap()
            .iter()
            .find(|k| k["id"] == "kr-sync")
            .unwrap();
        assert_eq!(kr_sync["currentValue"], 9);
        assert_eq!(kr_sync["confidence"], "at_risk");

        // Already synced -> sync_key_results_from_reviews_in_place is 0-op!
        let sync_noop: JsonValue = serde_json::from_str(
            &handle
                .sync_key_results_from_reviews_in_place(NOW.to_owned())
                .unwrap(),
        )
        .unwrap();
        assert!(sync_noop["updatedKeyResultIds"].as_array().unwrap().is_empty());

        // 6. reopen_review_in_place + delete_review_by_id_in_place
        assert!(handle.reopen_review_in_place("2026-08-03".to_owned()).unwrap());
        assert!(!handle.reopen_review_in_place("2026-08-03".to_owned()).unwrap());
        assert!(handle
            .delete_review_by_id_in_place("rev-2026-08-03".to_owned(), NOW.to_owned())
            .unwrap());
        assert!(!handle
            .delete_review_by_id_in_place("rev-2026-08-03".to_owned(), NOW.to_owned())
            .unwrap());

        // 7. set_walkthrough_state
        assert!(handle.set_walkthrough_state("dismissed".to_owned()).unwrap());
        assert!(!handle.set_walkthrough_state("dismissed".to_owned()).unwrap());
        assert_eq!(
            handle.get_property("walkthroughState".to_owned()).unwrap(),
            "\"dismissed\""
        );

        // 8. Direct handle calls to compact() and recover_chunks()
        let before_compact = handle.read_all_state().unwrap();
        let compacted = handle.compact().unwrap();
        assert_eq!(compacted.handle.read_all_state().unwrap(), before_compact);
        assert!(!compacted
            .handle
            .shares_history_with_remote(handle.save_full().unwrap())
            .unwrap());

        let recovered = AutomergeDocHandle::recover_chunks(compacted.full_snapshot).unwrap();
        assert!(recovered.chunks_recovered >= 1);
        assert!(recovered.applied_changes >= 1);
        assert_eq!(recovered.handle.read_all_state().unwrap(), before_compact);
    }

    #[test]
    fn a_remote_that_cannot_be_given_ids_is_reported_as_one_that_cannot_be_folded() {
        let local = AutomergeDocHandle::new_empty();
        local
            .append_task(json!({"id": "t", "title": "T"}).to_string())
            .unwrap();
        // A task with no id, nested past what can be read.
        use automerge::transaction::Transactable;
        let mut remote = Automerge::new();
        remote
            .transact::<_, _, automerge::AutomergeError>(|tx| {
                let tasks = tx.put_object(ROOT, "tasks", automerge::ObjType::List)?;
                let mut at = tx.insert_object(&tasks, 0, automerge::ObjType::Map)?;
                for _ in 0..70 {
                    at = tx.put_object(&at, "n", automerge::ObjType::Map)?;
                }
                Ok(())
            })
            .unwrap();

        let error = local.prepare_remote_merge(remote.save(), true).err().unwrap();

        // The code the app offers an overwrite of the remote for.
        assert!(
            error.starts_with("[FOREIGN_MERGE_UNREPRESENTABLE]"),
            "{error}"
        );
    }

    #[test]
    fn a_change_to_a_record_with_no_id_is_refused_and_nothing_is_written() {
        // Written after the doc was opened, so no id was given to these.
        let handle = AutomergeDocHandle::new_empty();
        handle
            .set_root_property(
                "tasks".to_owned(),
                json!([
                    {"title": "No id"},
                    {"id": "k", "title": "Keyed", "todos": [{"text": "bare"}]},
                ])
                .to_string(),
            )
            .unwrap();
        let read = handle.get_property("tasks".to_owned()).unwrap();
        let wanted = |edit: fn(&mut Vec<JsonValue>)| {
            let mut tasks: Vec<JsonValue> = serde_json::from_str(&read).unwrap();
            edit(&mut tasks);
            json!(tasks).to_string()
        };
        let save = |next: String| handle.apply_tasks_diff_in_place(read.clone(), next);

        for refused in [
            wanted(|t| {
                t[0]["title"] = json!("edited");
                t[1]["title"] = json!("edited too");
            }),
            wanted(|t| {
                t.remove(0);
            }),
            wanted(|t| t.push(json!({"title": "new, no id"}))),
            wanted(|t| {
                t[1]["title"] = json!("edited");
                t[1]["todos"][0]["text"] = json!("edited");
            }),
        ] {
            let error = save(refused).unwrap_err();
            assert!(error.starts_with("[MISSING_ID]"), "{error}");
            assert_eq!(handle.get_property("tasks".to_owned()).unwrap(), read);
        }

        assert!(save(wanted(|t| t[1]["title"] = json!("edited"))).unwrap());
        let after: JsonValue =
            serde_json::from_str(&handle.get_property("tasks".to_owned()).unwrap()).unwrap();
        assert_eq!(after[0], json!({"title": "No id"}));
        assert_eq!(after[1]["title"], "edited");
        assert_eq!(after[1]["todos"][0], json!({"text": "bare"}));
    }

    #[test]
    fn a_record_is_found_by_the_id_it_stores_or_by_its_shortened_form() {
        let long = "t".repeat(200);
        let short = crate::doc_codec::canonicalize_id(&long, crate::doc_codec::MAX_ID_CHARS);
        let tasks = |padded: &str, long: &str| {
            json!([
                {"id": " w ", "title": padded, "todos": [{"id": " td ", "text": padded}]},
                {"id": long, "title": padded},
            ])
        };
        let handle = AutomergeDocHandle::new_empty();
        handle
            .set_root_property("tasks".to_owned(), tasks("before", &long).to_string())
            .unwrap();

        // The screen holds the long id in its shortened form.
        handle
            .apply_tasks_diff_in_place(
                tasks("before", &short).to_string(),
                tasks("after", &short).to_string(),
            )
            .unwrap();

        let after: JsonValue =
            serde_json::from_str(&handle.get_property("tasks".to_owned()).unwrap()).unwrap();
        let mut expected = tasks("after", &long);
        expected[1]["id"] = json!(long);
        assert_eq!(after, expected);
    }

    fn only_task(handle: &AutomergeDocHandle) -> JsonValue {
        serde_json::from_str::<JsonValue>(&handle.get_property("tasks".to_owned()).unwrap()).unwrap()
            [0]
        .clone()
    }

    fn update(handle: &AutomergeDocHandle, patch: JsonValue) -> Result<String, String> {
        handle.update_task_in_place("t".to_owned(), patch.to_string(), None, NOW.to_owned())
    }

    #[test]
    fn a_field_update_sets_and_clears_the_weekly_plan() {
        let handle = AutomergeDocHandle::new_empty();
        handle
            .append_task(json!({"id": "t", "title": "T"}).to_string())
            .unwrap();

        update(&handle, json!({"weeklyPomodoroPlan": 7})).unwrap();
        assert_eq!(only_task(&handle)["weeklyPomodoroPlan"], 7);

        for bad in [json!(100), json!(-1), json!(1.5), json!("3")] {
            let error = update(&handle, json!({"weeklyPomodoroPlan": bad})).unwrap_err();
            assert!(error.starts_with("[INVALID_INPUT]"), "{error}");
        }
        assert_eq!(only_task(&handle)["weeklyPomodoroPlan"], 7);

        update(&handle, json!({"weeklyPomodoroPlan": null})).unwrap();
        assert!(only_task(&handle).get("weeklyPomodoroPlan").is_none());
    }

    #[test]
    fn a_pomodoro_counted_from_an_older_view_adds_to_what_the_doc_holds() {
        let task = |count: Option<i64>| {
            let mut task = json!({"id": "t", "title": "T"});
            if let Some(count) = count {
                task["completedPomodoros"] = json!(count);
            }
            json!([task]).to_string()
        };
        let cases = [
            // In the doc (synced from the desktop), on the screen, then saved.
            (Some(3), Some(0), Some(1), 4),
            (Some(2), None, Some(1), 3),
            (Some(5), Some(5), Some(2), 2),
            // Never below zero.
            (Some(1), Some(3), Some(0), 0),
        ];

        for (stored, shown, saved, expected) in cases {
            let handle = AutomergeDocHandle::new_empty();
            handle
                .set_root_property("tasks".to_owned(), task(stored))
                .unwrap();
            handle
                .apply_tasks_diff_in_place(task(shown), task(saved))
                .unwrap();
            assert_eq!(
                only_task(&handle)["completedPomodoros"],
                expected,
                "stored {stored:?}, shown {shown:?}, saved {saved:?}"
            );
        }
    }

    /// What a reorder does, said the slow and obvious way: keep the longest run
    /// already in order, then put every other wanted record, lowest wanted
    /// place first, before the first record that belongs after it.
    fn reordered_by_hand(doc: &[String], wanted: &[String]) -> Vec<String> {
        let place = |id: &String| wanted.iter().position(|w| w == id);
        let ranked: Vec<(usize, usize)> = doc
            .iter()
            .enumerate()
            .filter_map(|(at, id)| place(id).map(|rank| (at, rank)))
            .collect();
        if ranked.windows(2).all(|w| w[0].1 < w[1].1) {
            return doc.to_vec();
        }
        let mut length = vec![1; ranked.len()];
        let mut before = vec![None; ranked.len()];
        for i in 0..ranked.len() {
            for j in 0..i {
                if ranked[j].1 < ranked[i].1 && length[j] + 1 > length[i] {
                    length[i] = length[j] + 1;
                    before[i] = Some(j);
                }
            }
        }
        let longest = *length.iter().max().unwrap();
        let mut stays = HashSet::new();
        let mut step = length.iter().position(|&l| l == longest);
        while let Some(i) = step {
            stays.insert(ranked[i].0);
            step = before[i];
        }
        let mut moved: Vec<(usize, String)> = ranked
            .iter()
            .filter(|(at, _)| !stays.contains(at))
            .map(|&(at, rank)| (rank, doc[at].clone()))
            .collect();
        moved.sort_by_key(|(rank, _)| *rank);
        let mut result: Vec<String> = doc
            .iter()
            .enumerate()
            .filter(|(at, id)| place(id).is_none() || stays.contains(at))
            .map(|(_, id)| id.clone())
            .collect();
        for (rank, id) in moved {
            let at = result
                .iter()
                .position(|other| place(other).is_some_and(|r| r > rank))
                .unwrap_or(result.len());
            result.insert(at, id);
        }
        result
    }

    fn task_list(ids: &[String]) -> String {
        json!(ids
            .iter()
            .map(|id| json!({"id": id, "title": id}))
            .collect::<Vec<_>>())
        .to_string()
    }

    fn stored_ids(handle: &AutomergeDocHandle) -> Vec<String> {
        serde_json::from_str::<Vec<JsonValue>>(&handle.get_property("tasks".to_owned()).unwrap())
            .unwrap()
            .iter()
            .map(|task| task["id"].as_str().unwrap().to_owned())
            .collect()
    }

    #[test]
    fn a_reorder_moves_records_as_it_always_has() {
        let mut seed = 0x9E37_79B9_7F4A_7C15_u64;
        let mut random = move |below: usize| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed % below.max(1) as u64) as usize
        };
        let mut shuffled = |ids: &[String]| {
            let mut ids = ids.to_vec();
            for i in (1..ids.len()).rev() {
                ids.swap(i, random(i + 1));
            }
            ids
        };

        for case in 0..400 {
            let on_screen: Vec<String> = (0..2 + case % 9).map(|i| format!("s{i}")).collect();
            let mut in_doc = on_screen.clone();
            // Records another device added, and now and then a repeated id.
            in_doc.extend((0..case % 4).map(|i| format!("r{i}")));
            if case % 5 == 0 {
                in_doc.push(on_screen[0].clone());
            }
            let (in_doc, read, wanted) = (shuffled(&in_doc), shuffled(&on_screen), shuffled(&on_screen));
            if read == wanted {
                continue;
            }

            let handle = AutomergeDocHandle::new_empty();
            handle
                .set_root_property("tasks".to_owned(), task_list(&in_doc))
                .unwrap();
            handle
                .apply_tasks_diff_in_place(task_list(&read), task_list(&wanted))
                .unwrap();

            assert_eq!(
                stored_ids(&handle),
                reordered_by_hand(&in_doc, &wanted),
                "doc {in_doc:?}, wanted {wanted:?}"
            );
        }
    }

    #[test]
    fn a_shortened_id_does_not_take_the_place_of_a_record_stored_under_it() {
        let long = "x".repeat(200);
        let short = canonicalize_id(&long, MAX_ID_CHARS);
        let handle = AutomergeDocHandle::new_empty();
        handle
            .set_root_property("tasks".to_owned(), task_list(&[short.clone(), long.clone()]))
            .unwrap();

        handle
            .apply_tasks_diff_in_place(
                task_list(&[short.clone(), long.clone()]),
                task_list(&[long.clone(), short.clone()]),
            )
            .unwrap();

        assert_eq!(stored_ids(&handle), [long, short]);
    }

    #[test]
    fn five_thousand_tasks_can_be_turned_around_quickly() {
        let ids: Vec<String> = (0..5000).map(|i| format!("t{i}")).collect();
        let reversed: Vec<String> = ids.iter().rev().cloned().collect();
        let handle = AutomergeDocHandle::new_empty();
        handle
            .set_root_property("tasks".to_owned(), task_list(&ids))
            .unwrap();

        let started = std::time::Instant::now();
        handle
            .apply_tasks_diff_in_place(task_list(&ids), task_list(&reversed))
            .unwrap();
        let took = started.elapsed();

        assert_eq!(stored_ids(&handle), reversed);
        assert!(took.as_secs() < 30, "took {took:?}");
    }

    #[test]
    fn a_todo_moved_to_no_target_goes_to_the_end() {
        let handle = AutomergeDocHandle::new_empty();
        handle
            .append_task(
                json!({"id": "t", "title": "T", "todos": [
                    {"id": "a", "text": "a"},
                    {"id": "b", "text": "b"},
                    {"id": "c", "text": "c"},
                ]})
                .to_string(),
            )
            .unwrap();

        update(&handle, json!({"todoOps": {"reorder": {"movingId": "a", "targetId": null}}})).unwrap();

        let order: Vec<JsonValue> = only_task(&handle)["todos"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| t["id"].clone())
            .collect();
        assert_eq!(order, [json!("b"), json!("c"), json!("a")]);
    }

    #[test]
    fn todos_and_comments_diff_in_place_without_spurious_lists() {
        let base = AutomergeDocHandle::new_empty();
        base.set_root_property(
            "tasks".to_owned(),
            json!([
                {
                    "id": "t-parent",
                    "title": "Parent",
                    "estimatedPomodoros": 1,
                    "completedPomodoros": 0,
                    "isCompleted": false,
                    "todos": [
                        { "text": "Legacy todo", "completed": false },
                        { "id": "   ", "text": "Blank id todo", "completed": false },
                        { "id": "td-keyed", "text": "Keyed todo", "completed": false }
                    ],
                    "comments": [
                        { "text": "Legacy comment" },
                        { "id": "", "text": "Blank id comment" }
                    ]
                },
                {
                    "id": "t-no-children",
                    "title": "No child lists",
                    "estimatedPomodoros": 1,
                    "completedPomodoros": 0,
                    "isCompleted": false
                }
            ])
            .to_string(),
        )
        .unwrap();
        let base_bytes = base.save_full().unwrap();

        let mobile = AutomergeDocHandle::load_bytes(base_bytes.clone()).unwrap();
        let desktop = AutomergeDocHandle::load_bytes(base_bytes).unwrap();

        // 1. Edit todos and a comment that were written without ids, on mobile, WITHOUT
        //    changing the parent title (and leave t-no-children with empty todos/comments).
        let prev_json = mobile.get_property("tasks".to_owned()).unwrap();
        let mut next_arr: Vec<JsonValue> = serde_json::from_str(&prev_json).unwrap();
        next_arr[0]["todos"][0]["text"] = json!("Edited todo");
        next_arr[0]["todos"][0]["completed"] = json!(true);
        next_arr[0]["todos"][1]["text"] = json!("Blank id todo edited");
        next_arr[0]["todos"].as_array_mut().unwrap().push(json!({
            "id": "td-added",
            "text": "Added todo",
            "completed": false
        }));
        next_arr[0]["comments"][0]["text"] = json!("Edited comment");
        next_arr[0]["comments"].as_array_mut().unwrap().remove(1);
        next_arr[1]["title"] = json!("No child lists edited");
        next_arr[1]["todos"] = json!([]);
        next_arr[1]["comments"] = json!([]);

        assert!(
            mobile
                .apply_tasks_diff_in_place(prev_json, serde_json::to_string(&next_arr).unwrap())
                .unwrap(),
            "editing todos/comments must return true"
        );

        // Desktop concurrently toggles keyed todo & appends a keyed comment.
        desktop
            .update_task_in_place(
                "t-parent".to_owned(),
                json!({
                    "todoOps": { "toggleIds": ["td-keyed"] },
                    "commentOps": { "add": [{ "id": "cm-desktop", "text": "Desktop comment" }] }
                })
                .to_string(),
                None,
                NOW.to_owned(),
            )
            .unwrap();

        let merged = mobile
            .prepare_remote_merge(desktop.save_full().unwrap(), true)
            .unwrap();
        let out: JsonValue =
            serde_json::from_str(&merged.handle.get_property("tasks".to_owned()).unwrap()).unwrap();

        let todos = out[0]["todos"].as_array().unwrap();
        assert_eq!(todos.len(), 4);
        assert!(todos
            .iter()
            .any(|t| t["text"] == "Edited todo" && t["completed"] == true));
        assert!(todos.iter().any(|t| t["text"] == "Blank id todo edited"));
        assert!(todos.iter().any(|t| t["text"] == "Added todo"));
        assert!(todos
            .iter()
            .any(|t| t["id"] == "td-keyed" && t["completed"] == true));

        let comments = out[0]["comments"].as_array().unwrap();
        assert_eq!(comments.len(), 2);
        assert!(comments.iter().any(|c| c["text"] == "Edited comment"));
        assert!(comments
            .iter()
            .any(|c| c["id"] == "cm-desktop" && c["text"] == "Desktop comment"));
        assert!(!comments.iter().any(|c| c["text"] == "Blank id comment"));

        // Empty todos/comments on a task that omitted them must NOT create empty lists on disk.
        assert!(
            out[1].get("todos").is_none(),
            "must not materialize spurious empty todos list on disk"
        );
        assert!(
            out[1].get("comments").is_none(),
            "must not materialize spurious empty comments list on disk"
        );

        // 2. Editing a child todo ONLY (no parent title edit) must still return true & persist!
        let p2 = merged.handle.get_property("tasks".to_owned()).unwrap();
        let mut n2: Vec<JsonValue> = serde_json::from_str(&p2).unwrap();
        let idx = n2[0]["todos"]
            .as_array()
            .unwrap()
            .iter()
            .position(|t| t["text"] == "Edited todo")
            .unwrap();
        n2[0]["todos"][idx]["text"] = json!("Edited todo v2");
        assert!(merged
            .handle
            .apply_tasks_diff_in_place(p2, serde_json::to_string(&n2).unwrap())
            .unwrap());
        let out2: JsonValue =
            serde_json::from_str(&merged.handle.get_property("tasks".to_owned()).unwrap()).unwrap();
        assert!(out2[0]["todos"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["text"] == "Edited todo v2"));

        // 3. Keyed child add-wins when remote deleted the keyed todo before local edit.
        let p3 = merged.handle.get_property("tasks".to_owned()).unwrap();
        let mut n3: Vec<JsonValue> = serde_json::from_str(&p3).unwrap();
        merged
            .handle
            .update_task_in_place(
                "t-parent".to_owned(),
                json!({ "todoOps": { "removeIds": ["td-keyed"] } }).to_string(),
                None,
                NOW.to_owned(),
            )
            .unwrap();
        let k_idx = n3[0]["todos"]
            .as_array()
            .unwrap()
            .iter()
            .position(|t| t["id"] == "td-keyed")
            .unwrap();
        n3[0]["todos"][k_idx]["text"] = json!("Keyed todo revived");
        assert!(merged
            .handle
            .apply_tasks_diff_in_place(p3, serde_json::to_string(&n3).unwrap())
            .unwrap());
        let out3: JsonValue =
            serde_json::from_str(&merged.handle.get_property("tasks".to_owned()).unwrap()).unwrap();
        assert!(out3[0]["todos"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == "td-keyed" && t["text"] == "Keyed todo revived"));
    }

    #[test]
    fn mid_transaction_partial_mutations_rollback_atomically_and_noops_stay_clean() {
        let handle = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();

        // 1. Multi-field update_task_in_place writes title & bucket BEFORE missing keyResultId fails.
        assert_guard_rollback(
            &handle,
            || {
                handle
                    .update_task_in_place(
                        "task-1".to_owned(),
                        json!({
                            "title": "SHOULD ROLL BACK",
                            "bucket": "today",
                            "keyResultId": "kr-does-not-exist"
                        })
                        .to_string(),
                        None,
                        NOW.to_owned(),
                    )
                    .map(|_| ())
            },
            "NOT_FOUND",
        );

        // 2. Multi-field update_key_result_in_place writes title BEFORE invalid targetValue fails.
        assert_guard_rollback(
            &handle,
            || {
                handle
                    .update_key_result_in_place(
                        "kr-2".to_owned(),
                        json!({
                            "title": "SHOULD ROLL BACK",
                            "completionMode": "manual",
                            "targetValue": "not-a-number"
                        })
                        .to_string(),
                        NOW.to_owned(),
                    )
                    .map(|_| ())
            },
            "INVALID_INPUT",
        );

        // 3. Multi-item assign_task_key_results_in_place mutates "task-1" BEFORE "task-missing" fails.
        assert_guard_rollback(
            &handle,
            || {
                handle
                    .assign_task_key_results_in_place(
                        json!({
                            "task-1": "kr-2",
                            "task-missing": "kr-1"
                        })
                        .to_string(),
                        None,
                        true,
                        NOW.to_owned(),
                    )
                    .map(|_| ())
            },
            "NOT_FOUND",
        );

        // 4. Clean no-op checks: merge_review_draft_in_place(require_existing: true) on doc with no
        //    reviews list, and set_habit_tick_in_place(ticked: false) on habit with no ticks list.
        let empty = AutomergeDocHandle::new_empty();
        empty
            .add_habit(
                json!({
                    "id": "hab-no-ticks",
                    "name": "No ticks yet",
                    "status": "want_to_form",
                    "createdAt": NOW,
                    "updatedAt": NOW
                })
                .to_string(),
                true,
            )
            .unwrap();
        empty.commit_saved_heads().unwrap();

        let draft_res: JsonValue = serde_json::from_str(
            &empty
                .merge_review_draft_in_place(
                    json!({ "id": "d-1", "weekStartDate": "2026-08-17", "entries": [] }).to_string(),
                    None,
                    None,
                    None,
                    true,
                )
                .unwrap(),
        )
        .unwrap();
        assert_eq!(draft_res["deletedExternally"], true);
        assert_eq!(empty.get_property("reviews".to_owned()).unwrap(), "null");
        assert!(!empty.has_unsaved_changes().unwrap());

        assert!(!empty
            .set_habit_tick_in_place(
                "hab-no-ticks".to_owned(),
                "2026-08-01".to_owned(),
                false,
                NOW.to_owned(),
            )
            .unwrap());
        let hab_state: JsonValue =
            serde_json::from_str(&empty.get_property("habits".to_owned()).unwrap()).unwrap();
        assert!(
            hab_state[0].get("ticks").is_none(),
            "unticking a habit without a ticks list must not materialize an empty ticks array"
        );
        assert!(!empty.has_unsaved_changes().unwrap());
    }

}
