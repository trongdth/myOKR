//! Rule-11 in-place Automerge mutation implementations for Habits, Weekly Reviews,
//! Settings, WalkthroughState, and Atomic Bulk Replace (Import/Clear).

use std::collections::{HashMap, HashSet};

use automerge::transaction::{Transactable, Transaction};
use automerge::{Automerge, ObjId, ObjType, ReadDoc, Value as AmValue, ROOT};
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::doc_codec::{
    assert_id_is_free, ensure_child_list, ensure_root_list, err, get_root_list, insert_json_elem,
    insert_text_elem, is_truthy_prop, is_unsafe_key, put_json_field, put_or_update_prose,
    put_text_lww, read_f64, read_i64, read_map_to_json, read_plain_id, read_plain_str,
    replace_json_elem, resolve_entity_in_list, run_tx, EntityKind,
};
use crate::legacy_ids::backfill_tx;
use crate::time_utils::{is_tick_in_cycle_month, parse_iso_date};

// ===== HABITS =====

pub fn add_habit(
    doc: &mut Automerge,
    habit_json: &str,
    refuse_used_id: bool,
) -> Result<bool, String> {
    let habit: JsonValue =
        serde_json::from_str(habit_json).map_err(|e| err("INVALID_INPUT", e))?;
    let habit_id = habit
        .as_object()
        .and_then(|m| m.get("id"))
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err("INVALID_INPUT", "Habit id must not be empty"))?
        .to_owned();

    let (_, changed) = run_tx(doc, "Add habit", |tx| {
        let list_id = ensure_root_list(tx, "habits")?;
        if refuse_used_id {
            assert_id_is_free(tx, &list_id, &habit_id, "Habit")?;
        }
        if resolve_entity_in_list(tx, &list_id, &habit_id, "Habit")?.is_none() {
            let at = tx.length(&list_id);
            insert_json_elem(tx, &list_id, at, &habit, EntityKind::Habit, 0)?;
        }
        Ok(())
    })?;
    Ok(changed)
}

pub fn set_habit_tick_in_place(
    doc: &mut Automerge,
    habit_id: &str,
    date_iso: &str,
    ticked: bool,
    now_iso: &str,
) -> Result<bool, String> {
    let msg = if ticked { "Tick habit" } else { "Untick habit" };
    let (_, changed) = run_tx(doc, msg, |tx| {
        let Some(habits_id) = get_root_list(tx, "habits") else {
            return Ok(());
        };
        let Some((_, h_obj, _)) = resolve_entity_in_list(tx, &habits_id, habit_id, "Habit")? else {
            return Ok(());
        };
        let ticks_id = if ticked {
            ensure_child_list(tx, &h_obj, "ticks")?
        } else {
            match tx.get(&h_obj, "ticks") {
                Ok(Some((AmValue::Object(ObjType::List), id))) => id,
                _ => return Ok(()),
            }
        };
        let mut modified = false;

        if ticked {
            let len = tx.length(&ticks_id);
            let mut exists = false;
            let mut existing_ticks = Vec::with_capacity(len);
            for i in 0..len {
                let s = read_plain_str(tx, &ticks_id, i).unwrap_or_default();
                if s == date_iso {
                    exists = true;
                }
                existing_ticks.push(s);
            }
            if !exists {
                let mut at = len;
                while at > 0 && existing_ticks[at - 1].as_str() > date_iso {
                    at -= 1;
                }
                insert_text_elem(tx, &ticks_id, at, date_iso)?;
                modified = true;
            }
        } else {
            let len = tx.length(&ticks_id);
            for i in (0..len).rev() {
                if read_plain_str(tx, &ticks_id, i).as_deref() == Some(date_iso) {
                    tx.delete(&ticks_id, i)
                        .map_err(|e| err("WRITE_ERROR", e))?;
                    modified = true;
                }
            }
        }

        if modified {
            put_text_lww(tx, &h_obj, "updatedAt", now_iso)?;
        }
        Ok(())
    })?;
    Ok(changed)
}

pub fn set_habit_status(
    doc: &mut Automerge,
    habit_id: &str,
    status: &str,
    now_iso: &str,
) -> Result<bool, String> {
    let (_, changed) = run_tx(doc, "Update habit status", |tx| {
        let Some(habits_id) = get_root_list(tx, "habits") else {
            return Ok(());
        };
        let Some((_, h_obj, _)) = resolve_entity_in_list(tx, &habits_id, habit_id, "Habit")? else {
            return Ok(());
        };
        if read_plain_str(tx, &h_obj, "status").as_deref() != Some(status) {
            put_text_lww(tx, &h_obj, "status", status)?;
            put_text_lww(tx, &h_obj, "updatedAt", now_iso)?;
        }
        Ok(())
    })?;
    Ok(changed)
}

