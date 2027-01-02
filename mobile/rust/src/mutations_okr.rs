//! Rule-11 in-place Automerge mutation implementations for Cycles, Objectives, and Key Results.

use std::collections::{HashMap, HashSet};

use automerge::transaction::Transactable;
use automerge::{Automerge, ObjType, ReadDoc, Value as AmValue};
use serde_json::{json, Map as JsonMap, Value as JsonValue};

use crate::doc_codec::{
    assert_id_is_free, completion_mode_unit, ensure_root_list, err, get_root_list,
    insert_json_elem, json_as_i64, json_is_finite_number, month_name, objective_cycle_ids,
    pick_month_cycle, put_json_field, put_or_update_prose, put_text_lww, read_i64,
    read_map_to_json, read_plain_id, read_plain_str, resolve_entity_in_list, run_tx,
    validate_month, EntityKind,
};
use crate::time_utils::{parse_iso_date, today_cycle_month};

pub fn ensure_cycles_exist(doc: &mut Automerge, defaults_json: &str) -> Result<bool, String> {
    let defaults: Vec<JsonValue> =
        serde_json::from_str(defaults_json).map_err(|e| err("INVALID_INPUT", e))?;
    let (_, changed) = run_tx(doc, "Ensure cycles", |tx| {
        if let Some(existing) = get_root_list(tx, "cycles") {
            if tx.length(&existing) > 0 {
                return Ok(());
            }
        }
        let list_id = ensure_root_list(tx, "cycles")?;
        for (i, c) in defaults.iter().enumerate() {
            insert_json_elem(tx, &list_id, i, c, EntityKind::Cycle, 0)?;
        }
        Ok(())
    })?;
    Ok(changed)
}

pub fn ensure_cycle_for_month(
    doc: &mut Automerge,
    month: i32,
    year: i32,
    requested_id: Option<&str>,
    now_iso: &str,
) -> Result<String, String> {
    let month = validate_month(month)?;
    let req_id_trimmed = match requested_id {
        Some(raw) => {
            let t = raw.trim();
            if t.is_empty() {
                return Err(err("INVALID_INPUT", "Cycle ID must not be empty."));
            }
            Some(t.to_owned())
        }
        None => None,
    };

    let (result_val, _) = run_tx(doc, "Ensure cycle for month", |tx| {
        let existing = pick_month_cycle(tx, month, year);
        if let Some(ref rid) = req_id_trimmed {
            if let Some(cycles_id) = get_root_list(tx, "cycles") {
                if let Some((_, _, colliding)) =
                    resolve_entity_in_list(tx, &cycles_id, rid, "Cycle")?
                {
                    if existing.as_ref().map(|c| c.id.as_str()) != Some(colliding.as_str()) {
                        return Err(err("CONFLICT", format!("Cycle ID already exists: {rid}")));
                    }
                }
            }
        }

        if let Some(found) = existing {
            let cycle_json = read_map_to_json(tx, &found.obj_id)?;
            return Ok(json!({ "cycle": cycle_json, "created": false }));
        }

        let new_id = req_id_trimmed.unwrap_or_else(|| format!("cycle_{year}_{month}_{now_iso}"));
        let cycle = json!({
            "id": new_id,
            "name": month_name(month, year),
            "month": month,
            "year": year,
            "isActive": false,
            "createdAt": now_iso,
        });
        let list_id = ensure_root_list(tx, "cycles")?;
        let at = tx.length(&list_id);
        insert_json_elem(tx, &list_id, at, &cycle, EntityKind::Cycle, 0)?;
        Ok(json!({ "cycle": cycle, "created": true }))
    })?;

    Ok(result_val.to_string())
}

