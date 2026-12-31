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
        let doc = Automerge::load(&bytes)
            .map_err(|e| err("LOAD_ERROR", format!("Failed to load Automerge binary: {e}")))?;
        let heads = doc.get_heads();
        Ok(Self::from_doc(doc, heads))
    }

    pub fn recover_chunks(bytes: Vec<u8>) -> Result<ChunkRecoveryOutput, String> {
        let res = recover_from_chunks(&bytes);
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

    /// Validates `remote_bytes` ONCE and produces a `MergeCandidate` (`adopted`,
    /// `merged`, or `folded`) without mutating `self`. Dart writes `.bak` /
    /// `.pre-fold.bak` and atomically renames `myokr-data.automerge` before
    /// swapping in `candidate.handle`.
    pub fn prepare_remote_merge(
        &self,
        remote_bytes: Vec<u8>,
        has_persisted_doc: bool,
    ) -> Result<MergeCandidate, String> {
        if remote_bytes.is_empty() {
            return Err(err("REMOTE_CORRUPT", "Remote Automerge binary is empty"));
        }
        let mut remote_doc = Automerge::load(&remote_bytes).map_err(|e| {
            err(
                "REMOTE_CORRUPT",
                format!("Remote Automerge file is corrupted or invalid: {e}"),
            )
        })?;

        let (mode, next_doc) = {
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
                let folded = fold_local_into_remote(&state.doc, &remote_doc)?;
                ("folded".to_owned(), folded)
            }
        };

        let full_snapshot = next_doc.save();
        let heads = next_doc.get_heads();
        Ok(MergeCandidate {
            mode,
            handle: Self::from_doc(next_doc, heads),
            full_snapshot,
        })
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
    use serde_json::json;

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

    #[test]
    fn guards_and_atomic_rollback_protect_doc_integrity() {
        let handle = AutomergeDocHandle::load_bytes(desktop_fixture()).unwrap();

        // 1. Deleting task with logged Pomodoro history is refused
        let e1 = handle
            .delete_task_in_place("task-1".to_owned(), true)
            .unwrap_err();
        assert!(e1.contains("TASK_HAS_HISTORY"));

        // 2. Writing currentValue on derived KR is refused
        let e2 = handle
            .update_key_result_in_place(
                "kr-1".to_owned(),
                json!({ "currentValue": 99 }).to_string(),
                NOW.to_owned(),
            )
            .unwrap_err();
        assert!(e2.contains("DERIVED_KR_READONLY"));

        // 3. Clearing non-empty Notes without allowClearNotes is refused
        let e3 = handle
            .update_task_in_place(
                "task-1".to_owned(),
                json!({ "notes": "" }).to_string(),
                None,
                NOW.to_owned(),
            )
            .unwrap_err();
        assert!(e3.contains("CLEAR_NOTES_GUARD"));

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
        let e4 = handle
            .delete_objective_in_place("obj-1".to_owned(), false, true, NOW.to_owned())
            .unwrap_err();
        assert!(e4.contains("OBJECTIVE_HAS_KRS"));

        // 6. Deleting current cycle is refused
        let e5 = handle
            .delete_cycle_in_place("cycle-2026-08".to_owned(), "2026-08-10".to_owned(), true)
            .unwrap_err();
        assert!(e5.contains("CYCLE_NOT_FUTURE"));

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
}