pub fn update_habit_in_place(
    doc: &mut Automerge,
    habit_id: &str,
    name: Option<&str>,
    status: Option<&str>,
    now_iso: &str,
) -> Result<Option<String>, String> {
    let (result_opt, _) = run_tx(doc, "Update habit", |tx| {
        let Some(habits_id) = get_root_list(tx, "habits") else {
            return Ok(None);
        };
        let Some((_, h_obj, _)) = resolve_entity_in_list(tx, &habits_id, habit_id, "Habit")? else {
            return Ok(None);
        };
        let mut modified = false;
        if let Some(n) = name {
            if read_plain_str(tx, &h_obj, "name").as_deref() != Some(n) {
                put_or_update_prose(tx, &h_obj, "name", n)?;
                modified = true;
            }
        }
        if let Some(s) = status {
            if read_plain_str(tx, &h_obj, "status").as_deref() != Some(s) {
                put_text_lww(tx, &h_obj, "status", s)?;
                modified = true;
            }
        }
        if modified {
            put_text_lww(tx, &h_obj, "updatedAt", now_iso)?;
        }
        let val = read_map_to_json(tx, &h_obj)?;
        Ok(Some(val))
    })?;

    match result_opt {
        Some(v) => Ok(Some(
            serde_json::to_string(&v).map_err(|e| err("ENCODE_ERROR", e))?,
        )),
        None => Ok(None),
    }
}

/// Atomically deletes a habit and converts all linked `habit`-mode key results
/// to `manual` (`unit: "%"`, deleting `habitId`) while preserving each KR's
/// current cycle tick count (`<= today_iso`, strict date validated & deduped).
pub fn delete_habit_atomic(
    doc: &mut Automerge,
    habit_id: &str,
    today_iso: &str,
    now_iso: &str,
) -> Result<String, String> {
    parse_iso_date(today_iso)
        .ok_or_else(|| err("INVALID_INPUT", format!("Invalid todayISO: {today_iso}")))?;
    let (result_val, _) = run_tx(doc, "Delete habit", |tx| {
        let Some(habits_id) = get_root_list(tx, "habits") else {
            return Ok(json!({ "deleted": false, "convertedKrIds": [] }));
        };
        let Some((h_idx, h_obj, resolved_hid)) =
            resolve_entity_in_list(tx, &habits_id, habit_id, "Habit")?
        else {
            return Ok(json!({ "deleted": false, "convertedKrIds": [] }));
        };

        // Collect strictly valid, deduplicated ticks <= today_iso.
        let mut valid_ticks: HashSet<String> = HashSet::new();
        if let Ok(Some((AmValue::Object(ObjType::List), ticks_id))) = tx.get(&h_obj, "ticks") {
            for i in 0..tx.length(&ticks_id) {
                if let Some(t) = read_plain_str(tx, &ticks_id, i) {
                    if parse_iso_date(&t).is_some() && t.as_str() <= today_iso {
                        valid_ticks.insert(t);
                    }
                }
            }
        }

        // Build lookup maps: objectiveId -> cycleId, cycleId -> (month, year).
        let mut obj_to_cycle: HashMap<String, String> = HashMap::new();
        if let Some(objs_id) = get_root_list(tx, "objectives") {
            for i in 0..tx.length(&objs_id) {
                if let Ok(Some((AmValue::Object(ObjType::Map), o_obj))) = tx.get(&objs_id, i) {
                    let oid = read_plain_id(tx, &o_obj);
                    if let Some(cid) = read_plain_str(tx, &o_obj, "cycleId") {
                        if !oid.is_empty() && !cid.is_empty() {
                            obj_to_cycle.insert(oid, cid);
                        }
                    }
                }
            }
        }
        let mut cycle_ym: HashMap<String, (i32, i32)> = HashMap::new();
        if let Some(cycles_id) = get_root_list(tx, "cycles") {
            for i in 0..tx.length(&cycles_id) {
                if let Ok(Some((AmValue::Object(ObjType::Map), c_obj))) = tx.get(&cycles_id, i) {
                    let cid = read_plain_id(tx, &c_obj);
                    if let (Some(m), Some(y)) =
                        (read_i64(tx, &c_obj, "month"), read_i64(tx, &c_obj, "year"))
                    {
                        if !cid.is_empty() {
                            cycle_ym.insert(cid, (m as i32, y as i32));
                        }
                    }
                }
            }
        }

        let mut converted_kr_ids: Vec<String> = Vec::new();
        if let Some(krs_id) = get_root_list(tx, "keyResults") {
            for i in 0..tx.length(&krs_id) {
                if let Ok(Some((AmValue::Object(ObjType::Map), kr_obj))) = tx.get(&krs_id, i) {
                    if read_plain_str(tx, &kr_obj, "habitId").as_deref()
                        != Some(resolved_hid.as_str())
                    {
                        continue;
                    }
                    let preserved: i64 = read_plain_str(tx, &kr_obj, "objectiveId")
                        .and_then(|oid| obj_to_cycle.get(&oid))
                        .and_then(|cid| cycle_ym.get(cid))
                        .map(|&(month, year)| {
                            valid_ticks
                                .iter()
                                .filter(|t| is_tick_in_cycle_month(t, month, year))
                                .count() as i64
                        })
                        .unwrap_or(0);

                    put_text_lww(tx, &kr_obj, "completionMode", "manual")?;
                    put_text_lww(tx, &kr_obj, "unit", "%")?;
                    tx.put(&kr_obj, "currentValue", preserved)
                        .map_err(|e| err("WRITE_ERROR", e))?;
                    put_text_lww(tx, &kr_obj, "updatedAt", now_iso)?;
                    let _ = tx.delete(&kr_obj, "habitId");

                    let kid = read_plain_id(tx, &kr_obj);
                    if !kid.is_empty() {
                        converted_kr_ids.push(kid);
                    }
                }
            }
        }

        tx.delete(&habits_id, h_idx)
            .map_err(|e| err("WRITE_ERROR", e))?;
        Ok(json!({
            "deleted": true,
            "convertedKrIds": converted_kr_ids,
        }))
    })?;

    Ok(result_val.to_string())
}