pub fn create_goal_atomic(
    doc: &mut Automerge,
    input_json: &str,
    now_iso: &str,
) -> Result<String, String> {
    let input: JsonMap<String, JsonValue> =
        serde_json::from_str(input_json).map_err(|e| err("INVALID_INPUT", e))?;
    let obj_id = input
        .get("objectiveId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err("INVALID_INPUT", "objectiveId is required"))?
        .to_owned();
    let kr_id = input
        .get("keyResultId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err("INVALID_INPUT", "keyResultId is required"))?
        .to_owned();
    let habit_id = input
        .get("habitId")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned);

    let obj_in = input
        .get("objective")
        .and_then(|v| v.as_object())
        .ok_or_else(|| err("INVALID_INPUT", "objective object is required"))?;
    let kr_in = input
        .get("keyResult")
        .and_then(|v| v.as_object())
        .ok_or_else(|| err("INVALID_INPUT", "keyResult object is required"))?;

    let (result_val, _) = run_tx(doc, "Create goal", |tx| {
        let existing_obj = match get_root_list(tx, "objectives") {
            Some(l) => resolve_entity_in_list(tx, &l, &obj_id, "Objective")?,
            None => None,
        };
        let existing_kr = match get_root_list(tx, "keyResults") {
            Some(l) => resolve_entity_in_list(tx, &l, &kr_id, "Key result")?,
            None => None,
        };

        let (cycle_json, cycle_id, cycle_created) = if let Some((_, o_obj, _)) = &existing_obj {
            let cid = read_plain_str(tx, o_obj, "cycleId").unwrap_or_default();
            let c_list = get_root_list(tx, "cycles")
                .ok_or_else(|| err("NOT_FOUND", format!("Cycle not found: {cid}")))?;
            let (_, c_obj, resolved_cid) = resolve_entity_in_list(tx, &c_list, &cid, "Cycle")?
                .ok_or_else(|| err("NOT_FOUND", format!("Cycle not found: {cid}")))?;
            (read_map_to_json(tx, &c_obj)?, resolved_cid, false)
        } else if let Some(target_cid) = input.get("cycleId").and_then(|v| v.as_str()) {
            let c_list = get_root_list(tx, "cycles")
                .ok_or_else(|| err("NOT_FOUND", format!("Cycle not found: {target_cid}")))?;
            let (_, c_obj, resolved_cid) =
                resolve_entity_in_list(tx, &c_list, target_cid, "Cycle")?
                    .ok_or_else(|| err("NOT_FOUND", format!("Cycle not found: {target_cid}")))?;
            (read_map_to_json(tx, &c_obj)?, resolved_cid, false)
        } else {
            let month_raw = input
                .get("month")
                .and_then(json_as_i64)
                .ok_or_else(|| err("INVALID_INPUT", "cycleId or (month, year) required"))?
                as i32;
            let month = validate_month(month_raw)?;
            let year = input
                .get("year")
                .and_then(json_as_i64)
                .ok_or_else(|| err("INVALID_INPUT", "cycleId or (month, year) required"))?
                as i32;
            if let Some(found) = pick_month_cycle(tx, month, year) {
                (read_map_to_json(tx, &found.obj_id)?, found.id, false)
            } else {
                let cid = input
                    .get("newCycleId")
                    .and_then(|v| v.as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .unwrap_or_else(|| format!("cycle_{year}_{month}_{now_iso}"));
                let c_list = ensure_root_list(tx, "cycles")?;
                assert_id_is_free(tx, &c_list, &cid, "Cycle")?;
                let c_json = json!({
                    "id": cid,
                    "name": month_name(month, year),
                    "month": month,
                    "year": year,
                    "isActive": false,
                    "createdAt": now_iso,
                });
                let at = tx.length(&c_list);
                insert_json_elem(tx, &c_list, at, &c_json, EntityKind::Cycle, 0)?;
                (c_json, cid, true)
            }
        };

        let (objective_json, resolved_obj_id) = if let Some((_, o_obj, resolved_id)) = existing_obj {
            (read_map_to_json(tx, &o_obj)?, resolved_id)
        } else {
            let o_list = ensure_root_list(tx, "objectives")?;
            let mut max_order: i64 = -1;
            for i in 0..tx.length(&o_list) {
                if let Ok(Some((AmValue::Object(ObjType::Map), item))) = tx.get(&o_list, i) {
                    if read_plain_str(tx, &item, "cycleId").as_deref() == Some(cycle_id.as_str()) {
                        let ord = read_i64(tx, &item, "order").unwrap_or(0);
                        if ord > max_order {
                            max_order = ord;
                        }
                    }
                }
            }
            let mut m = JsonMap::new();
            m.insert("id".to_owned(), json!(obj_id));
            m.insert("cycleId".to_owned(), json!(cycle_id));
            m.insert(
                "title".to_owned(),
                json!(obj_in.get("title").and_then(|v| v.as_str()).unwrap_or("")),
            );
            if let Some(reward) = obj_in.get("reward").and_then(|v| v.as_str()) {
                if !reward.is_empty() {
                    m.insert("reward".to_owned(), json!(reward));
                }
            }
            m.insert("order".to_owned(), json!(max_order.saturating_add(1)));
            m.insert("createdAt".to_owned(), json!(now_iso));
            let o_val = JsonValue::Object(m);
            let at = tx.length(&o_list);
            insert_json_elem(tx, &o_list, at, &o_val, EntityKind::Objective, 0)?;
            (o_val, obj_id.clone())
        };

        let mut habit_out: JsonValue = JsonValue::Null;
        let mut resolved_habit_id: Option<String> = None;
        if let Some(ref hid) = habit_id {
            let h_list = ensure_root_list(tx, "habits")?;
            if let Some((_, h_obj, r_hid)) = resolve_entity_in_list(tx, &h_list, hid, "Habit")? {
                habit_out = read_map_to_json(tx, &h_obj)?;
                resolved_habit_id = Some(r_hid);
            } else if let Some(h_in) = input.get("habit").and_then(|v| v.as_object()) {
                let h_val = json!({
                    "id": hid,
                    "name": h_in.get("name").and_then(|v| v.as_str()).unwrap_or(""),
                    "status": "want_to_form",
                    "ticks": [],
                    "createdAt": now_iso,
                    "updatedAt": now_iso,
                });
                let at = tx.length(&h_list);
                insert_json_elem(tx, &h_list, at, &h_val, EntityKind::Habit, 0)?;
                habit_out = h_val;
                resolved_habit_id = Some(hid.clone());
            } else {
                resolved_habit_id = Some(hid.clone());
            }
        }

        let kr_json = if let Some((_, k_obj, _)) = existing_kr {
            read_map_to_json(tx, &k_obj)?
        } else {
            let mode = kr_in
                .get("mode")
                .or_else(|| kr_in.get("completionMode"))
                .and_then(|v| v.as_str())
                .unwrap_or("manual");
            let mut m = JsonMap::new();
            m.insert("id".to_owned(), json!(kr_id));
            m.insert("objectiveId".to_owned(), json!(resolved_obj_id));
            m.insert(
                "title".to_owned(),
                json!(kr_in.get("title").and_then(|v| v.as_str()).unwrap_or("")),
            );
            m.insert(
                "targetValue".to_owned(),
                kr_in.get("targetValue").cloned().unwrap_or_else(|| json!(100)),
            );
            m.insert(
                "currentValue".to_owned(),
                kr_in.get("currentValue").cloned().unwrap_or_else(|| json!(0)),
            );
            m.insert("unit".to_owned(), json!(completion_mode_unit(mode)));
            m.insert("confidence".to_owned(), json!("not_set"));
            m.insert("completionMode".to_owned(), json!(mode));
            m.insert("order".to_owned(), json!(0));
            m.insert("createdAt".to_owned(), json!(now_iso));
            m.insert("updatedAt".to_owned(), json!(now_iso));
            if let Some(ref hid) = resolved_habit_id {
                m.insert("habitId".to_owned(), json!(hid));
            }
            let k_val = JsonValue::Object(m);
            let k_list = ensure_root_list(tx, "keyResults")?;
            let at = tx.length(&k_list);
            insert_json_elem(tx, &k_list, at, &k_val, EntityKind::KeyResult, 0)?;
            k_val
        };

        Ok(json!({
            "cycle": cycle_json,
            "cycleCreated": cycle_created,
            "objective": objective_json,
            "keyResult": kr_json,
            "habit": habit_out,
        }))
    })?;

    Ok(result_val.to_string())
}

pub fn append_key_result(doc: &mut Automerge, kr_json: &str) -> Result<bool, String> {
    let kr: JsonValue = serde_json::from_str(kr_json).map_err(|e| err("INVALID_INPUT", e))?;
    let kr_obj = kr
        .as_object()
        .ok_or_else(|| err("INVALID_INPUT", "Key result must be an object"))?;
    let kr_id = kr_obj
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err("INVALID_INPUT", "Key result id required"))?
        .to_owned();
    let objective_id = kr_obj
        .get("objectiveId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();

    let (appended, _) = run_tx(doc, "Add key result", |tx| {
        let Some(objs_id) = get_root_list(tx, "objectives") else {
            return Ok(false);
        };
        let Some((_, _, resolved_obj_id)) =
            resolve_entity_in_list(tx, &objs_id, &objective_id, "Objective")?
        else {
            return Ok(false);
        };
        let krs_id = ensure_root_list(tx, "keyResults")?;
        if resolve_entity_in_list(tx, &krs_id, &kr_id, "Key result")?.is_some() {
            return Ok(true);
        }
        let mut normalized_kr = kr.clone();
        if let Some(m) = normalized_kr.as_object_mut() {
            m.insert("objectiveId".to_owned(), json!(resolved_obj_id));
        }
        let at = tx.length(&krs_id);
        insert_json_elem(tx, &krs_id, at, &normalized_kr, EntityKind::KeyResult, 0)?;
        Ok(true)
    })?;
    Ok(appended)
}

pub fn create_objective_in_place(
    doc: &mut Automerge,
    input_json: &str,
    now_iso: &str,
    validate_parent: bool,
) -> Result<String, String> {
    let input: JsonMap<String, JsonValue> =
        serde_json::from_str(input_json).map_err(|e| err("INVALID_INPUT", e))?;
    let obj_id = input
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err("INVALID_INPUT", "Objective id must not be empty"))?
        .to_owned();
    let raw_cycle_id = input
        .get("cycleId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();
    let title = input
        .get("title")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();

    let (created, _) = run_tx(doc, "Create objective", |tx| {
        let resolved_cycle_id = if validate_parent {
            let cycles_id = get_root_list(tx, "cycles")
                .ok_or_else(|| err("NOT_FOUND", format!("Cycle not found: {raw_cycle_id}")))?;
            resolve_entity_in_list(tx, &cycles_id, &raw_cycle_id, "Cycle")?
                .ok_or_else(|| err("NOT_FOUND", format!("Cycle not found: {raw_cycle_id}")))?
                .2
        } else {
            raw_cycle_id.clone()
        };

        let objs_id = ensure_root_list(tx, "objectives")?;
        assert_id_is_free(tx, &objs_id, &obj_id, "Objective")?;

        let order = if let Some(explicit) = input.get("order").and_then(json_as_i64) {
            explicit
        } else {
            let mut max_ord: i64 = -1;
            for i in 0..tx.length(&objs_id) {
                if let Ok(Some((AmValue::Object(ObjType::Map), item))) = tx.get(&objs_id, i) {
                    if read_plain_str(tx, &item, "cycleId").as_deref()
                        == Some(resolved_cycle_id.as_str())
                    {
                        let ord = read_i64(tx, &item, "order").unwrap_or(0);
                        if ord > max_ord {
                            max_ord = ord;
                        }
                    }
                }
            }
            max_ord.saturating_add(1)
        };

        let mut m = JsonMap::new();
        m.insert("id".to_owned(), json!(obj_id));
        m.insert("cycleId".to_owned(), json!(resolved_cycle_id));
        m.insert("title".to_owned(), json!(title));
        if let Some(desc) = input.get("description").and_then(|v| v.as_str()) {
            if !desc.is_empty() {
                m.insert("description".to_owned(), json!(desc));
            }
        }
        if let Some(reward) = input.get("reward").and_then(|v| v.as_str()) {
            if !reward.is_empty() {
                m.insert("reward".to_owned(), json!(reward));
            }
        }
        m.insert("order".to_owned(), json!(order));
        let created_at = input
            .get("createdAt")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(now_iso);
        m.insert("createdAt".to_owned(), json!(created_at));

        let val = JsonValue::Object(m);
        let at = tx.length(&objs_id);
        insert_json_elem(tx, &objs_id, at, &val, EntityKind::Objective, 0)?;
        Ok(val)
    })?;

    serde_json::to_string(&created).map_err(|e| err("ENCODE_ERROR", e))
}

pub fn update_objective_in_place(
    doc: &mut Automerge,
    objective_id: &str,
    patch_json: &str,
) -> Result<String, String> {
    let patch: JsonMap<String, JsonValue> =
        serde_json::from_str(patch_json).map_err(|e| err("INVALID_INPUT", e))?;

    let (updated, _) = run_tx(doc, "Update objective", |tx| {
        let objs_id = get_root_list(tx, "objectives")
            .ok_or_else(|| err("NOT_FOUND", format!("Objective not found: {objective_id}")))?;
        let (_, obj_id, _) = resolve_entity_in_list(tx, &objs_id, objective_id, "Objective")?
            .ok_or_else(|| err("NOT_FOUND", format!("Objective not found: {objective_id}")))?;

        if let Some(title) = patch.get("title").and_then(|v| v.as_str()) {
            put_or_update_prose(tx, &obj_id, "title", title)?;
        }
        if let Some(desc_val) = patch.get("description") {
            match desc_val {
                JsonValue::Null => {
                    let _ = tx.delete(&obj_id, "description");
                }
                JsonValue::String(s) if s.is_empty() => {
                    let _ = tx.delete(&obj_id, "description");
                }
                JsonValue::String(s) => put_or_update_prose(tx, &obj_id, "description", s)?,
                _ => return Err(err("INVALID_INPUT", "description must be string or null")),
            }
        }
        if let Some(reward_val) = patch.get("reward") {
            match reward_val {
                JsonValue::Null => {
                    let _ = tx.delete(&obj_id, "reward");
                }
                JsonValue::String(s) if s.is_empty() => {
                    let _ = tx.delete(&obj_id, "reward");
                }
                JsonValue::String(s) => put_or_update_prose(tx, &obj_id, "reward", s)?,
                _ => return Err(err("INVALID_INPUT", "reward must be string or null")),
            }
        }
        if let Some(order_val) = patch.get("order") {
            put_json_field(tx, &obj_id, "order", order_val, EntityKind::Objective, 0)?;
        }

        read_map_to_json(tx, &obj_id)
    })?;

    serde_json::to_string(&updated).map_err(|e| err("ENCODE_ERROR", e))
}

pub fn delete_objective_in_place(
    doc: &mut Automerge,
    objective_id: &str,
    cascade_key_results: bool,
    clear_task_links: bool,
    now_iso: &str,
) -> Result<String, String> {
    let (result_val, _) = run_tx(doc, "Delete objective", |tx| {
        let objs_id = get_root_list(tx, "objectives")
            .ok_or_else(|| err("NOT_FOUND", format!("Objective not found: {objective_id}")))?;
        let (obj_idx, _, resolved_id) =
            resolve_entity_in_list(tx, &objs_id, objective_id, "Objective")?
                .ok_or_else(|| err("NOT_FOUND", format!("Objective not found: {objective_id}")))?;

        let mut child_kr_ids: Vec<String> = Vec::new();
        let mut child_kr_indices: Vec<usize> = Vec::new();
        if let Some(krs_id) = get_root_list(tx, "keyResults") {
            for i in 0..tx.length(&krs_id) {
                if let Ok(Some((AmValue::Object(ObjType::Map), kr_obj))) = tx.get(&krs_id, i) {
                    if read_plain_str(tx, &kr_obj, "objectiveId").as_deref()
                        == Some(resolved_id.as_str())
                    {
                        let kid = read_plain_id(tx, &kr_obj);
                        if !kid.is_empty() {
                            child_kr_ids.push(kid);
                        }
                        child_kr_indices.push(i);
                    }
                }
            }
            if !child_kr_indices.is_empty() && !cascade_key_results {
                return Err(err(
                    "OBJECTIVE_HAS_KRS",
                    format!(
                        "Objective \"{resolved_id}\" still has key results. Pass cascadeKeyResults: true."
                    ),
                ));
            }
            for &i in child_kr_indices.iter().rev() {
                tx.delete(&krs_id, i).map_err(|e| err("WRITE_ERROR", e))?;
            }
        }

        tx.delete(&objs_id, obj_idx)
            .map_err(|e| err("WRITE_ERROR", e))?;

        let mut cleared_task_ids: Vec<String> = Vec::new();
        if clear_task_links && !child_kr_ids.is_empty() {
            let kr_set: HashSet<&str> = child_kr_ids.iter().map(String::as_str).collect();
            if let Some(tasks_id) = get_root_list(tx, "tasks") {
                for i in 0..tx.length(&tasks_id) {
                    if let Ok(Some((AmValue::Object(ObjType::Map), t_obj))) = tx.get(&tasks_id, i) {
                        if let Some(kr_ref) = read_plain_str(tx, &t_obj, "keyResultId") {
                            if kr_set.contains(kr_ref.as_str()) {
                                let _ = tx.delete(&t_obj, "keyResultId");
                                put_text_lww(tx, &t_obj, "updatedAt", now_iso)?;
                                let tid = read_plain_id(tx, &t_obj);
                                if !tid.is_empty() {
                                    cleared_task_ids.push(tid);
                                }
                            }
                        }
                    }
                }
            }
        }

        Ok(json!({
            "deleted": true,
            "objectiveId": resolved_id,
            "deletedKrIds": child_kr_ids,
            "clearedTaskIds": cleared_task_ids,
        }))
    })?;

    Ok(result_val.to_string())
}

pub fn create_key_result_in_place(
    doc: &mut Automerge,
    input_json: &str,
    now_iso: &str,
    validate_parent: bool,
) -> Result<String, String> {
    let input: JsonMap<String, JsonValue> =
        serde_json::from_str(input_json).map_err(|e| err("INVALID_INPUT", e))?;
    let kr_id = input
        .get("id")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| err("INVALID_INPUT", "Key result id must not be empty"))?
        .to_owned();
    let raw_obj_id = input
        .get("objectiveId")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_owned();
    let mode = input
        .get("completionMode")
        .and_then(|v| v.as_str())
        .unwrap_or("manual")
        .to_owned();

    let (created, _) = run_tx(doc, "Create key result", |tx| {
        let resolved_obj_id = if validate_parent {
            let objs_id = get_root_list(tx, "objectives")
                .ok_or_else(|| err("NOT_FOUND", format!("Objective not found: {raw_obj_id}")))?;
            resolve_entity_in_list(tx, &objs_id, &raw_obj_id, "Objective")?
                .ok_or_else(|| err("NOT_FOUND", format!("Objective not found: {raw_obj_id}")))?
                .2
        } else {
            raw_obj_id.clone()
        };

        let krs_id = ensure_root_list(tx, "keyResults")?;
        assert_id_is_free(tx, &krs_id, &kr_id, "Key result")?;

        let mut resolved_habit_id: Option<String> = None;
        if let Some(raw_hid) = input.get("habitId").and_then(|v| v.as_str()) {
            if !raw_hid.trim().is_empty() {
                if mode != "habit" {
                    return Err(err(
                        "INVALID_INPUT",
                        "habitId can only be set when completionMode is \"habit\".",
                    ));
                }
                if validate_parent {
                    let habits_id = get_root_list(tx, "habits")
                        .ok_or_else(|| err("NOT_FOUND", format!("Habit not found: {raw_hid}")))?;
                    let (_, _, hid) = resolve_entity_in_list(tx, &habits_id, raw_hid, "Habit")?
                        .ok_or_else(|| err("NOT_FOUND", format!("Habit not found: {raw_hid}")))?;
                    resolved_habit_id = Some(hid);
                } else {
                    resolved_habit_id = Some(raw_hid.trim().to_owned());
                }
            }
        }

        let current_val_num = input
            .get("currentValue")
            .and_then(|v| v.as_f64())
            .unwrap_or(0.0);
        if mode != "manual" && input.get("currentValue").is_some() && current_val_num != 0.0 {
            return Err(err(
                "DERIVED_KR_READONLY",
                format!("Cannot set manual currentValue on derived key result mode \"{mode}\"."),
            ));
        }

        let order = if let Some(explicit) = input.get("order").and_then(json_as_i64) {
            explicit
        } else {
            let mut max_ord: i64 = -1;
            for i in 0..tx.length(&krs_id) {
                if let Ok(Some((AmValue::Object(ObjType::Map), item))) = tx.get(&krs_id, i) {
                    if read_plain_str(tx, &item, "objectiveId").as_deref()
                        == Some(resolved_obj_id.as_str())
                    {
                        let ord = read_i64(tx, &item, "order").unwrap_or(0);
                        if ord > max_ord {
                            max_ord = ord;
                        }
                    }
                }
            }
            max_ord.saturating_add(1)
        };

        let mut m = JsonMap::new();
        m.insert("id".to_owned(), json!(kr_id));
        m.insert("objectiveId".to_owned(), json!(resolved_obj_id));
        m.insert(
            "title".to_owned(),
            json!(input.get("title").and_then(|v| v.as_str()).unwrap_or("")),
        );
        m.insert(
            "targetValue".to_owned(),
            input.get("targetValue").cloned().unwrap_or_else(|| json!(0)),
        );
        m.insert(
            "currentValue".to_owned(),
            if mode == "manual" {
                input.get("currentValue").cloned().unwrap_or_else(|| json!(0))
            } else {
                json!(0)
            },
        );
        let unit = input
            .get("unit")
            .and_then(|v| v.as_str())
            .unwrap_or_else(|| completion_mode_unit(&mode));
        m.insert("unit".to_owned(), json!(unit));
        let confidence = input
            .get("confidence")
            .and_then(|v| v.as_str())
            .unwrap_or("not_set");
        m.insert("confidence".to_owned(), json!(confidence));
        m.insert("completionMode".to_owned(), json!(mode));
        m.insert("order".to_owned(), json!(order));
        let created_at = input
            .get("createdAt")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .unwrap_or(now_iso);
        m.insert("createdAt".to_owned(), json!(created_at));
        m.insert("updatedAt".to_owned(), json!(now_iso));
        if let Some(hid) = resolved_habit_id {
            m.insert("habitId".to_owned(), json!(hid));
        }

        let val = JsonValue::Object(m);
        let at = tx.length(&krs_id);
        insert_json_elem(tx, &krs_id, at, &val, EntityKind::KeyResult, 0)?;
        Ok(val)
    })?;

    serde_json::to_string(&created).map_err(|e| err("ENCODE_ERROR", e))
}

pub fn update_key_result_in_place(
    doc: &mut Automerge,
    kr_id: &str,
    patch_json: &str,
    now_iso: &str,
) -> Result<String, String> {
    let patch: JsonMap<String, JsonValue> =
        serde_json::from_str(patch_json).map_err(|e| err("INVALID_INPUT", e))?;

    let (updated, _) = run_tx(doc, "Update key result", |tx| {
        let krs_id = get_root_list(tx, "keyResults")
            .ok_or_else(|| err("NOT_FOUND", format!("Key result not found: {kr_id}")))?;
        let (_, kr_obj, resolved_id) = resolve_entity_in_list(tx, &krs_id, kr_id, "Key result")?
            .ok_or_else(|| err("NOT_FOUND", format!("Key result not found: {kr_id}")))?;

        let raw_cur_mode = read_plain_str(tx, &kr_obj, "completionMode").unwrap_or_default();
        let cur_mode = match raw_cur_mode.as_str() {
            "manual" | "focus_hours" | "focus_pomodoros" | "completed_tasks" | "habit" => {
                raw_cur_mode
            }
            _ => "manual".to_owned(),
        };
        let next_mode = patch
            .get("completionMode")
            .and_then(|v| v.as_str())
            .filter(|s| {
                matches!(
                    *s,
                    "manual" | "focus_hours" | "focus_pomodoros" | "completed_tasks" | "habit"
                )
            })
            .unwrap_or(cur_mode.as_str())
            .to_owned();

        if patch.contains_key("currentValue") && next_mode != "manual" {
            return Err(err(
                "DERIVED_KR_READONLY",
                format!(
                    "Cannot set currentValue directly on derived key result \"{resolved_id}\"."
                ),
            ));
        }

        if let Some(hid_val) = patch.get("habitId") {
            let non_empty_str = hid_val.as_str().map(|s| !s.trim().is_empty()).unwrap_or(false);
            if non_empty_str && next_mode != "habit" {
                return Err(err(
                    "INVALID_INPUT",
                    "habitId can only be linked when completionMode is \"habit\".",
                ));
            }
        }

        if let Some(title) = patch.get("title").and_then(|v| v.as_str()) {
            put_or_update_prose(tx, &kr_obj, "title", title)?;
        }
        if let Some(target_val) = patch.get("targetValue") {
            if !json_is_finite_number(target_val) {
                return Err(err("INVALID_INPUT", "targetValue must be a finite number"));
            }
            put_json_field(tx, &kr_obj, "targetValue", target_val, EntityKind::KeyResult, 0)?;
        }
        if let Some(mode_str) = patch.get("completionMode").and_then(|v| v.as_str()) {
            put_text_lww(tx, &kr_obj, "completionMode", mode_str)?;
            let unit = patch
                .get("unit")
                .and_then(|v| v.as_str())
                .unwrap_or_else(|| completion_mode_unit(mode_str));
            put_text_lww(tx, &kr_obj, "unit", unit)?;
            if mode_str != "habit" && !patch.contains_key("habitId") {
                let _ = tx.delete(&kr_obj, "habitId");
            }
        } else if let Some(unit) = patch.get("unit").and_then(|v| v.as_str()) {
            put_text_lww(tx, &kr_obj, "unit", unit)?;
        }

        if let Some(curr_val) = patch.get("currentValue") {
            if !json_is_finite_number(curr_val) {
                return Err(err("INVALID_INPUT", "currentValue must be a finite number"));
            }
            put_json_field(tx, &kr_obj, "currentValue", curr_val, EntityKind::KeyResult, 0)?;
        }
        if let Some(conf) = patch.get("confidence").and_then(|v| v.as_str()) {
            put_text_lww(tx, &kr_obj, "confidence", conf)?;
        }
        if let Some(order_val) = patch.get("order") {
            put_json_field(tx, &kr_obj, "order", order_val, EntityKind::KeyResult, 0)?;
        }

        if let Some(hid_val) = patch.get("habitId") {
            match hid_val {
                JsonValue::Null => {
                    let _ = tx.delete(&kr_obj, "habitId");
                }
                JsonValue::String(s) if s.trim().is_empty() => {
                    let _ = tx.delete(&kr_obj, "habitId");
                }
                JsonValue::String(s) => {
                    let habits_id = get_root_list(tx, "habits")
                        .ok_or_else(|| err("NOT_FOUND", format!("Habit not found: {s}")))?;
                    let (_, _, resolved_hid) = resolve_entity_in_list(tx, &habits_id, s, "Habit")?
                        .ok_or_else(|| err("NOT_FOUND", format!("Habit not found: {s}")))?;
                    put_text_lww(tx, &kr_obj, "habitId", &resolved_hid)?;
                    if !patch.contains_key("completionMode") && !patch.contains_key("unit") {
                        put_text_lww(tx, &kr_obj, "unit", completion_mode_unit("habit"))?;
                    }
                }
                _ => return Err(err("INVALID_INPUT", "habitId must be string or null")),
            }
        }

        put_text_lww(tx, &kr_obj, "updatedAt", now_iso)?;
        read_map_to_json(tx, &kr_obj)
    })?;

    serde_json::to_string(&updated).map_err(|e| err("ENCODE_ERROR", e))
}

pub fn delete_key_result_in_place(
    doc: &mut Automerge,
    kr_id: &str,
    clear_task_links: bool,
    now_iso: &str,
) -> Result<String, String> {
    let (result_val, _) = run_tx(doc, "Delete key result", |tx| {
        let krs_id = get_root_list(tx, "keyResults")
            .ok_or_else(|| err("NOT_FOUND", format!("Key result not found: {kr_id}")))?;
        let (idx, _, resolved_id) = resolve_entity_in_list(tx, &krs_id, kr_id, "Key result")?
            .ok_or_else(|| err("NOT_FOUND", format!("Key result not found: {kr_id}")))?;
        tx.delete(&krs_id, idx).map_err(|e| err("WRITE_ERROR", e))?;

        let mut cleared_task_ids: Vec<String> = Vec::new();
        if clear_task_links {
            if let Some(tasks_id) = get_root_list(tx, "tasks") {
                for i in 0..tx.length(&tasks_id) {
                    if let Ok(Some((AmValue::Object(ObjType::Map), t_obj))) = tx.get(&tasks_id, i) {
                        if read_plain_str(tx, &t_obj, "keyResultId").as_deref()
                            == Some(resolved_id.as_str())
                        {
                            let _ = tx.delete(&t_obj, "keyResultId");
                            put_text_lww(tx, &t_obj, "updatedAt", now_iso)?;
                            let tid = read_plain_id(tx, &t_obj);
                            if !tid.is_empty() {
                                cleared_task_ids.push(tid);
                            }
                        }
                    }
                }
            }
        }

        Ok(json!({
            "deleted": true,
            "keyResultId": resolved_id,
            "clearedTaskIds": cleared_task_ids,
        }))
    })?;

    Ok(result_val.to_string())
}

pub fn delete_cycle_in_place(
    doc: &mut Automerge,
    cycle_id: &str,
    today_iso: &str,
    enforce_today_cycle_guard: bool,
) -> Result<String, String> {
    let (ty, tm, _td) = parse_iso_date(today_iso)
        .ok_or_else(|| err("INVALID_INPUT", format!("Invalid todayISO: {today_iso}")))?;
    let current_month_idx: i64 = (ty as i64).saturating_mul(12).saturating_add(tm as i64 - 1);

    let (deleted_id, _) = run_tx(doc, "Delete cycle", |tx| {
        let cycles_id = get_root_list(tx, "cycles")
            .ok_or_else(|| err("NOT_FOUND", format!("Cycle not found: {cycle_id}")))?;
        let (idx, c_obj, resolved_id) = resolve_entity_in_list(tx, &cycles_id, cycle_id, "Cycle")?
            .ok_or_else(|| err("NOT_FOUND", format!("Cycle not found: {cycle_id}")))?;

        let month = read_i64(tx, &c_obj, "month").unwrap_or(0);
        let year = read_i64(tx, &c_obj, "year").unwrap_or(0);
        if year.saturating_mul(12).saturating_add(month) <= current_month_idx {
            return Err(err(
                "CYCLE_NOT_FUTURE",
                format!(
                    "Cannot delete current or past cycle \"{resolved_id}\". Only future empty cycles can be deleted."
                ),
            ));
        }

        if enforce_today_cycle_guard {
            if let Some((today_m, today_y)) = today_cycle_month(today_iso) {
                if let Some(active_today) = pick_month_cycle(tx, today_m, today_y) {
                    if active_today.id == resolved_id {
                        return Err(err(
                            "CYCLE_ACTIVE_TODAY",
                            format!(
                                "Cannot delete cycle \"{resolved_id}\" because it is the active Day plan cycle for today's week."
                            ),
                        ));
                    }
                }
            }
        }

        let with_goals = objective_cycle_ids(tx);
        if with_goals.contains(&resolved_id) {
            return Err(err(
                "CYCLE_NOT_EMPTY",
                format!("Cannot delete cycle \"{resolved_id}\" because it contains objectives."),
            ));
        }

        if let Some(reviews_id) = get_root_list(tx, "reviews") {
            for i in 0..tx.length(&reviews_id) {
                if let Ok(Some((AmValue::Object(ObjType::Map), r_obj))) = tx.get(&reviews_id, i) {
                    if read_plain_str(tx, &r_obj, "cycleId").as_deref()
                        == Some(resolved_id.as_str())
                    {
                        return Err(err(
                            "CYCLE_HAS_REVIEWS",
                            format!(
                                "Cannot delete cycle \"{resolved_id}\" because weekly reviews reference it."
                            ),
                        ));
                    }
                }
            }
        }

        tx.delete(&cycles_id, idx)
            .map_err(|e| err("WRITE_ERROR", e))?;
        Ok(resolved_id)
    })?;

    Ok(json!({ "deleted": true, "cycleId": deleted_id }).to_string())
}

pub fn append_cloned_cycle_atomic(
    doc: &mut Automerge,
    built_json: &str,
    allow_empty_objectives: bool,
) -> Result<String, String> {
    let built: JsonMap<String, JsonValue> =
        serde_json::from_str(built_json).map_err(|e| err("INVALID_INPUT", e))?;
    let cycle = built
        .get("cycle")
        .cloned()
        .ok_or_else(|| err("INVALID_INPUT", "built.cycle required"))?;
    let objectives = built
        .get("objectives")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let key_results = built
        .get("keyResults")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let (result_val, _) = run_tx(doc, "Clone cycle", |tx| {
        write_cloned_goals_in_tx(tx, &cycle, &objectives, &key_results, allow_empty_objectives)
    })?;
    Ok(result_val.to_string())
}

pub fn copy_goals_to_month_atomic(
    doc: &mut Automerge,
    source_cycle_id: &str,
    target_month: i32,
    target_year: i32,
    target_cycle_id: &str,
    id_prefix: &str,
    now_iso: &str,
) -> Result<String, String> {
    let target_month = validate_month(target_month)?;
    let (result_val, _) = run_tx(doc, "Copy goals to a month", |tx| {
        let Some(cycles_id) = get_root_list(tx, "cycles") else {
            return Ok(json!({ "status": "source-missing" }));
        };
        let Some((_, _, resolved_source_id)) =
            resolve_entity_in_list(tx, &cycles_id, source_cycle_id, "Cycle")?
        else {
            return Ok(json!({ "status": "source-missing" }));
        };

        let mut source_objs: Vec<JsonValue> = Vec::new();
        if let Some(objs_id) = get_root_list(tx, "objectives") {
            for i in 0..tx.length(&objs_id) {
                if let Ok(Some((AmValue::Object(ObjType::Map), o_obj))) = tx.get(&objs_id, i) {
                    if read_plain_str(tx, &o_obj, "cycleId").as_deref()
                        == Some(resolved_source_id.as_str())
                    {
                        source_objs.push(read_map_to_json(tx, &o_obj)?);
                    }
                }
            }
        }

        let mut obj_id_map: HashMap<String, String> = HashMap::new();
        let mut cloned_objs: Vec<JsonValue> = Vec::new();
        for (i, o) in source_objs.iter().enumerate() {
            let Some(m) = o.as_object() else { continue };
            let old_id = m.get("id").and_then(|v| v.as_str()).unwrap_or("").trim();
            if old_id.is_empty() {
                continue;
            }
            let new_id = format!("{id_prefix}_obj_{i}");
            obj_id_map.insert(old_id.to_owned(), new_id.clone());
            let mut next = JsonMap::new();
            next.insert("id".to_owned(), json!(new_id));
            next.insert("cycleId".to_owned(), json!(target_cycle_id));
            next.insert(
                "title".to_owned(),
                m.get("title").cloned().unwrap_or_else(|| json!("")),
            );
            if let Some(desc) = m.get("description") {
                if !desc.is_null() {
                    next.insert("description".to_owned(), desc.clone());
                }
            }
            if let Some(reward) = m.get("reward") {
                if !reward.is_null() {
                    next.insert("reward".to_owned(), reward.clone());
                }
            }
            next.insert(
                "order".to_owned(),
                m.get("order").cloned().unwrap_or_else(|| json!(i)),
            );
            next.insert("createdAt".to_owned(), json!(now_iso));
            cloned_objs.push(JsonValue::Object(next));
        }

        let mut cloned_krs: Vec<JsonValue> = Vec::new();
        if let Some(krs_id) = get_root_list(tx, "keyResults") {
            for i in 0..tx.length(&krs_id) {
                if let Ok(Some((AmValue::Object(ObjType::Map), kr_obj))) = tx.get(&krs_id, i) {
                    let old_oid = read_plain_str(tx, &kr_obj, "objectiveId").unwrap_or_default();
                    let Some(new_oid) = obj_id_map.get(&old_oid) else {
                        continue;
                    };
                    let snap = read_map_to_json(tx, &kr_obj)?;
                    let Some(m) = snap.as_object() else { continue };
                    let mut next = JsonMap::new();
                    next.insert("id".to_owned(), json!(format!("{id_prefix}_kr_{}", cloned_krs.len())));
                    next.insert("objectiveId".to_owned(), json!(new_oid));
                    next.insert(
                        "title".to_owned(),
                        m.get("title").cloned().unwrap_or_else(|| json!("")),
                    );
                    next.insert(
                        "targetValue".to_owned(),
                        m.get("targetValue").cloned().unwrap_or_else(|| json!(0)),
                    );
                    next.insert("currentValue".to_owned(), json!(0));
                    next.insert(
                        "unit".to_owned(),
                        m.get("unit").cloned().unwrap_or_else(|| json!("%")),
                    );
                    next.insert("confidence".to_owned(), json!("not_set"));
                    next.insert(
                        "completionMode".to_owned(),
                        m.get("completionMode")
                            .cloned()
                            .unwrap_or_else(|| json!("manual")),
                    );
                    next.insert(
                        "order".to_owned(),
                        m.get("order").cloned().unwrap_or_else(|| json!(0)),
                    );
                    next.insert("createdAt".to_owned(), json!(now_iso));
                    next.insert("updatedAt".to_owned(), json!(now_iso));
                    if let Some(hid) = m.get("habitId").and_then(|v| v.as_str()) {
                        if !hid.is_empty() {
                            next.insert("habitId".to_owned(), json!(hid));
                        }
                    }
                    cloned_krs.push(JsonValue::Object(next));
                }
            }
        }

        let new_cycle = json!({
            "id": target_cycle_id,
            "name": month_name(target_month, target_year),
            "month": target_month,
            "year": target_year,
            "isActive": false,
            "createdAt": now_iso,
        });
        write_cloned_goals_in_tx(tx, &new_cycle, &cloned_objs, &cloned_krs, false)
    })?;
    Ok(result_val.to_string())
}

fn write_cloned_goals_in_tx(
    tx: &mut automerge::transaction::Transaction<'_>,
    built_cycle: &JsonValue,
    built_objectives: &[JsonValue],
    built_krs: &[JsonValue],
    allow_empty_objectives: bool,
) -> Result<JsonValue, String> {
    let month_raw = built_cycle
        .as_object()
        .and_then(|m| m.get("month"))
        .and_then(json_as_i64)
        .ok_or_else(|| err("INVALID_INPUT", "cycle.month required"))? as i32;
    let month = validate_month(month_raw)?;
    let year = built_cycle
        .as_object()
        .and_then(|m| m.get("year"))
        .and_then(json_as_i64)
        .ok_or_else(|| err("INVALID_INPUT", "cycle.year required"))? as i32;

    let existing = pick_month_cycle(tx, month, year);
    let with_goals = objective_cycle_ids(tx);
    if let Some(ref ex) = existing {
        if with_goals.contains(&ex.id) {
            return Ok(json!({
                "status": "refused",
                "reason": "has-goals",
                "cycle": read_map_to_json(tx, &ex.obj_id)?,
            }));
        }
    }
    if built_objectives.is_empty() && !allow_empty_objectives {
        let cycle_val = match &existing {
            Some(ex) => read_map_to_json(tx, &ex.obj_id)?,
            None => JsonValue::Null,
        };
        return Ok(json!({
            "status": "refused",
            "reason": "nothing-to-copy",
            "cycle": cycle_val,
        }));
    }

    let (target_cycle_json, target_cycle_id, cycle_created) = match existing {
        Some(ex) => (read_map_to_json(tx, &ex.obj_id)?, ex.id, false),
        None => {
            let cid = built_cycle
                .as_object()
                .and_then(|m| m.get("id"))
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| err("INVALID_INPUT", "cycle.id must not be empty"))?
                .to_owned();
            let cycles_id = ensure_root_list(tx, "cycles")?;
            assert_id_is_free(tx, &cycles_id, &cid, "Cycle")?;
            let at = tx.length(&cycles_id);
            insert_json_elem(tx, &cycles_id, at, built_cycle, EntityKind::Cycle, 0)?;
            (built_cycle.clone(), cid, true)
        }
    };

    let objs_id = ensure_root_list(tx, "objectives")?;
    for o in built_objectives {
        if let Some(oid) = o.as_object().and_then(|m| m.get("id")).and_then(|v| v.as_str()) {
            if !oid.trim().is_empty() {
                assert_id_is_free(tx, &objs_id, oid, "Objective")?;
            }
        }
        let mut cloned = o.clone();
        if let Some(m) = cloned.as_object_mut() {
            m.insert("cycleId".to_owned(), json!(target_cycle_id));
        }
        let at = tx.length(&objs_id);
        insert_json_elem(tx, &objs_id, at, &cloned, EntityKind::Objective, 0)?;
    }

    let krs_id = ensure_root_list(tx, "keyResults")?;
    for kr in built_krs {
        if let Some(kid) = kr.as_object().and_then(|m| m.get("id")).and_then(|v| v.as_str()) {
            if !kid.trim().is_empty() {
                assert_id_is_free(tx, &krs_id, kid, "Key result")?;
            }
        }
        let at = tx.length(&krs_id);
        insert_json_elem(tx, &krs_id, at, kr, EntityKind::KeyResult, 0)?;
    }

    Ok(json!({
        "status": "copied",
        "cycle": target_cycle_json,
        "cycleCreated": cycle_created,
        "copied": built_objectives.len(),
    }))
}