// ===== WEEKLY REVIEWS =====

pub fn merge_review_draft_in_place(
    doc: &mut Automerge,
    draft_json: &str,
    dirty_entry_ids: Option<Vec<String>>,
    dirty_prompt_ids: Option<Vec<String>>,
    dirty_derived_entry_ids: Option<Vec<String>>,
    require_existing: bool,
) -> Result<String, String> {
    let draft: JsonMap<String, JsonValue> =
        serde_json::from_str(draft_json).map_err(|e| err("INVALID_INPUT", e))?;
    let week_start = draft
        .get("weekStartDate")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err("INVALID_INPUT", "draft.weekStartDate required"))?
        .to_owned();

    let dirty_entries: Option<HashSet<String>> =
        dirty_entry_ids.map(|v| v.into_iter().collect());
    let dirty_prompts: Option<HashSet<String>> =
        dirty_prompt_ids.map(|v| v.into_iter().collect());
    let dirty_derived: Option<HashSet<String>> =
        dirty_derived_entry_ids.map(|v| v.into_iter().collect());

    let (result_val, _) = run_tx(doc, "Save review draft in place", |tx| {
        let Some(reviews_id) = (if require_existing {
            get_root_list(tx, "reviews")
        } else {
            Some(ensure_root_list(tx, "reviews")?)
        }) else {
            return Ok(json!({ "review": null, "deletedExternally": true }));
        };
        let len = tx.length(&reviews_id);

        // Scan ALL reviews first to check if this week already has a completed review.
        let mut existing_idx: Option<(usize, ObjId)> = None;
        for i in 0..len {
            if let Ok(Some((AmValue::Object(ObjType::Map), r_obj))) = tx.get(&reviews_id, i) {
                if read_plain_str(tx, &r_obj, "weekStartDate").as_deref()
                    == Some(week_start.as_str())
                {
                    if is_truthy_prop(tx, &r_obj, "completedAt") {
                        return Ok(json!({ "review": null }));
                    }
                    if existing_idx.is_none() {
                        existing_idx = Some((i, r_obj));
                    }
                }
            }
        }

        let Some((idx, existing_obj)) = existing_idx else {
            if require_existing {
                return Ok(json!({ "review": null, "deletedExternally": true }));
            }
            let mut clean = JsonMap::new();
            for (k, v) in &draft {
                if !v.is_null() && !is_unsafe_key(k) {
                    clean.insert(k.clone(), v.clone());
                }
            }
            let draft_val = JsonValue::Object(clean);
            let at = tx.length(&reviews_id);
            insert_json_elem(tx, &reviews_id, at, &draft_val, EntityKind::Review, 0)?;
            return Ok(json!({ "review": draft_val }));
        };

        let existing_json = read_map_to_json(tx, &existing_obj)?;
        let Some(existing_map) = existing_json.as_object() else {
            let draft_val = JsonValue::Object(draft.clone());
            replace_json_elem(tx, &reviews_id, idx, &draft_val, EntityKind::Review, 0)?;
            return Ok(json!({ "review": draft_val }));
        };

        // Merge entries honoring the 3 dirty sets (`None` = overwrite all, `Some(empty)` = overwrite none).
        let mut existing_entries: HashMap<String, JsonValue> = HashMap::new();
        if let Some(JsonValue::Array(arr)) = existing_map.get("entries") {
            for e in arr {
                if let Some(kid) = e
                    .as_object()
                    .and_then(|m| m.get("keyResultId"))
                    .and_then(|v| v.as_str())
                {
                    existing_entries.insert(kid.to_owned(), e.clone());
                }
            }
        }

        let mut merged_entries: Vec<JsonValue> = Vec::new();
        if let Some(JsonValue::Array(arr)) = draft.get("entries") {
            for e in arr {
                let kid = e
                    .as_object()
                    .and_then(|m| m.get("keyResultId"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                let take_incoming = dirty_entries
                    .as_ref()
                    .map(|set| set.contains(kid))
                    .unwrap_or(true)
                    || !existing_entries.contains_key(kid);
                if take_incoming {
                    merged_entries.push(e.clone());
                } else if let Some(disk_entry) = existing_entries.get(kid) {
                    if dirty_derived
                        .as_ref()
                        .map(|set| set.contains(kid))
                        .unwrap_or(false)
                    {
                        let mut patched = disk_entry.clone();
                        if let (Some(pm), Some(em)) = (patched.as_object_mut(), e.as_object()) {
                            if let Some(v) = em.get("currentValue") {
                                pm.insert("currentValue".to_owned(), v.clone());
                            }
                            if let Some(v) = em.get("previousValue") {
                                pm.insert("previousValue".to_owned(), v.clone());
                            }
                        }
                        merged_entries.push(patched);
                    } else {
                        merged_entries.push(disk_entry.clone());
                    }
                }
            }
        }

        // Merge prompts honoring dirtyPromptIds (and preserving existing prompts when omitted).
        let mut existing_prompts: HashMap<String, JsonValue> = HashMap::new();
        if let Some(JsonValue::Array(arr)) = existing_map.get("prompts") {
            for p in arr {
                if let Some(pid) = p.as_object().and_then(|m| m.get("id")).and_then(|v| v.as_str()) {
                    existing_prompts.insert(pid.to_owned(), p.clone());
                }
            }
        }

        let merged_prompts: Option<Vec<JsonValue>> = match draft.get("prompts") {
            Some(JsonValue::Array(arr)) => {
                let mut out = Vec::new();
                for p in arr {
                    let pid = p.as_object().and_then(|m| m.get("id")).and_then(|v| v.as_str()).unwrap_or("");
                    let take_incoming = dirty_prompts
                        .as_ref()
                        .map(|set| set.contains(pid))
                        .unwrap_or(true)
                        || !existing_prompts.contains_key(pid);
                    if take_incoming {
                        out.push(p.clone());
                    } else if let Some(disk_p) = existing_prompts.get(pid) {
                        out.push(disk_p.clone());
                    }
                }
                Some(out)
            }
            _ => existing_map
                .get("prompts")
                .and_then(|v| v.as_array())
                .cloned(),
        };

        let mut merged = existing_map.clone();
        for (k, v) in &draft {
            if !v.is_null() {
                merged.insert(k.clone(), v.clone());
            }
        }
        if let Some(existing_id) = existing_map
            .get("id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            merged.insert("id".to_owned(), json!(existing_id));
        }
        merged.insert("entries".to_owned(), JsonValue::Array(merged_entries));
        if let Some(ps) = merged_prompts {
            merged.insert("prompts".to_owned(), JsonValue::Array(ps));
        }

        // Apply ONLY changed fields in-place so untouched prose/entries/prompts
        // keep their Automerge ObjIds and no-op autosaves produce zero CRDT churn.
        for (k, v) in &merged {
            if existing_map.get(k) == Some(v) {
                continue;
            }
            if k == "entries" {
                if let Some(arr) = v.as_array() {
                    update_review_entries_in_place(tx, &existing_obj, arr)?;
                    continue;
                }
            }
            if k == "prompts" {
                if let Some(arr) = v.as_array() {
                    update_review_prompts_in_place(tx, &existing_obj, arr)?;
                    continue;
                }
            }
            put_json_field(tx, &existing_obj, k, v, EntityKind::Review, 0)?;
        }
        Ok(json!({ "review": JsonValue::Object(merged) }))
    })?;

    Ok(result_val.to_string())
}

/// Rule-11 in-place updater for `review.entries[]` keyed by `keyResultId`.
/// Preserves existing entry `ObjId`s and `ObjType::Text` `note` prose history.
fn update_review_entries_in_place(
    tx: &mut Transaction<'_>,
    review_obj: &ObjId,
    incoming_entries: &[JsonValue],
) -> Result<(), String> {
    let entries_id = ensure_child_list(tx, review_obj, "entries")?;
    let mut incoming_by_kr: HashMap<String, &JsonMap<String, JsonValue>> = HashMap::new();
    for item in incoming_entries {
        if let Some(m) = item.as_object() {
            if let Some(kid) = m
                .get("keyResultId")
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
            {
                incoming_by_kr.insert(kid.to_owned(), m);
            }
        }
    }

    // Delete entries removed from incoming list (back to front).
    let mut existing_kr_objs: HashMap<String, ObjId> = HashMap::new();
    let len = tx.length(&entries_id);
    for i in (0..len).rev() {
        if let Ok(Some((AmValue::Object(ObjType::Map), e_obj))) = tx.get(&entries_id, i) {
            let kid = read_plain_str(tx, &e_obj, "keyResultId").unwrap_or_default();
            if !kid.is_empty() && !incoming_by_kr.contains_key(&kid) {
                tx.delete(&entries_id, i)
                    .map_err(|e| err("WRITE_ERROR", e))?;
            } else if !kid.is_empty() {
                existing_kr_objs.insert(kid, e_obj);
            }
        }
    }

    // Update existing entries field-by-field (0-op when unchanged) and append new ones.
    for item in incoming_entries {
        let Some(m) = item.as_object() else { continue };
        let kid = m
            .get("keyResultId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        if let Some(e_obj) = existing_kr_objs.get(kid) {
            let current = read_map_to_json(tx, e_obj)?;
            let cur_map = current.as_object();
            for (k, v) in m {
                if v.is_null() || is_unsafe_key(k) {
                    continue;
                }
                if cur_map.and_then(|cm| cm.get(k)) == Some(v) {
                    continue;
                }
                put_json_field(tx, e_obj, k, v, EntityKind::ReviewEntry, 0)?;
            }
            if let Some(cm) = cur_map {
                if cm.contains_key("note") && (!m.contains_key("note") || m.get("note") == Some(&JsonValue::Null)) {
                    let _ = tx.delete(e_obj, "note");
                }
            }
        } else {
            let mut clean = JsonMap::new();
            for (k, v) in m {
                if !v.is_null() && !is_unsafe_key(k) {
                    clean.insert(k.clone(), v.clone());
                }
            }
            let at = tx.length(&entries_id);
            insert_json_elem(
                tx,
                &entries_id,
                at,
                &JsonValue::Object(clean),
                EntityKind::ReviewEntry,
                0,
            )?;
        }
    }
    Ok(())
}

/// Rule-11 in-place updater for `review.prompts[]` keyed by `id`.
/// Preserves existing prompt `ObjId`s and `ObjType::Text` `text`/`answer` history.
fn update_review_prompts_in_place(
    tx: &mut Transaction<'_>,
    review_obj: &ObjId,
    incoming_prompts: &[JsonValue],
) -> Result<(), String> {
    let prompts_id = ensure_child_list(tx, review_obj, "prompts")?;
    let mut incoming_by_id: HashMap<String, &JsonMap<String, JsonValue>> = HashMap::new();
    for item in incoming_prompts {
        if let Some(m) = item.as_object() {
            if let Some(pid) = m.get("id").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) {
                incoming_by_id.insert(pid.to_owned(), m);
            }
        }
    }

    let mut existing_prompt_objs: HashMap<String, ObjId> = HashMap::new();
    let len = tx.length(&prompts_id);
    for i in (0..len).rev() {
        if let Ok(Some((AmValue::Object(ObjType::Map), p_obj))) = tx.get(&prompts_id, i) {
            let pid = read_plain_id(tx, &p_obj);
            if !pid.is_empty() && !incoming_by_id.contains_key(&pid) {
                tx.delete(&prompts_id, i)
                    .map_err(|e| err("WRITE_ERROR", e))?;
            } else if !pid.is_empty() {
                existing_prompt_objs.insert(pid, p_obj);
            }
        }
    }

    for item in incoming_prompts {
        let Some(m) = item.as_object() else { continue };
        let pid = m.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if let Some(p_obj) = existing_prompt_objs.get(pid) {
            let current = read_map_to_json(tx, p_obj)?;
            let cur_map = current.as_object();
            for (k, v) in m {
                if v.is_null() || is_unsafe_key(k) {
                    continue;
                }
                if cur_map.and_then(|cm| cm.get(k)) == Some(v) {
                    continue;
                }
                put_json_field(tx, p_obj, k, v, EntityKind::ReviewPrompt, 0)?;
            }
        } else {
            let mut clean = JsonMap::new();
            for (k, v) in m {
                if !v.is_null() && !is_unsafe_key(k) {
                    clean.insert(k.clone(), v.clone());
                }
            }
            let at = tx.length(&prompts_id);
            insert_json_elem(
                tx,
                &prompts_id,
                at,
                &JsonValue::Object(clean),
                EntityKind::ReviewPrompt,
                0,
            )?;
        }
    }
    Ok(())
}

/// Upserts a completed review in-place (merging only non-null incoming fields over
/// any existing review so Desktop `prompts[]` and non-null `reflection` survive),
/// guarantees `completedAt` is stamped, and syncs key results in the same transaction.
pub fn save_completed_review_atomic(
    doc: &mut Automerge,
    review_json: &str,
    now_iso: &str,
) -> Result<bool, String> {
    let incoming: JsonMap<String, JsonValue> =
        serde_json::from_str(review_json).map_err(|e| err("INVALID_INPUT", e))?;
    let incoming_id = incoming
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let week_start = incoming
        .get("weekStartDate")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();

    let (_, changed) = run_tx(doc, "Save completed review", |tx| {
        let reviews_id = ensure_root_list(tx, "reviews")?;
        let mut by_id: Option<ObjId> = None;
        let mut by_week_completed: Option<ObjId> = None;
        let mut by_week_draft: Option<ObjId> = None;

        for i in 0..tx.length(&reviews_id) {
            if let Ok(Some((AmValue::Object(ObjType::Map), r_obj))) = tx.get(&reviews_id, i) {
                let rid = read_plain_id(tx, &r_obj);
                let rw = read_plain_str(tx, &r_obj, "weekStartDate").unwrap_or_default();
                if !incoming_id.is_empty() && rid == incoming_id {
                    by_id = Some(r_obj);
                    break;
                }
                if !week_start.is_empty() && rw == week_start {
                    if is_truthy_prop(tx, &r_obj, "completedAt") {
                        by_week_completed.get_or_insert(r_obj);
                    } else {
                        by_week_draft.get_or_insert(r_obj);
                    }
                }
            }
        }
        let found_obj = by_id.or(by_week_completed).or(by_week_draft);

        if let Some(r_obj) = found_obj {
            // Merge non-null fields in-place so unowned fields (e.g. Desktop `prompts[]`,
            // stored `reflection` when mobile emits `reflection: null`) stay intact.
            let existing_id = read_plain_id(tx, &r_obj);
            for (k, v) in &incoming {
                if v.is_null() || is_unsafe_key(k) {
                    continue;
                }
                if k == "id"
                    && v.as_str().map(|s| s.trim().is_empty()).unwrap_or(true)
                    && !existing_id.is_empty()
                {
                    continue;
                }
                if k == "entries" {
                    if let Some(arr) = v.as_array() {
                        update_review_entries_in_place(tx, &r_obj, arr)?;
                        continue;
                    }
                }
                if k == "prompts" {
                    if let Some(arr) = v.as_array() {
                        update_review_prompts_in_place(tx, &r_obj, arr)?;
                        continue;
                    }
                }
                put_json_field(tx, &r_obj, k, v, EntityKind::Review, 0)?;
            }
            if !is_truthy_prop(tx, &r_obj, "completedAt") {
                put_text_lww(tx, &r_obj, "completedAt", now_iso)?;
            }
        } else {
            let mut clean = JsonMap::new();
            for (k, v) in &incoming {
                if !v.is_null() && !is_unsafe_key(k) {
                    clean.insert(k.clone(), v.clone());
                }
            }
            if clean
                .get("id")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().is_empty())
                .unwrap_or(true)
            {
                clean.insert("id".to_owned(), json!(format!("rev_{now_iso}")));
            }
            if clean
                .get("completedAt")
                .and_then(|v| v.as_str())
                .map(|s| s.trim().is_empty())
                .unwrap_or(true)
            {
                clean.insert("completedAt".to_owned(), json!(now_iso));
            }
            let at = tx.length(&reviews_id);
            insert_json_elem(
                tx,
                &reviews_id,
                at,
                &JsonValue::Object(clean),
                EntityKind::Review,
                0,
            )?;
        }

        sync_krs_from_reviews_in_tx(tx, now_iso)?;
        Ok(())
    })?;

    Ok(changed)
}

pub fn reopen_review_in_place(doc: &mut Automerge, week_start: &str) -> Result<bool, String> {
    let (_, changed) = run_tx(doc, "Reopen review", |tx| {
        let Some(reviews_id) = get_root_list(tx, "reviews") else {
            return Ok(());
        };
        for i in 0..tx.length(&reviews_id) {
            if let Ok(Some((AmValue::Object(ObjType::Map), r_obj))) = tx.get(&reviews_id, i) {
                if read_plain_str(tx, &r_obj, "weekStartDate").as_deref() == Some(week_start)
                    && is_truthy_prop(tx, &r_obj, "completedAt")
                {
                    let _ = tx.delete(&r_obj, "completedAt");
                }
            }
        }
        Ok(())
    })?;
    Ok(changed)
}

pub fn delete_review_draft_in_place(
    doc: &mut Automerge,
    week_start: &str,
) -> Result<String, String> {
    let (review_id, _) = run_tx(doc, "Delete weekly review draft", |tx| {
        let reviews_id = get_root_list(tx, "reviews").ok_or_else(|| {
            err(
                "NOT_FOUND",
                format!("No draft review found for week \"{week_start}\"."),
            )
        })?;
        for i in 0..tx.length(&reviews_id) {
            if let Ok(Some((AmValue::Object(ObjType::Map), r_obj))) = tx.get(&reviews_id, i) {
                if read_plain_str(tx, &r_obj, "weekStartDate").as_deref() == Some(week_start) {
                    if is_truthy_prop(tx, &r_obj, "completedAt") {
                        return Err(err(
                            "REVIEW_COMPLETED",
                            format!("Cannot delete completed weekly review for \"{week_start}\"."),
                        ));
                    }
                    let rid = read_plain_id(tx, &r_obj);
                    tx.delete(&reviews_id, i)
                        .map_err(|e| err("WRITE_ERROR", e))?;
                    return Ok(rid);
                }
            }
        }
        Err(err(
            "NOT_FOUND",
            format!("No draft review found for week \"{week_start}\"."),
        ))
    })?;

    Ok(json!({ "deleted": true, "weekStart": week_start, "reviewId": review_id }).to_string())
}

pub fn delete_review_by_id_in_place(
    doc: &mut Automerge,
    review_id: &str,
    now_iso: &str,
) -> Result<bool, String> {
    let (_, changed) = run_tx(doc, "Delete review", |tx| {
        let Some(reviews_id) = get_root_list(tx, "reviews") else {
            return Ok(());
        };
        if let Some((idx, _, _)) = resolve_entity_in_list(tx, &reviews_id, review_id, "Review")? {
            tx.delete(&reviews_id, idx)
                .map_err(|e| err("WRITE_ERROR", e))?;
            sync_krs_from_reviews_in_tx(tx, now_iso)?;
        }
        Ok(())
    })?;
    Ok(changed)
}

pub fn apply_review_repairs_in_place(
    doc: &mut Automerge,
    repaired_reviews_json: &str,
    now_iso: &str,
) -> Result<bool, String> {
    let repaired: Vec<JsonValue> =
        serde_json::from_str(repaired_reviews_json).map_err(|e| err("INVALID_INPUT", e))?;
    if repaired.is_empty() {
        return Ok(false);
    }

    let (_, changed) = run_tx(doc, "Repair completed reviews", |tx| {
        let Some(reviews_id) = get_root_list(tx, "reviews") else {
            return Ok(());
        };
        for rep in &repaired {
            let Some(rep_map) = rep.as_object() else { continue };
            let rep_id = rep_map
                .get("id")
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty());
            let Some(week) = rep_map.get("weekStartDate").and_then(|v| v.as_str()) else {
                continue;
            };
            let mut target_obj: Option<ObjId> = None;
            for i in 0..tx.length(&reviews_id) {
                if let Ok(Some((AmValue::Object(ObjType::Map), r_obj))) = tx.get(&reviews_id, i) {
                    if !is_truthy_prop(tx, &r_obj, "completedAt") {
                        continue;
                    }
                    if let Some(id) = rep_id {
                        if read_plain_id(tx, &r_obj) == id {
                            target_obj = Some(r_obj);
                            break;
                        }
                    }
                    if target_obj.is_none()
                        && read_plain_str(tx, &r_obj, "weekStartDate").as_deref() == Some(week)
                    {
                        target_obj = Some(r_obj);
                    }
                }
            }
            if let Some(r_obj) = target_obj {
                if let Some(entries_arr) = rep_map.get("entries").and_then(|v| v.as_array()) {
                    update_review_entries_in_place(tx, &r_obj, entries_arr)?;
                }
            }
        }
        sync_krs_from_reviews_in_tx(tx, now_iso)?;
        Ok(())
    })?;
    Ok(changed)
}

pub fn sync_key_results_from_reviews_in_place(
    doc: &mut Automerge,
    now_iso: &str,
) -> Result<String, String> {
    let (updated_ids, _) = run_tx(doc, "Sync key results from reviews", |tx| {
        sync_krs_from_reviews_in_tx(tx, now_iso)
    })?;
    Ok(json!({ "updatedKeyResultIds": updated_ids }).to_string())
}

/// Updates each KR's `currentValue` and `confidence` from the latest completed
/// weekly review ONLY when the stored value/confidence actually differs (zero
/// CRDT churn on cold start / fresh install!).
fn sync_krs_from_reviews_in_tx(
    tx: &mut Transaction<'_>,
    now_iso: &str,
) -> Result<Vec<String>, String> {
    let Some(reviews_id) = get_root_list(tx, "reviews") else {
        return Ok(Vec::new());
    };
    let Some(krs_id) = get_root_list(tx, "keyResults") else {
        return Ok(Vec::new());
    };

    // Collect completed reviews sorted newest weekStartDate first.
    let mut completed: Vec<(String, Vec<(String, JsonValue, String)>)> = Vec::new();
    for i in 0..tx.length(&reviews_id) {
        if let Ok(Some((AmValue::Object(ObjType::Map), r_obj))) = tx.get(&reviews_id, i) {
            if !is_truthy_prop(tx, &r_obj, "completedAt") {
                continue;
            }
            let week = read_plain_str(tx, &r_obj, "weekStartDate").unwrap_or_default();
            let mut entries = Vec::new();
            if let Ok(Some((AmValue::Object(ObjType::List), e_list))) = tx.get(&r_obj, "entries") {
                for j in 0..tx.length(&e_list) {
                    if let Ok(Some((AmValue::Object(ObjType::Map), e_obj))) = tx.get(&e_list, j) {
                        if let Some(kid) = read_plain_str(tx, &e_obj, "keyResultId") {
                            let val_f = read_f64(tx, &e_obj, "currentValue").unwrap_or(0.0);
                            let val_json = crate::doc_codec::canonical_json_number_from_f64(val_f)
                                .map(JsonValue::Number)
                                .unwrap_or_else(|| json!(0));
                            let conf = read_plain_str(tx, &e_obj, "confidence")
                                .unwrap_or_else(|| "not_set".to_owned());
                            entries.push((kid, val_json, conf));
                        }
                    }
                }
            }
            completed.push((week, entries));
        }
    }
    if completed.is_empty() {
        return Ok(Vec::new());
    }
    completed.sort_by(|a, b| b.0.cmp(&a.0));

    let mut latest_by_kr: HashMap<String, (JsonValue, String)> = HashMap::new();
    for (_, entries) in completed {
        for (kid, val, conf) in entries {
            latest_by_kr.entry(kid).or_insert((val, conf));
        }
    }

    let mut updated_ids = Vec::new();
    for i in 0..tx.length(&krs_id) {
        if let Ok(Some((AmValue::Object(ObjType::Map), kr_obj))) = tx.get(&krs_id, i) {
            let kr_id = read_plain_id(tx, &kr_obj);
            if kr_id.is_empty() {
                continue;
            }
            let Some((new_val, new_conf)) = latest_by_kr.get(&kr_id) else {
                continue;
            };
            let cur_val = read_f64(tx, &kr_obj, "currentValue").unwrap_or(0.0);
            let new_val_f = new_val.as_f64().unwrap_or(0.0);
            let cur_conf = read_plain_str(tx, &kr_obj, "confidence")
                .unwrap_or_else(|| "not_set".to_owned());

            if (cur_val - new_val_f).abs() > 1e-12 || cur_conf != *new_conf {
                put_json_field(tx, &kr_obj, "currentValue", new_val, EntityKind::KeyResult, 0)?;
                put_text_lww(tx, &kr_obj, "confidence", new_conf)?;
                put_text_lww(tx, &kr_obj, "updatedAt", now_iso)?;
                updated_ids.push(kr_id);
            }
        }
    }
    Ok(updated_ids)
}

// ===== SETTINGS, WALKTHROUGH & BULK REPLACE =====

pub fn patch_settings_fields(doc: &mut Automerge, patch_json: &str) -> Result<bool, String> {
    let patch: JsonMap<String, JsonValue> =
        serde_json::from_str(patch_json).map_err(|e| err("INVALID_INPUT", e))?;
    if patch.is_empty() {
        return Ok(false);
    }

    let (_, changed) = run_tx(doc, "Patch settings", |tx| {
        let settings_id = match tx.get(ROOT, "settings") {
            Ok(Some((AmValue::Object(ObjType::Map), id))) => id,
            _ => tx
                .put_object(ROOT, "settings", ObjType::Map)
                .map_err(|e| err("WRITE_ERROR", e))?,
        };
        for (k, v) in &patch {
            if is_unsafe_key(k) {
                continue;
            }
            if v.is_null() {
                let _ = tx.delete(&settings_id, k.as_str());
            } else {
                put_json_field(tx, &settings_id, k, v, EntityKind::Settings, 0)?;
            }
        }
        Ok(())
    })?;
    Ok(changed)
}

pub fn set_walkthrough_state(doc: &mut Automerge, state: &str) -> Result<bool, String> {
    let (_, changed) = run_tx(doc, "Update walkthroughState", |tx| {
        if read_plain_str(tx, &ROOT, "walkthroughState").as_deref() == Some(state) {
            return Ok(());
        }
        put_text_lww(tx, &ROOT, "walkthroughState", state)
    })?;
    Ok(changed)
}

const SYNCED_LIST_KEYS: &[&str] = &[
    "cycles",
    "objectives",
    "keyResults",
    "reviews",
    "habits",
    "tasks",
    "history",
];

/// Replaces up to all 9 synced root keys inside ONE transaction on the existing
/// doc so Clear/Import keeps shared Dropbox history (never triggering a resurrecting
/// foreign fold), while ALWAYS preserving `timerState` (ADR-0002) and unknown future keys.
pub fn replace_all_data_atomic(
    doc: &mut Automerge,
    payload_json: &str,
    clear_missing: bool,
) -> Result<bool, String> {
    let payload: JsonMap<String, JsonValue> =
        serde_json::from_str(payload_json).map_err(|e| err("INVALID_INPUT", e))?;

    // Validate types upfront before entering transaction.
    for &key in SYNCED_LIST_KEYS {
        if let Some(v) = payload.get(key) {
            if !v.is_array() {
                return Err(err("INVALID_INPUT", format!("'{key}' must be an array")));
            }
        }
    }
    if let Some(v) = payload.get("settings") {
        if !v.is_object() && !v.is_null() {
            return Err(err(
                "INVALID_INPUT",
                "'settings' must be an object or null",
            ));
        }
    }
    if let Some(v) = payload.get("walkthroughState") {
        if !v.is_string() {
            return Err(err("INVALID_INPUT", "'walkthroughState' must be a string"));
        }
    }

    let (_, changed) = run_tx(doc, "Replace all synced data", |tx| {
        for &key in SYNCED_LIST_KEYS {
            if let Some(val) = payload.get(key) {
                put_json_field(tx, &ROOT, key, val, EntityKind::Root, 0)?;
            } else if clear_missing {
                put_json_field(tx, &ROOT, key, &json!([]), EntityKind::Root, 0)?;
            }
        }

        if let Some(settings_val) = payload.get("settings") {
            put_json_field(tx, &ROOT, "settings", settings_val, EntityKind::Root, 0)?;
        } else if clear_missing {
            tx.put(ROOT, "settings", ())
                .map_err(|e| err("WRITE_ERROR", e))?;
        }

        if let Some(wt_val) = payload.get("walkthroughState") {
            if let Some(s) = wt_val.as_str() {
                put_text_lww(tx, &ROOT, "walkthroughState", s)?;
            }
        } else if clear_missing {
            put_text_lww(tx, &ROOT, "walkthroughState", "not_seen")?;
        }

        backfill_tx(tx)
    })?;
    Ok(changed)
}
